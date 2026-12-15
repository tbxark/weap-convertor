import { describe, expect, it } from 'vitest';
import {
  ConfigFileSchema,
  MemoryVirtualFileSystem,
  SymbolAllocator,
  hasPathTraversal,
  isWindowsReservedName,
  normalizeCompileOptions,
  normalizePosixPath,
  resolveRelativePosix,
  sha256,
  sortDiagnostics,
  stableStringify,
} from './index.js';

describe('@weapp-convertor/core', () => {
  it('produces deterministic sha256 and stableStringify', () => {
    const h1 = sha256('hello world');
    const h2 = sha256('hello world');
    expect(h1).toBe(h2);
    expect(h1).toBe('b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');

    expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('normalizes POSIX paths and detects traversal / Windows reserved names', () => {
    expect(normalizePosixPath('pages\\home\\./index.wxml')).toBe('pages/home/index.wxml');
    expect(resolveRelativePosix('pages/home/index.wxml', '../card/index')).toBe('pages/card/index');
    expect(resolveRelativePosix('pages/home/index.wxml', '/components/card/index')).toBe(
      'components/card/index',
    );
    expect(hasPathTraversal('../../etc/passwd')).toBe(true);
    expect(hasPathTraversal('pages/../components/a')).toBe(false);
    expect(isWindowsReservedName('pages/con.wxml')).toBe(true);
    expect(isWindowsReservedName('pages/home/index.wxml')).toBe(false);
  });

  it('allocates conflict-free symbols', () => {
    const allocator = new SymbolAllocator();
    expect(allocator.allocate('scope', 'View')).toBe('View_2');
    expect(allocator.allocate('scope', 'count')).toBe('count');
    expect(allocator.allocate('scope', 'count')).toBe('count_2');
  });

  it('enforces VFS security boundaries', async () => {
    const vfs = new MemoryVirtualFileSystem({ 'pages/index/index.wxml': '<view/>' });
    expect(await vfs.exists('pages/index/index.wxml')).toBe(true);
    expect(await vfs.exists('../secret.txt')).toBe(false);
    expect(() => vfs.setFile('../escape.txt', 'bad')).toThrow();
    expect(() => vfs.setFile('nul.txt', 'bad')).toThrow();
  });

  it('validates strict ConfigFileSchema', () => {
    expect(() => ConfigFileSchema.parse({ unknownKey: 1 })).toThrow();
    expect(() => ConfigFileSchema.parse({ designWidth: -10 })).toThrow();
    expect(() => ConfigFileSchema.parse({ rpxMode: 'fixed' })).toThrow();
    expect(() => ConfigFileSchema.parse({ rpxMode: 'fixed', fixedWidth: 375 })).not.toThrow();
    expect(() =>
      ConfigFileSchema.parse({ styles: { entries: { a: '../outside.wxss' } } }),
    ).toThrow();

    const opts = normalizeCompileOptions({ rpxMode: 'responsive' }, 'view');
    expect(opts.designWidth).toBe(750);
    expect(opts.migration).toBe('view');
  });

  it('sorts diagnostics deterministically', () => {
    const sorted = sortDiagnostics([
      {
        code: 'MP1002',
        severity: 'error',
        message: 'b',
        span: { file: 'b.wxml', start: 5, end: 6 },
        blocking: true,
      },
      {
        code: 'MP1001',
        severity: 'error',
        message: 'a',
        span: { file: 'a.wxml', start: 10, end: 12 },
        blocking: true,
      },
      {
        code: 'MP1000',
        severity: 'warning',
        message: 'c',
        span: { file: 'a.wxml', start: 2, end: 3 },
        blocking: false,
      },
    ]);
    expect(sorted.map((d) => d.code)).toEqual(['MP1000', 'MP1001', 'MP1002']);
  });
});
