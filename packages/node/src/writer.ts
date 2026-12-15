import fs from 'node:fs/promises';
import path from 'node:path';
import {
  hasPathTraversal,
  sha256,
  VfsSecurityError,
  type CompilationManifest,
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
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function writeResult(
  result: CompileResult,
  outputDir: string,
  options: WriteResultOptions = {},
): Promise<WriteSummary> {
  const outAbs = path.resolve(outputDir);
  if (options.inputRoot) {
    const inAbs = path.resolve(options.inputRoot);
    const relOutIn = path.relative(inAbs, outAbs);
    const relInOut = path.relative(outAbs, inAbs);
    if (
      outAbs === inAbs ||
      (!relOutIn.startsWith('..') && !path.isAbsolute(relOutIn)) ||
      (!relInOut.startsWith('..') && !path.isAbsolute(relInOut))
    ) {
      throw new VfsSecurityError(
        `Output directory "${outAbs}" must not overlap input directory "${inAbs}"`,
        'MP7001',
      );
    }
  }

  const summary: WriteSummary = {
    written: [],
    skippedCustom: [],
    deletedStale: [],
    backedUp: [],
  };

  // Load previous manifest if present
  let prevManifest: CompilationManifest | null = null;
  const prevManifestPath = path.join(outAbs, 'migration/manifest.json');
  if (await fileExists(prevManifestPath)) {
    try {
      prevManifest = JSON.parse(await fs.readFile(prevManifestPath, 'utf8')) as CompilationManifest;
    } catch {
      prevManifest = null;
    }
  }

  const prevFileHashes = new Map<string, { sha256: string; ownership: string }>();
  for (const rec of prevManifest?.generatedFiles ?? []) {
    prevFileHashes.set(rec.path, { sha256: rec.sha256, ownership: rec.ownership });
  }

  // Check manual modifications before writing anything
  for (const file of result.files) {
    if (hasPathTraversal(file.path)) {
      throw new VfsSecurityError(`Refusing to write unsafe path "${file.path}"`, 'MP7001');
    }
    const dest = path.resolve(outAbs, file.path);
    const rel = path.relative(outAbs, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new VfsSecurityError(`Output path escapes output directory: "${file.path}"`, 'MP7001');
    }

    if (file.path.startsWith('src/custom/') && (await fileExists(dest))) {
      summary.skippedCustom.push(file.path);
      continue;
    }

    if (file.kind === 'code' || file.kind === 'config') {
      if (await fileExists(dest)) {
        const currentBytes = await fs.readFile(dest);
        const currentHash = sha256(new Uint8Array(currentBytes));
        const newHash = sha256(file.content);
        const prev = prevFileHashes.get(file.path);
        if (currentHash !== newHash && (!prev || prev.sha256 !== currentHash)) {
          if (!options.force) {
            throw new VfsSecurityError(
              `Manual modifications detected in "${file.path}"; re-run with --force to backup and overwrite`,
              'MP7002',
            );
          }
        }
      }
    }
  }

  if (options.dryRun) {
    for (const file of result.files) {
      if (!summary.skippedCustom.includes(file.path)) {
        summary.written.push(file.path);
      }
    }
    return summary;
  }

  // Stage files into temporary directory and commit
  const stageDir = path.join(outAbs, '.weapp-convertor-staging');
  await fs.rm(stageDir, { recursive: true, force: true });
  await fs.mkdir(outAbs, { recursive: true });

  try {
    for (const file of result.files) {
      if (summary.skippedCustom.includes(file.path)) continue;

      const dest = path.resolve(outAbs, file.path);
      const staged = path.resolve(stageDir, file.path);
      await fs.mkdir(path.dirname(staged), { recursive: true });
      await fs.writeFile(staged, file.content);

      if ((file.kind === 'code' || file.kind === 'config') && (await fileExists(dest))) {
        const currentBytes = await fs.readFile(dest);
        const currentHash = sha256(new Uint8Array(currentBytes));
        const newHash = sha256(file.content);
        const prev = prevFileHashes.get(file.path);
        if (currentHash !== newHash && (!prev || prev.sha256 !== currentHash) && options.force) {
          const bakPath = `${dest}.bak`;
          await fs.copyFile(dest, bakPath);
          summary.backedUp.push(file.path);
        }
      }

      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(staged, dest);
      summary.written.push(file.path);
    }

    // Delete stale generated files that match previous manifest hash
    const newPathSet = new Set(result.files.map((f) => f.path));
    for (const [oldPath, info] of prevFileHashes.entries()) {
      if (info.ownership !== 'generated' || newPathSet.has(oldPath)) continue;
      const oldAbs = path.resolve(outAbs, oldPath);
      if (await fileExists(oldAbs)) {
        const currentHash = sha256(new Uint8Array(await fs.readFile(oldAbs)));
        if (currentHash === info.sha256) {
          await fs.rm(oldAbs);
          summary.deletedStale.push(oldPath);
        }
      }
    }
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }

  return summary;
}
