import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@weapp-convertor/core';
import { createNodeCache } from './cache.js';
import {
  verifyProject,
  compileDirectory,
  watchDirectory,
  NodeVirtualFileSystem,
  writeResult,
} from './index.js';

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
  it('revalidates transitive template and stylesheet reads across persistent cache hits', async () => {
    const root = await makeTempDir('mp-cache-in-');
    const base = await makeTempDir('mp-cache-store-');
    const write = (name: string, content: string) => fs.writeFile(path.join(root, name), content);
    await write('app.json', JSON.stringify({ pages: ['home'] }));
    await write('home.js', 'Page({data:{title:"cached"}})');
    await write('home.wxml', '<include src="./child.wxml"/>');
    await write('child.wxml', '<text class="label">{{title}}</text>');
    await write('home.wxss', '@import "./theme.wxss";');
    await write('theme.wxss', '.label{color:red}');
    const compile = (cache?: ReturnType<typeof createNodeCache>) =>
      compileDirectory(root, { migration: 'project', emitIR: true, ...(cache ? { cache } : {}) });
    const cold = await compile(createNodeCache(base));
    expect(cold.status).toBe('success');
    const cache = createNodeCache(base);
    const warm = await compile(cache);
    for (const key of ['files', 'diagnostics', 'manifest'] as const)
      expect(warm[key]).toEqual(cold[key]);
    expect((await cache.stats()).hits).toBeGreaterThan(0);
    await write('theme.wxss', '.label{color:blue}');
    await write('child.wxml', '<text class="label">updated {{title}}</text>');
    const updated = await compile(cache);
    expect(updated.files).not.toEqual(cold.files);
    expect(updated.files).toEqual((await compile()).files);
    expect((await cache.stats(true)).entries).toBeGreaterThan(0);
    expect((await cache.stats()).entries).toBe(0);
  });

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

    expect((await writeResult(result, outDir, { inputRoot: inDir })).preserved).toContain(
      generatedView.path,
    );

    // With force: creates .bak and overwrites
    const forced = await writeResult(result, outDir, { inputRoot: inDir, force: true });
    expect(forced.backedUp).toContain(generatedView.path);
  });
});

describe('file discovery, watch and output ownership', () => {
  async function setup() {
    const root = await makeTempDir('mp-output-');
    const entry = path.join(root, 'card.wxml');
    const output = path.join(root, 'out');
    await fs.writeFile(entry, '<image src="./icon.png"/>');
    await fs.writeFile(path.join(root, 'icon.png'), new Uint8Array([0, 255, 123]));
    return { root, entry, output, result: await compileDirectory(entry) };
  }

  it('copies files once, preserves existing backups and checks modified assets', async () => {
    const { output, result } = await setup();
    expect(result.status).toBe('success');
    await writeResult(result, output);
    expect((await writeResult(result, output)).written).toEqual([]);
    const asset = result.files.find((f) => f.kind === 'asset')!;
    const dest = path.join(output, asset.path);
    expect(await fs.readFile(dest)).toEqual(Buffer.from([0, 255, 123]));
    await fs.writeFile(dest, 'my icon');
    await fs.writeFile(dest + '.bak', 'older icon');
    expect((await writeResult(result, output)).preserved).toContain(asset.path);
    const plan = await writeResult(result, output, { force: true, dryRun: true });
    expect(await fs.readFile(dest, 'utf8')).toBe('my icon');
    expect(await writeResult(result, output, { force: true })).toEqual(plan);
    expect(await fs.readFile(dest + '.bak', 'utf8')).toBe('older icon');
    expect(await fs.readFile(dest + '.bak.1', 'utf8')).toBe('my icon');
  });

  it('rejects symlinked output parents, a nested input alias and stale paths outside output', async () => {
    const { root, output, result } = await setup();
    const outside = await makeTempDir('mp-unrelated-');
    await fs.mkdir(output);
    await fs.symlink(outside, path.join(output, 'src'));
    await expect(writeResult(result, output, { force: true })).rejects.toThrow(/Symlink/);
    await expect(new NodeVirtualFileSystem(output).list('src')).rejects.toThrow(/Symlink/);
    expect(await fs.readdir(outside)).toEqual([]);
    await fs.unlink(path.join(output, 'src'));
    await fs.symlink(root, path.join(outside, 'alias'));
    await expect(
      writeResult(result, path.join(outside, 'alias/new'), { inputRoot: root }),
    ).rejects.toThrow(/overlap/);
    await fs.mkdir(path.join(output, 'migration'));
    const stale = {
      path: '../card.wxml',
      ownership: 'generated',
      sha256: sha256(await fs.readFile(path.join(root, 'card.wxml'))),
    };
    await fs.writeFile(
      path.join(output, 'migration/manifest.json'),
      JSON.stringify({ generatedFiles: [stale] }),
    );
    await expect(writeResult(result, output)).rejects.toThrow(/Unsafe output path/);
    expect(await fs.readFile(path.join(root, 'card.wxml'), 'utf8')).toContain('icon.png');
    expect(await fs.readdir(output)).toEqual(['migration']);
  });

  it('previews stale files and preserves custom files, hand edits, and unrelated staging directories', async () => {
    const { entry, output, result } = await setup();
    const custom = 'src/custom/manual.ts';
    const stage = path.join(output, '.weapp-convertor-staging');
    await fs.mkdir(stage, { recursive: true });
    await fs.mkdir(path.join(output, 'src/custom'), { recursive: true });
    await fs.writeFile(path.join(output, custom), 'mine');
    result.files.push({ path: custom, kind: 'code', content: 'seed' });
    expect((await writeResult(result, output, { force: true })).skippedCustom).toEqual([custom]);
    expect(await fs.readFile(path.join(output, custom), 'utf8')).toBe('mine');
    expect(await fs.readdir(stage)).toEqual([]);
    await fs.writeFile(entry, '<view/>');
    const next = await compileDirectory(entry);
    const plan = await writeResult(next, output, { dryRun: true });
    expect(plan.deletedStale).toEqual(['src/generated/assets/icon.png']);
    expect(await writeResult(next, output)).toEqual(plan);
    await expect(fs.stat(path.join(output, plan.deletedStale[0]!))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('verifies the current output after manual edits and deletions', async () => {
    const { output, result } = await setup();
    await writeResult(result, output);
    const file = path.join(output, result.files.find((f) => f.path.endsWith('CardView.tsx'))!.path);
    expect((await verifyProject(output)).checks.syntax).toBe('PASS');
    await fs.appendFile(file, "\n// require('./not-an-import')\n");
    expect((await verifyProject(output)).checks.imports).toBe('PASS');
    await fs.appendFile(file, "\nimport './absent';");
    expect((await verifyProject(output)).checks.imports).toBe('FAIL');
    await fs.appendFile(file, 'const broken = ;');
    expect((await verifyProject(output)).checks.syntax).toBe('FAIL');
    await fs.unlink(file);
    expect((await verifyProject(output)).ok).toBe(false);
  });

  it('keeps both sides of conflicts and never adopts the local edit', async () => {
    const { root, entry, output, result } = await setup();
    await writeResult(result, output);
    const name = 'src/generated/assets/icon.png';
    await fs.writeFile(path.join(output, name), 'manual');
    await fs.writeFile(path.join(root, 'icon.png'), 'updated');
    const next = await compileDirectory(entry);
    const plan = await writeResult(next, output, { dryRun: true });
    expect(plan.conflicts).toContain(name);
    expect(await writeResult(next, output)).toEqual(plan);
    const report = JSON.parse(
      await fs.readFile(path.join(output, 'migration/report.json'), 'utf8'),
    );
    expect(report.tasks).toContainEqual(
      expect.objectContaining({ blocking: true, targets: [name, 'migration/conflicts/' + name] }),
    );
    expect((await writeResult(next, output)).conflicts).toContain(name);
    expect(await fs.readFile(path.join(output, 'migration/conflicts', name), 'utf8')).toBe(
      'updated',
    );
    expect(await fs.readFile(path.join(output, name), 'utf8')).toBe('manual');
    await fs.writeFile(entry, '<view/>');
    expect((await writeResult(await compileDirectory(entry), output)).orphaned).toContain(name);
  });

  it('retains previous ownership across partial builds and cleans up on recovery', async () => {
    const { entry, output, result } = await setup();
    await writeResult(result, output);
    await fs.writeFile(entry, '<view/>');
    const next = await compileDirectory(entry);
    const partial = await writeResult({ ...next, status: 'partial' }, output);
    expect(partial.deletedStale).toEqual([]);
    expect((await writeResult(next, output)).deletedStale).toEqual([
      'src/generated/assets/icon.png',
    ]);
  });

  it('requires an unambiguous component, loads sibling script files and honors explicit style entries', async () => {
    const { root, entry } = await setup();
    await fs.writeFile(path.join(root, 'other.wxml'), '<view/>');
    await fs.writeFile(path.join(root, 'card.ts'), 'Component({data:{value:1}})');
    await fs.writeFile(path.join(root, 'card.css'), 'image{width:12px}');
    await fs.writeFile(path.join(root, 'card.wxss'), 'image{width:20px}');
    await expect(compileDirectory(root, { migration: 'component' })).rejects.toThrow(/Multiple/);
    expect((await compileDirectory(entry)).diagnostics.map((d) => d.code)).toContain('MP3001');
    const result = await compileDirectory(entry, {
      migration: 'component',
      styles: { entries: { card: 'card.css' } },
    });
    expect(result.status).toBe('success');
    expect(result.files.some((f) => f.path.endsWith('useCard.ts'))).toBe(true);
    expect(result.manifest.stylesOrigin.Card).toEqual(['card.css']);
  });

  it('watches sibling styles when watching a single view and closes cleanly', async () => {
    const { root, entry, output } = await setup();
    const updates: string[][] = [];
    const errors: unknown[] = [];
    const controller = watchDirectory(
      entry,
      output,
      {},
      {},
      {
        onSuccess(result) {
          updates.push(result.manifest.stylesOrigin.Card!);
        },
        onError(error) {
          errors.push(error);
        },
      },
    );
    try {
      await vi.waitFor(() => expect(updates).toHaveLength(1), { timeout: 5000 });
      await fs.writeFile(path.join(root, 'card.wxss'), 'image{width:20px}');
      await vi.waitFor(() => expect(updates.at(-1)).toEqual(['card.wxss']), { timeout: 5000 });
      expect(errors).toEqual([]);
    } finally {
      await controller.close();
    }
  });
});
