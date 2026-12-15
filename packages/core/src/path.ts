export function normalizePosixPath(input: string): string {
  const slashFixed = input.replace(/\\/g, '/');
  const isAbsolute = slashFixed.startsWith('/');
  const parts = slashFixed.split('/');
  const stack: string[] = [];

  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!isAbsolute) {
        stack.push('..');
      }
      continue;
    }
    stack.push(part);
  }

  const joined = stack.join('/');
  return isAbsolute ? `/${joined}` : joined || '.';
}

export function hasPathTraversal(input: string): boolean {
  const normalized = normalizePosixPath(input);
  return normalized === '..' || normalized.startsWith('../');
}

export function resolveRelativePosix(fromFile: string, target: string): string {
  if (target.startsWith('/')) {
    return normalizePosixPath(target.slice(1));
  }
  const fromDir = dirnamePosix(fromFile);
  if (fromDir === '.' || fromDir === '') {
    return normalizePosixPath(target);
  }
  return normalizePosixPath(`${fromDir}/${target}`);
}

export function applyResolveAlias(
  rawRef: string,
  aliases?: Readonly<Record<string, string>>,
): { resolved: string; matched: boolean } {
  if (!aliases) return { resolved: rawRef, matched: false };
  let bestPatternLen = -1;
  let bestResult: string | undefined;

  for (const [pattern, target] of Object.entries(aliases)) {
    if (pattern.endsWith('/*') && target.endsWith('/*')) {
      const prefix = pattern.slice(0, -1);
      const targetPrefix = target.slice(0, -1);
      if (rawRef.startsWith(prefix) && prefix.length > bestPatternLen) {
        bestPatternLen = prefix.length;
        const rest = rawRef.slice(prefix.length);
        const cleanTarget = targetPrefix.startsWith('/') ? targetPrefix.slice(1) : targetPrefix;
        bestResult = normalizePosixPath(`${cleanTarget}${rest}`);
      }
    } else if (rawRef === pattern && pattern.length > bestPatternLen) {
      bestPatternLen = pattern.length;
      const cleanTarget = target.startsWith('/') ? target.slice(1) : target;
      bestResult = normalizePosixPath(cleanTarget);
    }
  }

  if (bestResult !== undefined) {
    return { resolved: bestResult, matched: true };
  }
  return { resolved: rawRef, matched: false };
}

export function resolveProjectPath(
  fromFile: string,
  rawRef: string,
  opts?: {
    aliases?: Readonly<Record<string, string>>;
    miniprogramRoot?: string;
    relativeByDefault?: boolean;
  },
): string {
  if (rawRef.startsWith('plugin://') || rawRef.startsWith('wx://')) {
    return rawRef;
  }

  const root = opts?.miniprogramRoot ? normalizePosixPath(opts.miniprogramRoot) : '';
  const joinProjectRoot = (relPath: string): string => {
    const clean = normalizePosixPath(relPath);
    if (!root || root === '.' || clean === root || clean.startsWith(`${root}/`)) {
      return clean;
    }
    return normalizePosixPath(`${root}/${clean}`);
  };

  const aliased = applyResolveAlias(rawRef, opts?.aliases);
  if (aliased.matched) {
    return joinProjectRoot(aliased.resolved);
  }

  if (rawRef.startsWith('/')) {
    return joinProjectRoot(rawRef.slice(1));
  }

  if (rawRef.startsWith('.') || opts?.relativeByDefault) {
    return resolveRelativePosix(fromFile, rawRef);
  }

  return normalizePosixPath(rawRef);
}

export function dirnamePosix(filePath: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf('/');
  if (idx === -1) return '.';
  if (idx === 0) return '/';
  return norm.slice(0, idx);
}

export function basenamePosix(filePath: string, ext?: string): string {
  const norm = normalizePosixPath(filePath);
  const idx = norm.lastIndexOf('/');
  const base = idx === -1 ? norm : norm.slice(idx + 1);
  if (ext && base.endsWith(ext)) {
    return base.slice(0, -ext.length);
  }
  return base;
}

export function extnamePosix(filePath: string): string {
  const base = basenamePosix(filePath);
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx);
}

export function relativePosix(fromDir: string, toPath: string): string {
  const fromParts = normalizePosixPath(fromDir)
    .split('/')
    .filter((p) => p && p !== '.');
  const toParts = normalizePosixPath(toPath)
    .split('/')
    .filter((p) => p && p !== '.');

  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }

  const up = Array.from({ length: fromParts.length - common }, () => '..');
  const down = toParts.slice(common);
  const res = [...up, ...down].join('/');
  return res || '.';
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function isWindowsReservedName(filePath: string): boolean {
  const parts = normalizePosixPath(filePath).split('/');
  return parts.some((segment) => WINDOWS_RESERVED.test(segment));
}

export function offsetToLineColumn(
  content: string,
  offset: number,
): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 1;
  let lastLineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lastLineStart = i + 1;
    }
  }
  return { line, column: clamped - lastLineStart + 1 };
}
