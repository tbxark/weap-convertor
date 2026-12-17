import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ConvertInputError,
  hasPathTraversal,
  normalizePosixPath,
  sha256,
  type CompileOptions,
  type ConvertDepsMode,
  type ConvertEmit,
  type ConvertJsonRole,
  type ConvertKind,
  type ConvertResult,
} from '@weapp-convertor/core';
import { convertUnit } from '@weapp-convertor/compiler';
import { NodeVirtualFileSystem } from './vfs.js';

export interface ConvertPathOptions {
  /** MiniProgram root. Inputs and templates resolve against its source root when set. */
  root?: string;
  emit?: ConvertEmit;
  deps?: ConvertDepsMode;
  template?: string;
  part?: string;
  role?: ConvertJsonRole;
  cwd?: string;
}

export interface ConvertPathResult extends ConvertResult {
  /** SHA-256 of the real path of the VFS root, recorded with written candidates. */
  inputPathHash: string;
  /** Absolute VFS root, containing project.config.json when one was found. */
  rootDir: string;
  /** Absolute source root (rootDir joined with miniprogramRoot). */
  sourceDir: string;
}

const isUrl = (value: string) => /^https?:\/\//i.test(value);

async function stat(target: string) {
  return fs.stat(target).catch(() => undefined);
}

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns miniprogramRoot relative to `dir` when project.config.json points at an app.json. */
export async function miniprogramRootOf(dir: string): Promise<string | undefined> {
  const config = await readJson(path.join(dir, 'project.config.json'));
  const raw = config?.miniprogramRoot;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const norm = normalizePosixPath(raw);
  if (!norm || norm === '.' || hasPathTraversal(norm)) return undefined;
  return (await stat(path.join(dir, norm, 'app.json')))?.isFile() ? norm : undefined;
}

async function isMiniProgramApp(dir: string): Promise<boolean> {
  const app = await readJson(path.join(dir, 'app.json'));
  return Boolean(app && Array.isArray(app.pages));
}

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/** Finds the nearest MiniProgram project above `start`, stopping at a repository boundary. */
export async function findProject(
  start: string,
): Promise<{ rootDir: string; sourceDir: string } | undefined> {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const mp = await miniprogramRootOf(dir);
    if (mp) return { rootDir: dir, sourceDir: path.join(dir, mp) };
    if (
      (await stat(path.join(dir, 'project.config.json')))?.isFile() ||
      (await isMiniProgramApp(dir))
    )
      return { rootDir: dir, sourceDir: dir };
    if ((await stat(path.join(dir, '.git'))) || path.dirname(dir) === dir) return undefined;
  }
}

async function realInside(root: string, candidate: string, what: string): Promise<void> {
  // Resolve the deepest existing ancestor so missing prefixes such as `pages/home/index` work.
  let existing = candidate;
  while (!(await stat(existing)) && path.dirname(existing) !== existing)
    existing = path.dirname(existing);
  const [realRoot, realExisting] = await Promise.all([fs.realpath(root), fs.realpath(existing)]);
  if (!inside(realRoot, realExisting))
    throw new ConvertInputError(`${what} escapes the MiniProgram root: ${candidate}`, 'MP7001');
}

function toPosix(rel: string): string {
  return normalizePosixPath(rel.split(path.sep).join('/')) || '.';
}

export async function convertPath(
  kind: ConvertKind,
  input: string,
  compileOptions: Partial<CompileOptions> = {},
  options: ConvertPathOptions = {},
): Promise<ConvertPathResult> {
  const cwd = options.cwd ?? process.cwd();
  let rootDir: string;
  let sourceDir: string;
  let inputAbs: string | undefined;
  if (options.root) {
    rootDir = path.resolve(cwd, options.root);
    if (!(await stat(rootDir))?.isDirectory())
      throw new ConvertInputError('--root must be a directory: ' + options.root, 'MP5004');
    const mp = compileOptions.miniprogramRoot ?? (await miniprogramRootOf(rootDir));
    if (mp) {
      const normMp = normalizePosixPath(mp);
      if (hasPathTraversal(normMp) || path.isAbsolute(mp)) {
        throw new ConvertInputError('miniprogramRoot escapes the MiniProgram root: ' + mp, 'MP7001');
      }
      sourceDir = path.resolve(rootDir, normMp);
      if (!inside(rootDir, sourceDir)) {
        throw new ConvertInputError('miniprogramRoot escapes the MiniProgram root: ' + mp, 'MP7001');
      }
    } else {
      sourceDir = rootDir;
    }
    if (!isUrl(input)) inputAbs = path.resolve(sourceDir, input);
  } else if (isUrl(input)) {
    rootDir = sourceDir = cwd;
  } else {
    inputAbs = path.resolve(cwd, input);
    const info = await stat(inputAbs);
    const start = info?.isDirectory() ? inputAbs : path.dirname(inputAbs);
    if (!(await stat(start))?.isDirectory())
      throw new ConvertInputError('Input not found: ' + input, 'MP5001');
    const found = await findProject(start);
    rootDir = found?.rootDir ?? start;
    sourceDir = found?.sourceDir ?? start;
    if (compileOptions.miniprogramRoot) {
      const normMp = normalizePosixPath(compileOptions.miniprogramRoot);
      if (hasPathTraversal(normMp) || path.isAbsolute(compileOptions.miniprogramRoot)) {
        throw new ConvertInputError(
          'miniprogramRoot escapes the MiniProgram root: ' + compileOptions.miniprogramRoot,
          'MP7001',
        );
      }
      sourceDir = path.resolve(rootDir, normMp);
      if (!inside(rootDir, sourceDir)) {
        throw new ConvertInputError(
          'miniprogramRoot escapes the MiniProgram root: ' + compileOptions.miniprogramRoot,
          'MP7001',
        );
      }
    }
  }

  let relInput = input;
  if (inputAbs) {
    if (!inside(rootDir, inputAbs))
      throw new ConvertInputError('Input escapes the MiniProgram root: ' + input, 'MP7001');
    await realInside(rootDir, inputAbs, 'Input');
    relInput =
      inputAbs === rootDir || inputAbs === sourceDir
        ? '.'
        : inside(sourceDir, inputAbs)
          ? toPosix(path.relative(sourceDir, inputAbs))
          : (() => {
              throw new ConvertInputError('Input lies outside miniprogramRoot: ' + input, 'MP7001');
            })();
  }
  let template: string | undefined;
  if (options.template) {
    const templateAbs = path.resolve(options.root ? sourceDir : cwd, options.template);
    if (!inside(sourceDir, templateAbs))
      throw new ConvertInputError(
        'Template escapes the source root: ' + options.template,
        'MP7001',
      );
    await realInside(rootDir, templateAbs, 'Template');
    template = toPosix(path.relative(sourceDir, templateAbs));
  }

  const vfs = new NodeVirtualFileSystem(rootDir, {
    ...(compileOptions.ignore ? { ignore: compileOptions.ignore } : {}),
  });
  const miniprogramRoot = toPosix(path.relative(rootDir, sourceDir));
  const result = await convertUnit(
    {
      kind,
      input: relInput,
      fs: vfs,
      ...(options.emit ? { emit: options.emit } : {}),
      ...(options.deps ? { deps: options.deps } : {}),
      ...(template ? { template } : {}),
      ...(options.part ? { part: options.part } : {}),
      ...(options.role ? { role: options.role } : {}),
    },
    {
      ...compileOptions,
      ...(miniprogramRoot !== '.' ? { miniprogramRoot } : {}),
    },
  );
  return {
    ...result,
    inputPathHash: sha256(await fs.realpath(rootDir)),
    rootDir,
    sourceDir,
  };
}
