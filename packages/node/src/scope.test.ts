import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compileDirectory, watchDirectory, writeResult } from './index.js';

describe('output scope isolation', () => {
  let root: string;
  let out: string;
  let manifest: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-scope-'));
    out = path.join(root, 'out');
    manifest = path.join(out, 'migration/manifest.json');
  });
  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function source(name: string) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'app.json'), '{"pages":["index"]}');
    await fs.writeFile(path.join(dir, 'index.wxml'), '<text>Hello</text>');
    return dir;
  }

  async function snapshot() {
    const files = await fs.readdir(out, { recursive: true, withFileTypes: true });
    const contents = new Map<string, Buffer>();
    for (const file of files) {
      const name = path.join(file.parentPath, file.name);
      if (file.isFile()) contents.set(path.relative(out, name), await fs.readFile(name));
    }
    return contents;
  }

  it('never prunes a project or rewrites reports when switching to a component', async () => {
    const mini = path.resolve('examples/miniprogram');
    const project = await compileDirectory(mini);
    await writeResult(project, out);
    const before = await snapshot();
    const component = await compileDirectory(path.join(mini, 'components/counter'), {
      migration: 'component',
    });
    expect(component.status).toBe('success');
    for (const options of [{ dryRun: true }, {}, { force: true }]) {
      await expect(writeResult(component, out, options)).rejects.toMatchObject({ code: 'MP7004' });
      expect(await snapshot()).toEqual(before);
    }
    expect((await writeResult(project, out)).written).toEqual([]);
  });

  it('separates identical same-named entries and migration modes even without inputRoot', async () => {
    const a = path.join(await source('a'), 'index.wxml');
    const b = path.join(await source('b'), 'index.wxml');
    const view = await compileDirectory(a);
    await writeResult(view, out);
    for (const other of [
      await compileDirectory(b),
      await compileDirectory(a, { migration: 'component' }),
      await compileDirectory(path.dirname(a)),
      { ...view, manifest: { ...view.manifest, target: 'another' } },
    ]) {
      await expect(writeResult(other, out, { force: true })).rejects.toMatchObject({
        code: 'MP7004',
      });
    }
    expect(await fs.readFile(manifest, 'utf8')).not.toContain(root);
  });

  it('detects a changed component entry or miniprogramRoot under the same directory', async () => {
    const a = await source('a');
    const component = () => compileDirectory(a, { migration: 'component' });
    await writeResult(await component(), out);
    await fs.rename(path.join(a, 'index.wxml'), path.join(a, 'other.wxml'));
    await expect(writeResult(await component(), out)).rejects.toMatchObject({ code: 'MP7004' });
    const projects = path.join(root, 'mini');
    await source('mini/one');
    await source('mini/two');
    const setRoot = (name: string) =>
      fs.writeFile(
        path.join(projects, 'project.config.json'),
        JSON.stringify({ miniprogramRoot: name }),
      );
    const projectOut = path.join(root, 'project');
    await setRoot('one');
    await writeResult(await compileDirectory(projects), projectOut);
    await setRoot('two');
    await expect(writeResult(await compileDirectory(projects), projectOut)).rejects.toMatchObject({
      code: 'MP7004',
    });
  });

  it('keeps same-project cleanup across edits, aliases and option changes', async () => {
    const dir = await source('project');
    const alias = path.join(root, 'alias');
    await fs.symlink(dir, alias);
    await writeResult(await compileDirectory(dir, { emitIR: true }), out);
    await fs.writeFile(path.join(dir, 'index.wxml'), '<text>Edited</text>');
    const next = await compileDirectory(alias);
    const plan = await writeResult(next, out, { dryRun: true });
    expect(plan.deletedStale).toContain('migration/ir/Index.json');
    expect(await writeResult(next, out)).toEqual(plan);
    expect((await writeResult(next, out)).written).toEqual([]);
  });

  it('leaves legacy or broken manifests and initialized workspaces untouched', async () => {
    const result = await compileDirectory(await source('mini'));
    await fs.mkdir(path.dirname(manifest), { recursive: true });
    for (const old of ['{', JSON.stringify(result.manifest)]) {
      await fs.writeFile(manifest, old);
      await expect(writeResult(result, out, { force: true })).rejects.toMatchObject({
        code: 'MP7004',
      });
      expect(await fs.readFile(manifest, 'utf8')).toBe(old);
    }
    await fs.unlink(manifest);
    await fs.mkdir(path.join(out, 'migration/workspace'));
    await fs.writeFile(path.join(out, 'migration/workspace/workspace.json'), '{}');
    await expect(writeResult(result, out)).rejects.toMatchObject({ code: 'MP7004' });
    expect([...(await snapshot()).keys()]).toEqual(['migration/workspace/workspace.json']);
  });

  it('blocks watch writes to another scope before the first output change', async () => {
    const dir = await source('mini');
    await writeResult(await compileDirectory(dir), out);
    const before = await snapshot();
    const onError = vi.fn();
    const controller = watchDirectory(
      path.join(dir, 'index.wxml'),
      out,
      {},
      { force: true },
      { onError },
    );
    try {
      await vi.waitFor(
        () => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'MP7004' })),
        { timeout: 4000 },
      );
    } finally {
      await controller.close();
    }
    expect(await snapshot()).toEqual(before);
  });

  it('prevents takeover after a lost manifest and refuses to force over an existing host', async () => {
    const project = await compileDirectory(await source('mini'));
    await writeResult(project, out);
    await fs.rm(path.dirname(manifest), { recursive: true });
    const before = await snapshot();
    await expect(writeResult(project, out, { force: true })).rejects.toMatchObject({
      code: 'MP7004',
    });
    expect(await snapshot()).toEqual(before);

    const host = path.join(root, 'host');
    await fs.mkdir(host);
    await fs.writeFile(path.join(host, 'package.json'), '{}');
    const view = await compileDirectory(path.join(root, 'mini/index.wxml'));
    for (const result of [project, view]) {
      await expect(writeResult(result, host, { force: true })).rejects.toMatchObject({
        code: 'MP7004',
      });
    }
    expect(await fs.readdir(host)).toEqual(['package.json']);
    expect(await fs.readFile(path.join(host, 'package.json'), 'utf8')).toBe('{}');
  });

  it('commits at most one scope when two writers compete for a new directory', async () => {
    const a = await source('a');
    const b = await source('b');
    const results = [await compileDirectory(a), await compileDirectory(path.join(b, 'index.wxml'))];
    const writes = await Promise.allSettled(results.map((r) => writeResult(r, out)));
    expect(writes.filter((w) => w.status === 'fulfilled')).toHaveLength(1);
    const winner = results[writes.findIndex((w) => w.status === 'fulfilled')]!;
    const contents = await snapshot();
    expect([...contents.keys()].sort()).toEqual(winner.files.map((f) => f.path).sort());
    expect((await writeResult(winner, out)).written).toEqual([]);
  });
});
