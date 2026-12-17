import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import path from 'node:path';
import { watch } from 'chokidar';
import {
  hasBlockingDiagnostics,
  normalizePosixPath,
  sha256,
  type CompileOptions,
  type CompileResult,
} from '@weapp-convertor/core';
import { compileEntry, compileProject } from '@weapp-convertor/compiler';
import { NodeVirtualFileSystem } from './vfs.js';
import { writeResult, type WriteResultOptions, type WriteSummary } from './writer.js';

export async function compileDirectory(
  inputPath: string,
  partialOptions: Partial<CompileOptions> = {},
): Promise<CompileResult & { inputPathHash: string }> {
  const absInput = path.resolve(inputPath);
  // Keep machine-specific identity out of portable compilation artifacts.
  const inputPathHash = sha256(await fs.realpath(absInput));
  return { ...(await compileInput(absInput, partialOptions)), inputPathHash };
}

async function compileInput(
  absInput: string,
  partialOptions: Partial<CompileOptions>,
): Promise<CompileResult> {
  const stat = await fs.stat(absInput);

  const mode = partialOptions.migration ?? (stat.isFile() ? 'view' : 'project');
  const vfs = new NodeVirtualFileSystem(stat.isFile() ? path.dirname(absInput) : absInput, {
    ...(partialOptions.ignore ? { ignore: partialOptions.ignore } : {}),
  });

  if (stat.isFile()) {
    if (mode === 'project') throw new Error('Project migration requires a directory');
    return compileEntry(vfs, path.basename(absInput), path.parse(absInput).name, {
      ...partialOptions,
      migration: mode,
    });
  }

  if (mode === 'component') {
    const files = (await fs.readdir(absInput, { withFileTypes: true }))
      .filter((f) => f.isFile() && /\.wxml$/i.test(f.name))
      .map((f) => f.name);
    const entry = files.includes('index.wxml') ? 'index.wxml' : files[0];
    if (!entry) throw new Error('No .wxml file found in component directory "' + absInput + '"');
    if (entry !== 'index.wxml' && files.length > 1) {
      throw new Error(
        'Multiple .wxml files in "' + absInput + '". Specify the component file explicitly',
      );
    }
    return compileEntry(vfs, entry, path.basename(absInput), {
      ...partialOptions,
      migration: mode,
    });
  }

  if (mode !== 'project') {
    throw new Error('Directory input requires --migration component or --migration project');
  }

  return compileProject(
    { root: normalizePosixPath(path.basename(absInput)), fs: vfs },
    { ...partialOptions, migration: 'project', fs: vfs },
  );
}

export async function inspectDirectory(
  inputPath: string,
  partialOptions: Partial<CompileOptions> = {},
): Promise<{ result: CompileResult; hasBlockers: boolean }> {
  const result = await compileDirectory(inputPath, partialOptions);
  return {
    result,
    hasBlockers: hasBlockingDiagnostics(result.diagnostics),
  };
}

export interface WatchController {
  close(): Promise<void>;
}

export function watchDirectory(
  inputPath: string,
  outputDir: string,
  partialOptions: Partial<CompileOptions> = {},
  writeOpts: WriteResultOptions = {},
  hooks: {
    onSuccess?: (result: CompileResult, summary: WriteSummary | null) => void;
    onError?: (err: unknown) => void;
  } = {},
): WatchController {
  const absInput = path.resolve(inputPath);
  const absOut = path.resolve(outputDir);
  let timer: NodeJS.Timeout | null = null;
  let activeAbort: AbortController | null = null;

  let closed = false;
  let running = Promise.resolve();
  const runOnce = async () => {
    if (closed) return;
    const controller = new AbortController();
    activeAbort = controller;
    try {
      const result = await compileDirectory(absInput, {
        ...partialOptions,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      const summary =
        result.status !== 'failed'
          ? await writeResult(result, absOut, { ...writeOpts, inputRoot: absInput })
          : null;
      if (!closed) hooks.onSuccess?.(result, summary);
    } catch (err) {
      if (!controller.signal.aborted) {
        hooks.onError?.(err);
      }
    }
  };

  const root = statSync(absInput).isFile() ? path.dirname(absInput) : absInput;
  const watcher = watch(root, {
    ignored: (candidate) => {
      const rel = path.relative(root, candidate);
      return (
        candidate === absOut ||
        candidate.startsWith(absOut + path.sep) ||
        rel
          .split(path.sep)
          .some((part) => ['node_modules', 'dist', '.git', '.weapp-convertor'].includes(part)) ||
        Boolean(partialOptions.ignore?.some((pattern) => path.matchesGlob(rel, pattern)))
      );
    },
    followSymlinks: false,
    ignoreInitial: true,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 25 },
  });

  const schedule = () => {
    if (closed) return;
    activeAbort?.abort();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      // An in-progress commit must finish before a new compile can write.
      running = running
        .catch(() => undefined)
        .then(runOnce)
        .catch((err) => {
          hooks.onError?.(err);
        });
    }, 120);
  };

  watcher.once('ready', schedule);
  watcher.on('add', schedule);
  watcher.on('change', schedule);
  watcher.on('unlink', schedule);
  watcher.on('error', (err) => hooks.onError?.(err));

  return {
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      activeAbort?.abort();
      await watcher.close();
      await running;
    },
  };
}
