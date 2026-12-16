import type { LessLoadedFile, LessPlugin } from 'less';
import createLess from 'less/lib/less/index.js';
import defaultOptions from 'less/lib/less/default-options.js';
import * as sass from 'sass';
import {
  applyResolveAlias,
  DiagnosticCodes,
  dirnamePosix,
  extnamePosix,
  hasPathTraversal,
  normalizePosixPath,
  type CompilationContext,
} from '@weapp-convertor/core';

export const MAX_STYLE_BYTES = 1024 * 1024; // 1 MB safety cap

export interface PreprocessedStyle {
  css: string;
  sourceMap?: string;
  dependencies: string[];
  originalFile: string;
}

function isRemoteOrUnsupportedScheme(
  target: string,
  aliases?: Readonly<Record<string, string>>,
): boolean {
  const trimmed = target.trim();
  if (/^(https?:|data:|file:|npm:)/i.test(trimmed)) return true;
  if (trimmed.startsWith('~')) {
    return !applyResolveAlias(trimmed, aliases).matched;
  }
  return false;
}

function createVfsLessPlugin(
  ctx: CompilationContext,
  entryFile: string,
  dependencies: Set<string>,
): LessPlugin {
  return {
    install(lessInstance, pluginManager) {
      class VfsFileManager extends lessInstance.AbstractFileManager {
        override supports(): boolean {
          // Capture all imports so Less never falls back to host FileManager or UrlFileManager
          return true;
        }

        override supportsSync(): boolean {
          return false;
        }

        override async loadFile(
          filename: string,
          currentDirectory: string,
        ): Promise<LessLoadedFile> {
          ctx.checkAborted();
          if (isRemoteOrUnsupportedScheme(filename, ctx.aliases)) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.STYLE_IMPORT_DENIED,
              severity: 'error',
              message: `External or remote Less import "${filename}" is denied`,
              span: { file: entryFile, start: 0, end: 0 },
              feature: 'style.import',
              blocking: true,
            });
            throw new Error(`Denied external Less import: ${filename}`);
          }

          const baseFile = currentDirectory
            ? `${normalizePosixPath(currentDirectory)}/__cur__`
            : entryFile;
          const rawResolved = ctx.resolvePath(baseFile, filename, true);

          if (hasPathTraversal(rawResolved)) {
            ctx.addDiagnostic({
              code: DiagnosticCodes.STYLE_IMPORT_DENIED,
              severity: 'error',
              message: `Less import "${filename}" escapes project root`,
              span: { file: entryFile, start: 0, end: 0 },
              feature: 'style.import',
              blocking: true,
            });
            throw new Error(`Less import escapes root: ${filename}`);
          }

          const candidates = extnamePosix(rawResolved)
            ? [rawResolved]
            : [`${rawResolved}.less`, `${rawResolved}.css`, rawResolved];

          for (const candidate of candidates) {
            if (await ctx.fs.exists(candidate)) {
              const contents = await ctx.fs.readText(candidate);
              if (/@plugin\b/i.test(contents))
                throw new Error('Less @plugin is disabled in imports');
              dependencies.add(candidate);
              return { contents, filename: candidate };
            }
          }

          throw new Error(`Less import not found in VFS: ${rawResolved}`);
        }
      }

      pluginManager.addFileManager(new VfsFileManager());
    },
  };
}

async function resolveSassCandidate(
  ctx: CompilationContext,
  candidatePosix: string,
): Promise<string | null> {
  const dir = dirnamePosix(candidatePosix);
  const lastSlash = candidatePosix.lastIndexOf('/');
  const baseName = lastSlash === -1 ? candidatePosix : candidatePosix.slice(lastSlash + 1);
  const ext = extnamePosix(baseName);

  const tryPaths: string[] = [];
  if (ext) {
    tryPaths.push(candidatePosix);
    if (!baseName.startsWith('_')) {
      tryPaths.push(dir === '.' ? `_${baseName}` : `${dir}/_${baseName}`);
    }
  } else {
    for (const suffix of ['.scss', '.sass', '.css']) {
      tryPaths.push(`${candidatePosix}${suffix}`);
      if (!baseName.startsWith('_')) {
        tryPaths.push(dir === '.' ? `_${baseName}${suffix}` : `${dir}/_${baseName}${suffix}`);
      }
    }
    tryPaths.push(`${candidatePosix}/index.scss`, `${candidatePosix}/_index.scss`);
  }

  for (const p of tryPaths) {
    if (!hasPathTraversal(p) && (await ctx.fs.exists(p))) {
      return p;
    }
  }

  return null;
}

export async function preprocessStyle(
  source: string,
  file: string,
  ctx: CompilationContext,
): Promise<PreprocessedStyle> {
  ctx.checkAborted();
  const normFile = normalizePosixPath(file);
  if (source.length > MAX_STYLE_BYTES) {
    ctx.addDiagnostic({
      code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
      severity: 'error',
      message: `Style file "${normFile}" exceeds maximum size limit (${MAX_STYLE_BYTES} bytes)`,
      span: { file: normFile, start: 0, end: 0 },
      feature: 'style.size',
      blocking: true,
    });
    return { css: '', dependencies: [], originalFile: normFile };
  }

  const ext = extnamePosix(normFile).toLowerCase();
  const custom = ctx.preprocessors.get(ext);
  if (custom) {
    try {
      const { css, dependencies, map } = await custom.compile(source, normFile);
      return { css, dependencies, ...(map ? { sourceMap: map } : {}), originalFile: normFile };
    } catch (error) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
        severity: 'error',
        blocking: true,
        span: { file: normFile, start: 0, end: 0 },
        message: 'Preprocessor failed for ' + normFile + ': ' + String(error),
      });
      return { css: '', dependencies: [], originalFile: normFile };
    }
  }

  if (ext === '.wxss' || ext === '.css' || ext === '') {
    return { css: source, dependencies: [], originalFile: normFile };
  }

  if (ext === '.less') {
    if (/@plugin\b/i.test(source)) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.STYLE_IMPORT_DENIED,
        severity: 'error',
        message: 'Less "@plugin" directive is disabled for security',
        span: { file: normFile, start: 0, end: 0 },
        feature: 'style.less.security',
        blocking: true,
      });
      return { css: '', dependencies: [], originalFile: normFile };
    }

    const dependencies = new Set<string>();
    const vfsPlugin = createVfsLessPlugin(ctx, normFile, dependencies);

    try {
      // Use the host-independent Less engine. Only the virtual filesystem may load files.
      const less = Object.assign(createLess({}, [], '4.9.1'), {
        options: defaultOptions(),
        PluginLoader: class {},
      });
      const result = await less.render(source, {
        filename: normFile,
        javascriptEnabled: false,
        plugins: [vfsPlugin],
      });
      return {
        css: result.css,
        ...(result.map ? { sourceMap: result.map } : {}),
        dependencies: [...dependencies].sort(),
        originalFile: normFile,
      };
    } catch (err) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
        severity: 'error',
        message: `Less compilation failed in "${normFile}": ${err instanceof Error ? err.message : String(err)}`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'style.less',
        blocking: true,
      });
      return { css: '', dependencies: [...dependencies].sort(), originalFile: normFile };
    }
  }

  if (ext === '.scss' || ext === '.sass') {
    const dependencies = new Set<string>();
    const importer: sass.Importer<'async'> = {
      async canonicalize(url, context) {
        ctx.checkAborted();
        if (isRemoteOrUnsupportedScheme(url, ctx.aliases)) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.STYLE_IMPORT_DENIED,
            severity: 'error',
            message: `External Sass import "${url}" is denied`,
            span: { file: normFile, start: 0, end: 0 },
            feature: 'style.import',
            blocking: true,
          });
          throw new Error(`Denied Sass import: ${url}`);
        }
        const containingPath = context.containingUrl?.pathname
          ? context.containingUrl.pathname.replace(/^\/+/, '')
          : normFile;
        const target = ctx.resolvePath(containingPath, url, true);

        if (hasPathTraversal(target)) {
          ctx.addDiagnostic({
            code: DiagnosticCodes.STYLE_IMPORT_DENIED,
            severity: 'error',
            message: `Sass import "${url}" escapes project root`,
            span: { file: normFile, start: 0, end: 0 },
            feature: 'style.import',
            blocking: true,
          });
          throw new Error(`Sass import escapes root: ${url}`);
        }

        const found = await resolveSassCandidate(ctx, target);
        if (!found) {
          return null;
        }
        return new URL(`vfs:///${found}`);
      },
      async load(canonicalUrl) {
        if (canonicalUrl.protocol !== 'vfs:') {
          throw new Error(`Unauthorized Sass URL protocol: ${canonicalUrl.protocol}`);
        }
        const vfsPath = normalizePosixPath(canonicalUrl.pathname.replace(/^\/+/, ''));
        const content = await ctx.fs.readText(vfsPath);
        dependencies.add(vfsPath);
        const fExt = extnamePosix(vfsPath).toLowerCase();
        return {
          contents: content,
          syntax: fExt === '.sass' ? 'indented' : fExt === '.css' ? 'css' : 'scss',
        };
      },
    };

    try {
      const result = await sass.compileStringAsync(source, {
        syntax: ext === '.sass' ? 'indented' : 'scss',
        url: new URL(`vfs:///${normFile}`),
        sourceMap: true,
        importers: [importer],
      });
      return {
        css: result.css,
        ...(result.sourceMap ? { sourceMap: JSON.stringify(result.sourceMap) } : {}),
        dependencies: [...dependencies].sort(),
        originalFile: normFile,
      };
    } catch (err) {
      ctx.addDiagnostic({
        code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
        severity: 'error',
        message: `Sass compilation failed in "${normFile}": ${err instanceof Error ? err.message : String(err)}`,
        span: { file: normFile, start: 0, end: 0 },
        feature: 'style.sass',
        blocking: true,
      });
      return { css: '', dependencies: [...dependencies].sort(), originalFile: normFile };
    }
  }

  ctx.addDiagnostic({
    code: DiagnosticCodes.STYLE_PREPROCESS_ERROR,
    severity: 'error',
    message: `Unsupported style extension "${ext}" in "${normFile}"`,
    span: { file: normFile, start: 0, end: 0 },
    feature: 'style.extension',
    blocking: true,
  });
  return { css: '', dependencies: [], originalFile: normFile };
}
