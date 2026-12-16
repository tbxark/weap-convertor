import fs from 'node:fs/promises';
import path from 'node:path';
import { renderReport } from '@weapp-convertor/compiler';
import {
  DiagnosticCodes,
  isWindowsReservedName,
  sha256,
  stableStringify,
  VfsSecurityError,
  type CompilationManifest,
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

const stageName = '.weapp-convertor-write';

function isCustom(name: string): boolean {
  return /^src\/custom(?:\/|$)/i.test(name);
}

// Apply the same rules to current files, the previous manifest and stale files.
function validateOutputPath(name: string): string[] {
  const parts = name.split('/');
  if (
    /[\\:\0]/.test(name) ||
    isWindowsReservedName(name) ||
    parts[0]?.toLowerCase() === stageName ||
    parts.some((part) => !part || part === '.' || part === '..' || /[. ]$/.test(part))
  ) {
    throw new VfsSecurityError('Unsafe output path: ' + name);
  }
  return parts;
}

async function inspectPath(
  root: string,
  name: string,
  kind: 'file' | 'directory' = 'file',
): Promise<boolean> {
  const parts = validateOutputPath(name);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!stat) return false;
    if (index === parts.length - 1 && kind === 'file' ? !stat.isFile() : !stat.isDirectory()) {
      throw new VfsSecurityError('Symlink or invalid file type in output path: ' + name);
    }
  }
  return true;
}

const manifestPath = 'migration/manifest.json';

export class OutputScopeError extends Error {
  readonly code = DiagnosticCodes.OUTPUT_SCOPE_MISMATCH;
  constructor(reason: string) {
    super(reason + '. Use a new output directory (-o).');
    this.name = 'OutputScopeError';
  }
}

async function readOutputManifest(root: string): Promise<string | undefined> {
  if (await inspectPath(root, 'migration/workspace', 'directory')) {
    throw new OutputScopeError('Cannot compile into an initialized migration workspace');
  }
  if (await inspectPath(root, manifestPath))
    return fs.readFile(path.join(root, manifestPath), 'utf8');
  // A missing ownership record must not turn an existing conversion into a fresh one.
  if (
    (await inspectPath(root, 'package.json')) ||
    (await inspectPath(root, 'src/generated', 'directory')) ||
    (await inspectPath(root, 'migration/report.json')) ||
    (await inspectPath(root, 'migration/report.md'))
  ) {
    throw new OutputScopeError('Existing project has no migration manifest');
  }
  return undefined;
}

function previousFiles(
  text: string | undefined,
  current: CompilationManifest,
  inputPathHash: string | undefined,
): Map<string, ManifestFileRecord> {
  const hashes = new Map<string, ManifestFileRecord>();
  if (text === undefined) return hashes;
  let previous: CompilationManifest & { inputPathHash?: string };
  try {
    previous = JSON.parse(text);
  } catch {
    throw new OutputScopeError('Invalid output manifest');
  }
  if (!Array.isArray(previous?.generatedFiles))
    throw new OutputScopeError('Invalid output manifest');
  for (const rec of previous.generatedFiles) {
    if (
      !rec ||
      typeof rec.path !== 'string' ||
      typeof rec.sha256 !== 'string' ||
      !['generated', 'custom-seed'].includes(rec.ownership)
    ) {
      throw new OutputScopeError('Invalid output file record');
    }
    validateOutputPath(rec.path);
    if (rec.ownership === 'generated' && !isCustom(rec.path)) hashes.set(rec.path, rec);
  }
  if (
    previous.schemaVersion !== 2 ||
    !previous.inputPathHash ||
    !previous.entry ||
    !inputPathHash ||
    !current.entry
  ) {
    throw new OutputScopeError('Cannot verify the migration scope of this output');
  }
  if (previous.inputPathHash !== inputPathHash) {
    throw new OutputScopeError('Output belongs to a different input path');
  }
  // A convert candidate is owned by one unit and one delivery form.
  if (stableStringify(previous.unit ?? null) !== stableStringify(current.unit ?? null)) {
    const label = (unit: CompilationManifest['unit']) =>
      unit
        ? `${unit.id} (emit ${unit.emit}, deps ${unit.deps}${unit.part ? ', part ' + unit.part : ''})`
        : 'a whole compilation';
    throw new OutputScopeError(
      `Output scope mismatch: expected ${label(previous.unit)}, received ${label(current.unit)}`,
    );
  }
  if (
    previous.entry !== current.entry ||
    previous.migration !== current.migration ||
    previous.target !== current.target
  ) {
    throw new OutputScopeError(
      `Output scope mismatch: expected ${previous.migration} ${previous.entry} (${previous.target}), received ${current.migration} ${current.entry} (${current.target})`,
    );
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
  result: CompileResult & { inputPathHash?: string },
  outputDir: string,
  options: WriteResultOptions = {},
): Promise<WriteSummary> {
  if (result.status === 'failed') throw new Error('Cannot write a failed compilation');
  const root = await canonicalPath(path.resolve(outputDir));
  let inputPathHash = result.inputPathHash;
  if (options.inputRoot) {
    const input = await canonicalPath(path.resolve(options.inputRoot));
    if (contains(input, root) || contains(root, input)) {
      throw new VfsSecurityError(
        'Output directory "' + root + '" must not overlap input directory "' + input + '"',
      );
    }
    inputPathHash ??= sha256(input);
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
  const baseline = await readOutputManifest(root);
  const previous = previousFiles(baseline, result.manifest, inputPathHash);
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
    if (names.has(name) || !(await inspectPath(root, name))) continue;
    // A case-only rename can refer to the same file on a case-insensitive volume.
    const replacement = keys.get(keyFor(name));
    if (
      replacement &&
      (await inspectPath(root, replacement)) &&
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
            {
              ...result.manifest,
              inputPathHash,
              generatedFiles: [...records.values(), ...retained],
            },
            null,
            2,
          ) + '\n',
      };
    if (await inspectPath(root, name)) {
      if (isCustom(name)) {
        summary.skippedCustom.push(name);
        continue;
      }
      if (baseline === undefined) {
        throw new OutputScopeError('Unowned output file already exists: ' + name);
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
          if (await inspectPath(root, candidate)) {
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
  // The staging directory also serializes commits from independent CLI processes.
  const stage = path.join(root, stageName);
  try {
    await fs.mkdir(stage);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('Output is locked by another or interrupted write: ' + stage, {
        cause: error,
      });
    }
    throw error;
  }
  try {
    if ((await readOutputManifest(root)) !== baseline) {
      throw new OutputScopeError('Output manifest changed during compilation');
    }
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
