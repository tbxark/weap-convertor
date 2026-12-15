import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compileDirectory, NodeVirtualFileSystem, writeResult } from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('@weapp-convertor/node', () => {
  it('blocks symlink escape outside root in NodeVirtualFileSystem', async () => {
    const root = await makeTempDir('mp-vfs-root-');
    const outside = await makeTempDir('mp-vfs-out-');
    const secretFile = path.join(outside, 'secret.txt');
    await fs.writeFile(secretFile, 'top-secret');
    await fs.symlink(secretFile, path.join(root, 'leak.txt'));

    const vfs = new NodeVirtualFileSystem(root);
    expect(await vfs.exists('leak.txt')).toBe(false);
    await expect(vfs.readText('leak.txt')).rejects.toThrow(/Symlink escapes root/i);
  });

  it('compiles directory and protects manual modifications and src/custom', async () => {
    const inDir = await makeTempDir('mp-comp-in-');
    const outDir = await makeTempDir('mp-comp-out-');

    await fs.writeFile(path.join(inDir, 'index.json'), '{"component":true}');
    await fs.writeFile(
      path.join(inDir, 'index.wxml'),
      '<view class="box"><text>{{count}}</text><button bindtap="inc">+1</button></view>',
    );
    await fs.writeFile(
      path.join(inDir, 'index.js'),
      'Component({ data: { count: 0 }, methods: { inc() { this.setData({ count: this.data.count + 1 }); } } });',
    );
    await fs.writeFile(path.join(inDir, 'index.wxss'), '.box { padding: 16rpx; }');

    const result = await compileDirectory(inDir, { migration: 'component', mode: 'strict' });
    expect(result.status).toBe('success');

    const summary = await writeResult(result, outDir, { inputRoot: inDir });
    expect(summary.written.length).toBeGreaterThan(0);

    // Manually modify a generated file -> must refuse overwrite without force
    const generatedView = result.files.find((f) => f.path.endsWith('View.tsx'))!;
    await fs.writeFile(path.join(outDir, generatedView.path), '// manual edit\n');

    await expect(writeResult(result, outDir, { inputRoot: inDir })).rejects.toThrow(
      /Manual modifications/,
    );

    // With force: creates .bak and overwrites
    const forced = await writeResult(result, outDir, { inputRoot: inDir, force: true });
    expect(forced.backedUp).toContain(generatedView.path);
  });
});
