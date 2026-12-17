import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Workspace } from './index.js';
import {
  initWorkspace,
  planWorkspace,
  unifiedDiff,
  WorkspaceError,
  type CandidateRecord,
  type MappingFile,
} from './index.js';

const EXAMPLE = path.resolve(import.meta.dirname, '../../../examples/miniprogram');
const HOME = 'page:pages/home/index';
const ABOUT = 'page:pages/about/index';
const COUNTER = 'component:components/counter/index';

describe('migration workspace', () => {
  let tmp: string;
  let src: string;
  let host: string;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-ws-'));
    src = path.join(tmp, 'mini');
    host = path.join(tmp, 'host');
    await fs.cp(EXAMPLE, src, { recursive: true });
    await fs.mkdir(host);
    await fs.writeFile(path.join(host, 'package.json'), '{"name":"host"}\n');
  });
  afterEach(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  const edit = async (file: string, update: (text: string) => string) =>
    fs.writeFile(path.join(src, file), update(await fs.readFile(path.join(src, file), 'utf8')));

  /** Simulates an agent integrating every generated file verbatim at the same path. */
  async function integrate(ws: Workspace, candidate: CandidateRecord): Promise<MappingFile> {
    for (const file of candidate.files) {
      const bytes = await ws.getObject(file.sha256);
      await fs.mkdir(path.dirname(path.join(host, file.path)), { recursive: true });
      await fs.writeFile(path.join(host, file.path), bytes!);
    }
    return {
      unitId: candidate.unitId,
      files: candidate.files.map((f) => ({ generated: f.path, targets: [f.path] })),
    };
  }

  async function migrate(
    ws: Workspace,
    input: string,
    checks = { checks: { typecheck: 'PASS' as const } },
  ) {
    const { candidate } = await ws.convert('page', input);
    const mapping = await integrate(ws, candidate!);
    return ws.accept(candidate!.id, mapping, checks);
  }

  async function errorOf(promise: Promise<unknown>): Promise<WorkspaceError> {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WorkspaceError);
    return error as WorkspaceError;
  }

  it('migrates A then B, then syncs A after a shared component changes', async () => {
    const { workspace: ws, created } = await initWorkspace(src, host);
    expect(created).toBe(true);
    expect(await fs.readFile(path.join(host, 'migration/workspace/.gitignore'), 'utf8')).toContain(
      'objects/',
    );
    // init is idempotent for the same source and refuses a different one.
    expect((await initWorkspace(src, host)).created).toBe(false);
    const other = path.join(tmp, 'other');
    await fs.cp(EXAMPLE, other, { recursive: true });
    expect((await errorOf(initWorkspace(other, host))).code).toBe('MP7006');

    const plan = await planWorkspace(ws);
    expect(plan.units.map((u) => u.id)).toEqual(expect.arrayContaining([HOME, ABOUT, COUNTER]));
    expect(plan.batches[0]).toContain(COUNTER);
    expect(plan.batches.findIndex((b) => b.includes(HOME))).toBeGreaterThan(0);

    const first = await ws.convert('page', 'pages/home/index');
    expect(first.candidate?.parent).toBeNull();
    expect((await ws.unit(HOME))?.progress).toBe('generated');
    // Candidates never touch the host.
    expect(await fs.readdir(host)).toEqual(['migration', 'package.json']);
    const fresh = await ws.diff(HOME);
    expect(fresh.files.every((f) => f.action === 'new')).toBe(true);

    const a = await ws.accept(first.candidate!.id, await integrate(ws, first.candidate!), {
      checks: { typecheck: 'PASS' },
    });
    expect(a.unit.progress).toBe('verified');
    await migrate(ws, 'pages/about/index');
    expect((await ws.unit(ABOUT))?.accepted).toMatch(/^h/);

    const { candidate: counter } = await ws.convert('component', 'components/counter');
    await ws.accept(counter!.id, await integrate(ws, counter!), { checks: { typecheck: 'PASS' } });

    await edit('components/counter/index.wxml', (t) =>
      t.replace('</view>', '<text>v2</text></view>'),
    );
    const changes = await ws.changes();
    const byId = new Map(changes.units.map((u) => [u.id, u]));
    expect(byId.get(COUNTER)?.state).toBe('changed');
    expect(byId.get(HOME)?.state).toBe('affected');
    expect(byId.get(HOME)).toMatchObject({
      indirect: [expect.objectContaining({ via: COUNTER, chain: [HOME, COUNTER] })],
    });

    // Sync the component first, then the page that uses it.
    const nextCounter = await ws.convert('component', 'components/counter');
    expect(nextCounter.candidate?.parent).toBe((await ws.unit(COUNTER))?.accepted);
    const counterDiff = await ws.diff(COUNTER);
    const changed = counterDiff.files.filter((f) => f.action !== 'unchanged');
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.every((f) => f.action === 'apply')).toBe(true);
    expect(changed.find((f) => f.patch)?.patch).toContain('v2');
    expect(counterDiff.sourceChanges).toEqual([
      expect.objectContaining({ path: 'components/counter/index.wxml', change: 'modified' }),
    ]);
    await ws.accept(nextCounter.candidate!.id, await integrate(ws, nextCounter.candidate!), {
      checks: { typecheck: 'PASS' },
    });
    const syncA = await ws.convert('page', 'pages/home/index');
    await ws.accept(syncA.candidate!.id, await integrate(ws, syncA.candidate!), {
      checks: { typecheck: 'PASS' },
    });
    const after = new Map((await ws.changes()).units.map((u) => [u.id, u.state]));
    expect(after.get(HOME)).toBe('unchanged');
    expect(after.get(COUNTER)).toBe('unchanged');
    expect(after.get(ABOUT)).toBe('unchanged');
  });

  it('keeps hand edits visible and marks evidence stale', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    await migrate(ws, 'pages/home/index');
    const view = (await ws.unit(HOME))!;
    const history = (await ws.history(view.id, view.accepted))!;
    const target = history.files.find((f) => f.path.endsWith('View.tsx'))!.path;
    await fs.appendFile(path.join(host, target), '\n// hand edit\n');

    const status = (await ws.status()).find((u) => u.id === HOME)!;
    expect(status.targetChanges).toEqual([{ path: target, deleted: false }]);
    expect(status.checks?.stale).toBe(true);

    await edit('pages/home/index.wxml', (t) => t + '\n<text>more</text>');
    await ws.convert('page', 'pages/home/index');
    const diff = await ws.diff(HOME);
    const entry = diff.files.find((f) => f.generated === target)!;
    expect(entry.action).toBe('port');
    expect(entry.targets[0]?.changedSinceAccept).toBe(true);
    expect(entry.patch).toContain('more');
  });

  it('validates mappings, target paths and verified target hashes', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    const { candidate } = await ws.convert('page', 'pages/home/index');
    const mapping = await integrate(ws, candidate!);

    const partial = { ...mapping, files: mapping.files.slice(1) };
    const incomplete = await errorOf(ws.accept(candidate!.id, partial));
    expect(incomplete.code).toBe('MP7008');
    expect(incomplete.options[0]).toMatch(/^unmapped /);

    const omitted = {
      ...mapping,
      files: mapping.files.map((f, i) =>
        i === 0 ? { generated: f.generated, disposition: 'omitted' as const } : f,
      ),
    };
    expect((await errorOf(ws.accept(candidate!.id, omitted))).options).toEqual([
      'omitted without reason ' + mapping.files[0]!.generated,
    ]);

    const escape = {
      ...mapping,
      files: mapping.files.map((f, i) => (i === 0 ? { ...f, targets: ['../outside.ts'] } : f)),
    };
    expect((await errorOf(ws.accept(candidate!.id, escape))).code).toBe('MP7001');
    const intoWorkspace = {
      ...mapping,
      files: mapping.files.map((f, i) =>
        i === 0 ? { ...f, targets: ['migration/workspace/workspace.json'] } : f,
      ),
    };
    expect((await errorOf(ws.accept(candidate!.id, intoWorkspace))).code).toBe('MP7001');

    const first = mapping.files[0]!.generated;
    const stale = await errorOf(
      ws.accept(candidate!.id, mapping, { targetHashes: { [first]: '0'.repeat(64) } }),
    );
    expect(stale.code).toBe('MP7007');

    // Without checks, or with blocking tasks left, the unit is integrated, not verified.
    const accepted = await ws.accept(candidate!.id, mapping);
    expect(accepted.unit.progress).toBe('integrated');
  });

  it('records renames as aliases and only reports deleted sources', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    await migrate(ws, 'pages/detail/index');
    await migrate(ws, 'pages/about/index');
    const detail = 'page:pages/detail/index';

    await fs.rename(path.join(src, 'pages/detail'), path.join(src, 'pages/item'));
    await edit('app.json', (t) => t.replace('pages/detail/index', 'pages/item/index'));
    await fs.rm(path.join(src, 'pages/about'), { recursive: true });
    const before = await fs.readdir(host, { recursive: true });

    const changes = new Map((await ws.changes()).units.map((u) => [u.id, u]));
    expect(changes.get(detail)).toMatchObject({
      state: 'deleted',
      renameHints: [{ to: 'pages/item/index.wxml', source: 'content' }],
    });
    expect(changes.get(ABOUT)?.state).toBe('deleted');
    expect(await fs.readdir(host, { recursive: true })).toEqual(before);

    const moved = await ws.convert('page', 'pages/item/index', {}, { unit: detail });
    expect(moved.candidate?.unitId).toBe(detail);
    await ws.accept(moved.candidate!.id, await integrate(ws, moved.candidate!));
    const unit = (await ws.unit(detail))!;
    expect(unit.entry).toBe('pages/item/index.wxml');
    expect(unit.aliases).toEqual(['pages/detail/index.wxml']);
    expect((await ws.unit('page:pages/item/index'))?.id).toBe(detail);
    // Later conversions of the new path continue the same unit without --unit.
    await edit('pages/item/index.wxml', (t) => t + '<text/>');
    const next = await ws.convert('page', 'pages/item/index');
    expect(next.candidate).toMatchObject({ unitId: detail, parent: unit.accepted });
  });

  it('detects untracked additions without Git and Git changes with --since', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    await migrate(ws, 'pages/about/index');
    // about uses index.less; a new same-name stylesheet is a probe that now exists.
    await fs.writeFile(path.join(src, 'pages/about/index.wxss'), '.x{color:red}');
    const direct = (await ws.changes()).units.find((u) => u.id === ABOUT)!;
    expect(direct).toMatchObject({
      state: 'changed',
      direct: [{ path: 'pages/about/index.wxss', change: 'added' }],
    });
    expect((await errorOf(ws.changes({ since: 'HEAD' }))).code).toBe('MP5004');

    const git = (...args: string[]) => execFileSync('git', ['-C', src, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'add', '.');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'base');
    await fs.writeFile(path.join(src, 'README.md'), 'notes');
    await edit('pages/home/index.wxml', (t) => t + '<text/>');
    const since = await ws.changes({ since: 'HEAD' });
    expect(since.uncovered).toEqual(['README.md', 'pages/home/index.wxml']);
    // The about change was committed, so it is outside the --since window.
    expect(since.units.find((u) => u.id === ABOUT)?.state).toBe('unchanged');
    expect((await errorOf(ws.changes({ since: '--output=/tmp/x' }))).code).toBe('MP5004');
    expect((await errorOf(ws.changes({ since: 'no-such-ref' }))).code).toBe('MP5004');
  });

  it('rejects stale candidates and accepts the same candidate idempotently', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    const one = await ws.convert('page', 'pages/home/index');
    await edit('pages/home/index.wxml', (t) => t + '<text>x</text>');
    const two = await ws.convert('page', 'pages/home/index');
    expect(two.candidate!.id).not.toBe(one.candidate!.id);
    expect((await ws.status())[0]?.pendingCandidates).toEqual([
      { id: one.candidate!.id, stale: expect.stringContaining('source changed') },
      { id: two.candidate!.id, stale: null },
    ]);
    const changed = await errorOf(
      ws.accept(one.candidate!.id, await integrate(ws, one.candidate!)),
    );
    expect(changed.code).toBe('MP7007');
    expect(changed.options).toEqual(['modified pages/home/index.wxml']);

    const mapping = await integrate(ws, two.candidate!);
    const accepted = await ws.accept(two.candidate!.id, mapping);
    const again = await ws.accept(two.candidate!.id, mapping);
    expect(again.history.id).toBe(accepted.history.id);
    await edit('pages/home/index.wxml', (t) => t + '<text>y</text>');
    const three = await ws.convert('page', 'pages/home/index');
    await ws.accept(three.candidate!.id, await integrate(ws, three.candidate!));
    // An older version is not a rollback target.
    expect((await errorOf(ws.accept(two.candidate!.id, mapping))).code).toBe('MP7007');
    // New evidence for the current version amends it.
    const amended = await ws.accept(three.candidate!.id, await integrate(ws, three.candidate!), {
      checks: { typecheck: 'PASS' },
    });
    expect(amended).toMatchObject({ idempotent: false, unit: { progress: 'verified' } });
    expect(amended.history.parent).not.toBeNull();
  });

  it('serializes concurrent writers and recovers from interrupted runs', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    // A lock left by a process that exited is recovered.
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
    const lock = path.join(host, 'migration/workspace/lock');
    await fs.mkdir(lock);
    await fs.writeFile(
      path.join(lock, 'owner.json'),
      JSON.stringify({ pid: Number(dead.stdout), host: os.hostname() }),
    );
    const [home, about] = await Promise.all([
      ws.convert('page', 'pages/home/index'),
      ws.convert('page', 'pages/about/index'),
    ]);
    expect((await ws.units()).map((u) => u.id)).toEqual([ABOUT, HOME]);
    await expect(fs.stat(lock)).rejects.toThrow();

    const mapping = await integrate(ws, home.candidate!);
    const results = await Promise.all([
      ws.accept(home.candidate!.id, mapping),
      ws.accept(home.candidate!.id, mapping),
    ]);
    expect(results.map((r) => r.idempotent).sort()).toEqual([false, true]);
    expect(results[0]!.history.id).toBe(results[1]!.history.id);

    // A crash after the history record but before the pointer leaves the unit at its old version.
    const aboutMapping = await integrate(ws, about.candidate!);
    const unitFile = (await fs.readdir(path.join(host, 'migration/workspace/units'))).map((f) =>
      path.join(host, 'migration/workspace/units', f),
    );
    const saved = await Promise.all(unitFile.map((f) => fs.readFile(f)));
    await ws.accept(about.candidate!.id, aboutMapping);
    await Promise.all(unitFile.map((f, i) => fs.writeFile(f, saved[i]!)));
    expect((await ws.unit(ABOUT))?.accepted).toBeNull();
    const retried = await ws.accept(about.candidate!.id, aboutMapping);
    expect(retried.unit.accepted).toMatch(/^h/);

    // Lost objects are rebuilt from the recorded sources and verified by hash.
    await fs.rm(path.join(host, 'migration/workspace/objects'), { recursive: true });
    const status = (await ws.status()).find((u) => u.id === HOME)!;
    expect(status.accepted?.baselineAvailable).toBe(true);
    await edit('pages/home/index.wxml', (t) => t + '<text>z</text>');
    await fs.rm(path.join(host, 'migration/workspace/objects'), { recursive: true });
    const lost = (await ws.status()).find((u) => u.id === HOME)!;
    expect(lost.accepted?.baselineAvailable).toBe(false);
  });

  it('reports review edge cases without misleading output', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    await migrate(ws, 'pages/home/index');

    // With no pending candidate, diff lists the baseline instead of deleting it.
    const idle = await ws.diff(HOME);
    expect(idle.candidate).toBeNull();
    expect(idle.files.every((f) => f.action === 'baseline' && f.patch === null)).toBe(true);

    // Lost snapshots of changed sources are reported as unavailable, not as whole-file edits.
    await edit('pages/home/index.wxml', (t) => t + '<text>n</text>');
    await ws.convert('page', 'pages/home/index');
    await fs.rm(path.join(host, 'migration/workspace/objects'), { recursive: true });
    const lost = await ws.diff(HOME);
    expect(lost.baseline?.available).toBe(false);
    expect(lost.sourceChanges).toEqual([
      expect.objectContaining({ path: 'pages/home/index.wxml', unavailable: true, patch: null }),
    ]);
    expect(lost.files.filter((f) => f.patch !== null)).toEqual([]);

    // A corrupted object is rewritten.
    const hash = await ws.putObject('hello');
    const object = path.join(host, 'migration/workspace/objects', hash.slice(0, 2), hash);
    await fs.writeFile(object, 'tampered');
    expect(await ws.getObject(hash)).toBeUndefined();
    await ws.putObject('hello');
    expect(new TextDecoder().decode(await ws.getObject(hash))).toBe('hello');

    // One invalid target does not break status for the whole workspace.
    const history = (await ws.history(HOME, (await ws.unit(HOME))!.accepted))!;
    const target = Object.keys(history.targets)[0]!;
    const outside = path.join(tmp, 'outside.ts');
    await fs.writeFile(outside, 'x');
    await fs.rm(path.join(host, target));
    await fs.symlink(outside, path.join(host, target));
    const status = (await ws.status()).find((u) => u.id === HOME)!;
    expect(status.targetChanges).toEqual([
      expect.objectContaining({ path: target, error: expect.stringContaining('escapes') }),
    ]);

    // Another delivery form cannot replace the file baseline.
    const ir = await ws.convert('page', 'pages/home/index', {}, { emit: 'ir' });
    const irMapping = {
      unitId: HOME,
      files: ir.candidate!.files.map((f) => ({
        generated: f.path,
        disposition: 'omitted' as const,
        reason: 'IR only',
      })),
    };
    expect((await errorOf(ws.accept(ir.candidate!.id, irMapping))).code).toBe('MP7006');
  });

  it('ignores strictness when detecting option changes and recovers ownerless locks', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    const { candidate } = await ws.convert('page', 'pages/home/index', { mode: 'strict' });
    await ws.accept(candidate!.id, await integrate(ws, candidate!));
    const [home] = (await ws.changes()).units;
    expect(home).toMatchObject({ state: 'unchanged', compiler: { optionsChanged: false } });
    const [state] = (await ws.changes({ overrides: { stateMode: 'store' } })).units;
    expect(state).toMatchObject({ state: 'changed', compiler: { optionsChanged: true } });

    // A crash between creating the lock and recording its owner leaves an ownerless lock.
    const lock = path.join(host, 'migration/workspace/lock');
    await fs.mkdir(lock);
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(lock, old, old);
    await ws.convert('page', 'pages/about/index');
    await expect(fs.stat(lock)).rejects.toThrow();
  });

  it('keeps rename hints and Git paths in the right path space', async () => {
    // A project whose pages live under miniprogramRoot.
    const project = path.join(tmp, 'project');
    await fs.mkdir(project);
    await fs.cp(EXAMPLE, path.join(project, 'mini'), { recursive: true });
    await fs.writeFile(
      path.join(project, 'project.config.json'),
      JSON.stringify({ miniprogramRoot: 'mini/' }),
    );
    const { workspace: ws } = await initWorkspace(project, host);
    const { candidate } = await ws.convert('page', 'pages/detail/index');
    await ws.accept(candidate!.id, await integrate(ws, candidate!));
    const detail = 'page:pages/detail/index';

    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-C', project, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args],
        {
          stdio: 'pipe',
        },
      );
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'base');
    git('mv', 'mini/pages/detail', 'mini/pages/详情');
    await fs.writeFile(path.join(project, 'mini/说明.md'), 'notes');

    for (const since of [undefined, 'HEAD']) {
      const report = await ws.changes(since ? { since } : {});
      const unit = report.units.find((u) => u.id === detail)!;
      expect(unit).toMatchObject({ state: 'deleted' });
      const hint = (unit as { renameHints: { to: string }[] }).renameHints[0]!;
      expect(hint.to).toBe('pages/详情/index.wxml');
      if (since) expect(report.uncovered).toContain('mini/说明.md');
    }
    // The hint can be passed straight back to convert.
    const moved = await ws.convert('page', 'pages/详情/index', {}, { unit: detail });
    expect(moved.candidate?.entry).toBe('pages/详情/index.wxml');
  });

  it('keeps compat and native units apart and never restores removed Runtime', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    await migrate(ws, 'pages/home/index');
    await migrate(ws, 'pages/about/index');
    const before = (await ws.status()).find((u) => u.id === HOME)!;
    expect(before).toMatchObject({ strategy: 'compat', runtime: ['adapters/navigation', 'wxml'] });

    // The agent refactors home in the host: no Runtime imports remain.
    const history = (await ws.history(HOME, (await ws.unit(HOME))!.accepted))!;
    for (const target of Object.keys(history.targets).filter(
      (t) => /\.tsx?$/.test(t) && !t.includes('/runtime/'),
    )) {
      const file = path.join(host, target);
      const text = await fs.readFile(file, 'utf8');
      await fs.writeFile(file, text.replace(/^import .*runtime\/.*$/gm, '// native import'));
    }
    expect((await ws.status()).find((u) => u.id === HOME)?.runtime).toEqual([]);

    // A compat re-sync would import both modules again, and diff says so.
    await edit('pages/home/index.wxml', (t) => t.replace('</view>', '<text>new</text></view>'));
    await ws.convert('page', 'pages/home/index');
    const compat = await ws.diff(HOME);
    expect(compat.runtime).toMatchObject({
      strategy: { baseline: 'compat', candidate: 'compat' },
      removedInHost: ['adapters/navigation', 'wxml'],
      reintroduced: ['adapters/navigation', 'wxml'],
    });

    // The native candidate does not, and accepting it makes native the unit's strategy.
    const native = await ws.convert('page', 'pages/home/index', { strategy: 'native' });
    const diff = await ws.diff(HOME, native.candidate!.id);
    expect(diff.runtime).toMatchObject({ candidate: [], reintroduced: [] });
    expect(
      diff.files.some((f) => f.generated.includes('/runtime/') && f.action === 'removed'),
    ).toBe(true);
    await ws.accept(native.candidate!.id, await integrate(ws, native.candidate!));
    expect((await ws.unit(HOME))?.strategy).toBe('native');

    // Later syncs stay native without repeating the flag; about stays compat.
    await edit('pages/home/index.wxml', (t) => t.replace('new', 'newer'));
    const changes = new Map((await ws.changes()).units.map((u) => [u.id, u]));
    expect(changes.get(HOME)).toMatchObject({
      state: 'changed',
      compiler: { optionsChanged: false },
    });
    expect(changes.get(ABOUT)).toMatchObject({ state: 'unchanged' });
    const next = await ws.convert('page', 'pages/home/index');
    expect(next.candidate?.request.strategy).toBe('native');
    expect((await ws.diff(HOME)).runtime.candidate).toEqual([]);
    const about = (await ws.status()).find((u) => u.id === ABOUT)!;
    expect(about).toMatchObject({ strategy: 'compat', runtime: ['adapters/ui', 'wxml'] });
  });

  it('does not report Runtime as removed for omitted files, moved targets or foreign imports', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    const { candidate } = await ws.convert('page', 'pages/home/index');
    const mapping = await integrate(ws, candidate!);
    // The host keeps its own view, so the generated view (the only wxml importer) is omitted.
    for (const entry of mapping.files)
      if (entry.generated.endsWith('View.tsx')) {
        delete entry.targets;
        Object.assign(entry, { disposition: 'omitted', reason: 'host view' });
      }
    await ws.accept(candidate!.id, mapping);
    const hook = mapping.files.find((f) => /\/use[^/]+\.ts$/.test(f.generated))!.targets![0]!;
    // A foreign package whose path happens to contain runtime/ is not a Runtime module.
    await fs.appendFile(
      path.join(host, hook),
      "\nimport helper from '@babel/runtime/helpers/interop';\nvoid helper;\n",
    );
    expect((await ws.status()).find((u) => u.id === HOME)?.runtime).toEqual([
      'adapters/navigation',
    ]);

    await edit('pages/home/index.wxml', (t) => t.replace('</view>', '<text>new</text></view>'));
    await ws.convert('page', 'pages/home/index');
    expect((await ws.diff(HOME)).runtime).toMatchObject({ removedInHost: [], reintroduced: [] });

    // The hook moved in the host: its imports are unknown, not removed.
    await fs.rename(path.join(host, hook), path.join(host, hook.replace(/\.ts$/, '.moved.ts')));
    expect((await ws.diff(HOME)).runtime).toMatchObject({ removedInHost: [], reintroduced: [] });
  });

  it('creates an Expo host shell only in an empty directory', async () => {
    const shell = path.join(tmp, 'shell');
    const { files } = await initWorkspace(src, shell, { host: 'expo' });
    expect(files).toEqual(expect.arrayContaining(['package.json', 'App.tsx', 'index.ts']));
    expect(JSON.parse(await fs.readFile(path.join(shell, 'package.json'), 'utf8')).name).toBe(
      'shell',
    );
    expect((await errorOf(initWorkspace(src, host, { host: 'expo' }))).code).toBe('MP5004');
    expect((await errorOf(initWorkspace(src, path.join(src, 'out')))).code).toBe('MP5004');
    expect((await errorOf(initWorkspace(src, path.join(src, 'pages')))).code).toBe('MP7001');

    const looseSrc = path.join(tmp, 'loose-src');
    const looseShell = path.join(tmp, 'loose-shell');
    await fs.mkdir(looseSrc, { recursive: true });
    await fs.writeFile(
      path.join(looseSrc, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: false, strictNullChecks: false, noImplicitAny: false },
      }),
    );
    await fs.writeFile(path.join(looseSrc, 'app.json'), '{"pages":["pages/a/index"]}');
    await initWorkspace(looseSrc, looseShell, { host: 'expo' });
    const hostTs = JSON.parse(await fs.readFile(path.join(looseShell, 'tsconfig.json'), 'utf8'));
    expect(hostTs.compilerOptions.strict).toBe(true);
    expect(hostTs.compilerOptions.strictNullChecks).toBe(false);
    expect(hostTs.compilerOptions.noImplicitAny).toBe(false);
    expect(await fs.readFile(path.join(looseShell, 'App.tsx'), 'utf8')).toContain(
      '<Stack.Navigator id={undefined}>',
    );
  });

  it('rejects invalid object hashes, escaping source paths, and duplicate mapping entries', async () => {
    const { workspace: ws } = await initWorkspace(src, host);
    expect(await ws.getObject('../../etc/passwd')).toBeUndefined();
    const { candidate } = await ws.convert('page', 'pages/home/index');
    const mapping = await integrate(ws, candidate!);
    const dupMapping: MappingFile = {
      unitId: mapping.unitId,
      files: [...mapping.files, mapping.files[0]!],
    };
    const err = await errorOf(ws.accept(candidate!.id, dupMapping));
    expect(err.code).toBe('MP7008');
  });
});

describe('unifiedDiff', () => {
  it('produces minimal hunks with context', () => {
    const a = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';
    const b = a.replace('line 3\n', 'line three\n').replace('line 17\n', '');
    expect(unifiedDiff(a, b, { from: 'a', to: 'b', context: 1 })).toBe(
      [
        '--- a',
        '+++ b',
        '@@ -3,3 +3,3 @@',
        ' line 2',
        '-line 3',
        '+line three',
        ' line 4',
        '@@ -17,3 +17,2 @@',
        ' line 16',
        '-line 17',
        ' line 18',
        '',
      ].join('\n'),
    );
    expect(unifiedDiff(a, a, { from: 'a', to: 'b' })).toBe('');
    expect(unifiedDiff('x', 'x\n', { from: 'a', to: 'b' })).toBe(
      ['--- a', '+++ b', '@@ -1,1 +1,1 @@', '-x', '\\ No newline at end of file', '+x', ''].join(
        '\n',
      ),
    );
  });
});
