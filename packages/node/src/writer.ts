import fs from 'node:fs/promises';
import path from 'node:path';
import { renderReport } from '@weapp-convertor/compiler';
import {
  isWindowsReservedName,
  sha256,
  VfsSecurityError,
  type ManifestFileRecord,
  type CompileResult,
} from '@weapp-convertor/core';

export interface WriteResultOptions {
  force?: boolean;
  dryRun?: boolean;
  inputRoot?: string;
}

export interface WriteSummary {
  written: string[];
  skippedCustom: string[];
  deletedStale: string[];
  backedUp: string[];
  preserved: string[];
  conflicts: string[];
  orphaned: string[];
}

function contains(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

// Resolve existing ancestors even for a dry run into a new directory.
async function canonicalPath(candidate: string): Promise<string> {
  try {
    return await fs.realpath(candidate);
  } catch (error) {
    const parent = path.dirname(candidate);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === candidate) throw error;
    return path.join(await canonicalPath(parent), path.basename(candidate));
  }
}

function isCustom(name: string): boolean {
  return /^src\/custom(?:\/|$)/i.test(name);
}

// Apply the same rules to current files, the previous manifest and stale files.
async function inspectFile(root: string, name: string): Promise<boolean> {
  const parts = name.split('/');
  if (
    /[\\:\0]/.test(name) ||
    isWindowsReservedName(name) ||
    parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))
  ) {
    throw new VfsSecurityError('Unsafe output path: ' + name);
  }
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) return false;
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new VfsSecurityError('Symlink or invalid file type in output path: ' + name);
    }
  }
  return true;
}

const manifestPath = 'migration/manifest.json';

async function previousFiles(root: string): Promise<Map<string, ManifestFileRecord>> {
  const hashes = new Map<string, ManifestFileRecord>();
  if (!(await inspectFile(root, manifestPath))) return hashes;
  const text = await fs.readFile(path.join(root, manifestPath), 'utf8');
  let records: ManifestFileRecord[];
  try {
    records = JSON.parse(text)?.generatedFiles;
  } catch {
    return hashes;
  }
  if (!Array.isArray(records)) return hashes;
  for (const rec of records) {
    if (
      rec?.ownership === 'generated' &&
      typeof rec.path === 'string' &&
      typeof rec.sha256 === 'string' &&
      !isCustom(rec.path)
    ) {
      hashes.set(rec.path, rec);
    }
  }
  return hashes;
}

export function reportWithConflicts(report: CompileResult['report'], conflicts: string[]) {
  return {
    ...report,
    tasks: [
      ...conflicts.map((target) => ({
        id: 'MP7002-' + sha256(target).slice(0, 12),
        priority: 'high' as const,
        blocking: true,
        message: 'Local edits conflict with generated changes in ' + target,
        action: 'Merge the candidate and compile again.',
        sources: [],
        targets: [target, 'migration/conflicts/' + target],
        affected: [],
      })),
      ...report.tasks,
    ],
  };
}
export async function writeResult(
  result: CompileResult,
  outputDir: string,
  options: WriteResultOptions = {},
): Promise<WriteSummary> {
  if (result.status === 'failed') throw new Error('Cannot write a failed compilation');
  const root = await canonicalPath(path.resolve(outputDir));
  if (options.inputRoot) {
    const input = await canonicalPath(path.resolve(options.inputRoot));
    if (contains(input, root) || contains(root, input)) {
      throw new VfsSecurityError(
        'Output directory "' + root + '" must not overlap input directory "' + input + '"',
      );
    }
  }

  const summary: WriteSummary = {
    written: [],
    skippedCustom: [],
    deletedStale: [],
    backedUp: [],
    preserved: [],
    conflicts: [],
    orphaned: [],
  };
  const previous = await previousFiles(root);
  const pending: CompileResult['files'] = [];
  const names = new Set(result.files.map((file) => file.path));
  const keyFor = (name: string) => name.normalize('NFC').toLowerCase();
  const keys = new Map<string, string>();
  for (const { path: name } of result.files) {
    const key = keyFor(name);
    if (keys.has(key)) throw new VfsSecurityError('Duplicate output path: ' + name);
    keys.set(key, name);
  }
  const retained: ManifestFileRecord[] = [];
  for (const [name, rec] of previous) {
    if (names.has(name) || !(await inspectFile(root, name))) continue;
    // A case-only rename can refer to the same file on a case-insensitive volume.
    const replacement = keys.get(keyFor(name));
    if (
      replacement &&
      (await inspectFile(root, replacement)) &&
      (await fs.realpath(path.join(root, name))) ===
        (await fs.realpath(path.join(root, replacement)))
    ) {
      previous.set(replacement, rec);
      continue;
    }
    if (result.status === 'partial') {
      retained.push(rec);
    } else if (sha256(await fs.readFile(path.join(root, name))) === rec.sha256) {
      summary.deletedStale.push(name);
    } else {
      summary.orphaned.push(name);
      retained.push(rec);
    }
  }
  const backups = new Set<string>();
  const records = new Map(result.manifest.generatedFiles.map((rec) => [rec.path, rec]));
  const rank = (name: string) =>
    name === manifestPath ? 2 : /^migration\/report\.(json|md)$/.test(name) ? 1 : 0;
  const ordered = [...result.files].sort((a, b) => rank(a.path) - rank(b.path));
  for (const output of ordered) {
    const name = output.path;
    let file = output;
    if (rank(name) === 1 && summary.conflicts.length) {
      const report = reportWithConflicts(result.report, summary.conflicts);
      file = {
        ...output,
        content: name.endsWith('.md')
          ? renderReport(report)
          : JSON.stringify(report, null, 2) + '\n',
      };
    }
    if (name === manifestPath)
      file = {
        ...output,
        content:
          JSON.stringify(
            { ...result.manifest, generatedFiles: [...records.values(), ...retained] },
            null,
            2,
          ) + '\n',
      };
    if (await inspectFile(root, name)) {
      if (isCustom(name)) {
        summary.skippedCustom.push(name);
        continue;
      }
      const current = sha256(await fs.readFile(path.join(root, name)));
      if (current === sha256(file.content)) continue;
      if (
        (file.kind !== 'report' || previous.has(name)) &&
        previous.get(name)?.sha256 !== current
      ) {
        if (!options.force) {
          const base = previous.get(name);
          if (base?.sha256 === sha256(file.content)) {
            summary.preserved.push(name);
            continue;
          }
          // An unresolved candidate must never become the baseline for the user's file.
          if (base) records.set(name, { ...base, path: name });
          else records.delete(name);
          const candidate = 'migration/conflicts/' + name;
          summary.conflicts.push(name);
          if (keys.has(keyFor(candidate)))
            throw new VfsSecurityError('Reserved conflict path: ' + candidate);
          if (await inspectFile(root, candidate)) {
            const old = await fs.readFile(path.join(root, candidate));
            if (sha256(old) === sha256(file.content)) continue;
            backups.add(candidate);
          }
          pending.push({ ...file, path: candidate });
          continue;
        }
        backups.add(name);
      }
    }
    pending.push(file);
  }

  // Commit the ownership record last, only after staging every file.

  summary.written = pending.map((file) => file.path);
  summary.backedUp = [...backups];
  if (options.dryRun || (!pending.length && !summary.deletedStale.length)) return summary;

  await fs.mkdir(root, { recursive: true });
  const stage = await fs.mkdtemp(path.join(root, '.weapp-convertor-'));
  try {
    for (const file of pending) {
      const staged = path.join(stage, file.path);
      await fs.mkdir(path.dirname(staged), { recursive: true });
      await fs.writeFile(staged, file.content);
    }
    for (const name of backups) {
      const dest = path.join(root, name);
      for (let n = 0; ; n++) {
        const suffix = n ? '.bak.' + n : '.bak';
        if (keys.has(keyFor(name + suffix))) continue;
        try {
          await fs.copyFile(dest, dest + suffix, fs.constants.COPYFILE_EXCL);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
    }
    for (const name of summary.deletedStale) await fs.unlink(path.join(root, name));
    for (const file of pending) {
      const dest = path.join(root, file.path);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(path.join(stage, file.path), dest);
    }
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
  return summary;
}
