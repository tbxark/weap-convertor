import fs from 'node:fs/promises';
import path from 'node:path';
import { watch } from 'chokidar';
import {
  basenamePosix,
  hasBlockingDiagnostics,
  normalizeCompileOptions,
  normalizePosixPath,
  type CompileOptions,
  type CompileResult,
  type ComponentInput,
} from '@weapp-convertor/core';
import { compile, compileProject } from '@weapp-convertor/compiler';
import { NodeVirtualFileSystem } from './vfs.js';
import { writeResult, type WriteResultOptions, type WriteSummary } from './writer.js';

const STYLE_EXTENSIONS = ['.wxss', '.css', '.less', '.scss', '.sass'] as const;

export async function compileDirectory(
  inputPath: string,
  partialOptions: Partial<CompileOptions> = {},
): Promise<CompileResult> {
  const absInput = path.resolve(inputPath);
  const stat = await fs.stat(absInput);

  if (stat.isFile()) {
    const ext = path.extname(absInput).toLowerCase();
    if (ext !== '.wxml') {
      throw new Error(`Expected a .wxml file or directory, got "${inputPath}"`);
    }
    const dir = path.dirname(absInput);
    const base = path.basename(absInput, '.wxml');
    const vfs = new NodeVirtualFileSystem(dir, {
      ...(partialOptions.ignore ? { ignore: partialOptions.ignore } : {}),
    });
    const wxmlContent = await fs.readFile(absInput, 'utf8');
    const componentInput: ComponentInput = {
      componentName: base,
      filename: `${base}.wxml`,
      wxml: wxmlContent,
    };

    for (const sExt of STYLE_EXTENSIONS) {
      const stylePath = path.join(dir, `${base}${sExt}`);
      try {
        await fs.access(stylePath);
        componentInput.styles = [
          { path: `${base}${sExt}`, content: await fs.readFile(stylePath, 'utf8') },
        ];
        break;
      } catch {
        // continue
      }
    }

    const opts = normalizeCompileOptions({ ...partialOptions, fs: vfs }, 'view');
    return compile(componentInput, opts);
  }

  const mode = partialOptions.migration ?? 'project';
  const vfs = new NodeVirtualFileSystem(absInput, {
    ...(partialOptions.ignore ? { ignore: partialOptions.ignore } : {}),
  });

  if (mode === 'component') {
    // Find component entry files inside directory (prefer index.wxml or single *.wxml)
    const files = await fs.readdir(absInput);
    const wxmlFiles = files.filter((f) => f.endsWith('.wxml'));
    const entryWxml = wxmlFiles.includes('index.wxml') ? 'index.wxml' : wxmlFiles[0];
    if (!entryWxml) {
      throw new Error(`No .wxml file found in component directory "${inputPath}"`);
    }
    const base = basenamePosix(entryWxml, '.wxml');
    const compName = path.basename(absInput);

    const input: ComponentInput = {
      componentName: compName,
      filename: entryWxml,
      wxml: await vfs.readText(entryWxml),
    };

    for (const jsCand of [`${base}.ts`, `${base}.js`]) {
      if (await vfs.exists(jsCand)) {
        input.script = { path: jsCand, content: await vfs.readText(jsCand) };
        break;
      }
    }

    const foundStyles: { path: string; content: string }[] = [];
    for (const sExt of STYLE_EXTENSIONS) {
      const sCand = `${base}${sExt}`;
      if (await vfs.exists(sCand)) {
        foundStyles.push({ path: sCand, content: await vfs.readText(sCand) });
      }
    }
    if (foundStyles.length > 0) {
      input.styles = foundStyles;
    }

    if (await vfs.exists(`${base}.json`)) {
      input.json = { path: `${base}.json`, content: await vfs.readText(`${base}.json`) };
    }

    return compile(input, { ...partialOptions, migration: 'component', fs: vfs });
  }

  if (mode === 'view') {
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

  const runOnce = async () => {
    activeAbort?.abort();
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
      hooks.onSuccess?.(result, summary);
    } catch (err) {
      if (!controller.signal.aborted) {
        hooks.onError?.(err);
      }
    }
  };

  const watcher = watch(absInput, {
    ignored: [absOut, '**/node_modules/**', '**/dist/**', '**/.git/**'],
    ignoreInitial: false,
    awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 25 },
  });

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void runOnce();
    }, 120);
  };

  watcher.on('add', schedule);
  watcher.on('change', schedule);
  watcher.on('unlink', schedule);

  return {
    async close() {
      if (timer) clearTimeout(timer);
      activeAbort?.abort();
      await watcher.close();
    },
  };
}
