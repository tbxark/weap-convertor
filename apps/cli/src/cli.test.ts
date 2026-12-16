import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('@weapp-convertor/cli', () => {
  it('compiles a single WXML file via CLI and returns exit code 0', async () => {
    const dir = await makeTempDir('mp-cli-view-');
    const out = await makeTempDir('mp-cli-out-');
    const wxml = path.join(dir, 'card.wxml');
    await fs.writeFile(wxml, '<view class="card"><text>{{title}}</text></view>');
    await fs.writeFile(path.join(dir, 'card.wxss'), '.card { padding: 16rpx; }');

    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const code = await runCli([
      'node',
      'weapp-convertor',
      'compile',
      wxml,
      '-o',
      out,
      '--format',
      'json',
    ]);
    expect(code).toBe(0);
    const viewFile = await fs.readFile(
      path.join(out, 'src/generated/components/Card/CardView.tsx'),
      'utf8',
    );
    expect(viewFile).toContain('<View style={styles.card}>');
  });

  it('automatically enables requested native adapters', async () => {
    const dir = await makeTempDir('mp-cli-native-');
    const out = await makeTempDir('mp-cli-native-out-');
    await fs.writeFile(path.join(dir, 'app.json'), JSON.stringify({ pages: ['pages/home/index'] }));
    await fs.mkdir(path.join(dir, 'pages/home'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'pages/home/index.wxml'),
      '<view><slider value="{{val}}" bindchange="onSlide" /></view>',
    );
    await fs.writeFile(
      path.join(dir, 'pages/home/index.js'),
      'Page({ data: { val: 10 }, onSlide(e) { this.setData({ val: e.detail.value }); } });',
    );

    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const code = await runCli([
      'node',
      'weapp-convertor',
      'compile',
      dir,
      '--migration',
      'project',
      '-o',
      out,
      '--format',
      'json',
    ]);
    expect(code).toBe(0);
    const manifest = JSON.parse(
      await fs.readFile(path.join(out, 'migration/manifest.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['@react-native-community/slider']).toBe('5.2.1');
  });
});

it('fails before writing when a CLI option is invalid', async () => {
  const dir = await makeTempDir('mp-cli-args-');
  const out = path.join(dir, 'out');
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  for (const args of [
    ['--migration', 'typo'],
    ['--profile', 'expo'],
    ['--format', 'xml'],
    ['--rpx-mode', 'fixed'],
  ]) {
    expect(await runCli(['node', 'weapp-convertor', 'compile', dir, '-o', out, ...args])).toBe(2);
  }
  await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('returns a blocking JSON diagnostic and stops watch on incompatible output', async () => {
  const dir = await makeTempDir('mp-cli-scope-');
  const out = await makeTempDir('mp-cli-out-');
  const first = path.join(dir, 'first.wxml');
  const second = path.join(dir, 'second.wxml');
  await fs.writeFile(first, '<text>first</text>');
  await fs.writeFile(second, '<text>second</text>');
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const run = (command: string, input: string, ...args: string[]) =>
    runCli(['node', 'weapp-convertor', command, input, '-o', out, '--no-cache', ...args]);
  expect(await run('compile', first)).toBe(0);
  const original = await fs.readFile(path.join(out, 'migration/manifest.json'));
  stdout.mockClear();
  expect(await run('compile', second, '--format', 'json', '--dry-run', '--force')).toBe(2);
  expect(stdout).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toMatchObject({
    status: 'failed',
    diagnostics: [{ code: 'MP7004', severity: 'error', blocking: true }],
    writeSummary: null,
  });
  expect(await run('watch', second, '--force')).toBe(2);
  expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/MP7004.*new output directory/));
  expect(await fs.readFile(path.join(out, 'migration/manifest.json'))).toEqual(original);
  expect(await run('compile', first)).toBe(0);
});

describe('convert', () => {
  async function miniProgram() {
    const dir = await makeTempDir('mp-cli-convert-');
    const write = async (name: string, content: string) => {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), content);
    };
    await write('project.config.json', JSON.stringify({ miniprogramRoot: 'mini/' }));
    await write('mini/app.json', JSON.stringify({ pages: ['pages/home/index'] }));
    await write(
      'mini/pages/home/index.wxml',
      '<view class="page"><text>{{title}}</text><card label="x" /></view>',
    );
    await write('mini/pages/home/index.js', 'Page({ data: { title: "Hi" } })');
    await write(
      'mini/pages/home/index.json',
      JSON.stringify({ usingComponents: { card: '../../components/card/index' } }),
    );
    await write('mini/pages/home/index.wxss', '.page { padding: 8rpx; }');
    await write('mini/components/card/index.wxml', '<text>{{label}}</text>');
    await write('mini/components/card/index.js', 'Component({ properties: { label: String } })');
    await write('mini/components/card/index.json', '{"component":true}');
    return dir;
  }
  const json = (spy: { mock: { calls: unknown[][] } }) => {
    expect(spy.mock.calls).toHaveLength(1);
    return JSON.parse(String(spy.mock.calls[0]![0]));
  };

  it('prints one JSON envelope and writes an isolated candidate', async () => {
    const root = await miniProgram();
    const out = path.join(await makeTempDir('mp-cli-convert-out-'), 'home');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const run = (...args: string[]) => runCli(['node', 'weapp-convertor', 'convert', ...args]);

    expect(await run('page', 'pages/home', '--root', root, '--format', 'json')).toBe(0);
    const preview = json(stdout);
    expect(preview).toMatchObject({
      schemaVersion: 1,
      command: 'convert',
      status: 'success',
      unit: { id: 'page:pages/home/index', kind: 'page', entry: 'pages/home/index.wxml' },
      writeSummary: null,
    });
    expect(preview.artifacts[0]).toHaveProperty('content');
    expect(preview.dependencies).toContainEqual(
      expect.objectContaining({ unit: 'component:components/card/index', provided: false }),
    );

    stdout.mockClear();
    expect(
      await run('page', 'pages/home/index', '--root', root, '-o', out, '--format', 'json'),
    ).toBe(0);
    const written = json(stdout);
    expect(
      written.artifacts.every((a: { content?: string; sha256: string }) => !a.content && a.sha256),
    ).toBe(true);
    expect(written.writeSummary.written).toContain(
      'src/generated/screens/PagesHomeIndex/index.tsx',
    );
    await expect(
      fs.stat(path.join(out, 'src/generated/components/ComponentsCardIndex')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const manifest = await fs.readFile(path.join(out, 'migration/manifest.json'), 'utf8');
    expect(JSON.parse(manifest).unit).toMatchObject({ id: 'page:pages/home/index', emit: 'file' });

    // Another unit, delivery form or a whole compilation must not reuse the candidate.
    for (const args of [
      ['component', 'components/card', '--root', root, '-o', out, '--dry-run'],
      ['page', 'pages/home/index', '--root', root, '-o', out, '--deps', 'include'],
    ]) {
      stdout.mockClear();
      expect(await run(...args, '--format', 'json')).toBe(2);
      expect(json(stdout)).toMatchObject({
        status: 'failed',
        diagnostics: [{ code: 'MP7004', blocking: true }],
        writeSummary: null,
      });
    }
    expect(
      await runCli([
        'node',
        'weapp-convertor',
        'compile',
        root,
        '--migration',
        'project',
        '-o',
        out,
      ]),
    ).toBe(2);
    expect(await fs.readFile(path.join(out, 'migration/manifest.json'), 'utf8')).toBe(manifest);
    stdout.mockClear();
    expect(await run('page', 'pages/home/index', '--root', root, '-o', out, '--dry-run')).toBe(0);
  });

  it('prints a fragment as code and reports input errors with exit code 2', async () => {
    const root = await miniProgram();
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const wxml = path.join(root, 'mini/pages/home/index.wxml');
    expect(
      await runCli(['node', 'weapp-convertor', 'convert', 'wxml', wxml, '--emit', 'fragment']),
    ).toBe(0);
    expect(String(stdout.mock.calls[0]![0])).toMatch(/^<View style=\{styles\.page\}>/);

    for (const args of [
      ['page', 'pages/home/index', '--root', root, '--emit', 'fragment'],
      ['page', '../../etc', '--root', root],
      ['wxml', 'pages/home/index.wxml', '--root', root, '--role', 'page'],
      ['nope', 'x'],
    ]) {
      stdout.mockClear();
      expect(
        await runCli(['node', 'weapp-convertor', 'convert', ...args, '--format', 'json']),
      ).toBe(2);
      const result = json(stdout);
      expect(result).toMatchObject({ schemaVersion: 1, status: 'failed', artifacts: [] });
      expect(result.diagnostics[0].blocking).toBe(true);
    }
  });

  it('returns an envelope for option errors and writes remote assets anywhere', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    for (const args of [
      ['page', 'x', '--emit', 'bogus', '--format', 'json'],
      ['page', 'x', '-c', '/nonexistent/config.json', '--format', 'json'],
    ]) {
      stdout.mockClear();
      expect(await runCli(['node', 'weapp-convertor', 'convert', ...args])).toBe(2);
      expect(json(stdout)).toMatchObject({ schemaVersion: 1, status: 'failed' });
    }
    const cwd = await makeTempDir('mp-cli-remote-');
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      stdout.mockClear();
      expect(
        await runCli([
          'node',
          'weapp-convertor',
          'convert',
          'asset',
          'https://cdn.example/a.png',
          '-o',
          'out',
          '--format',
          'json',
        ]),
      ).toBe(0);
      expect(json(stdout).dependencies[0]).toMatchObject({ kind: 'asset', provided: false });
    } finally {
      process.chdir(previous);
    }
  });
});

describe('workspace commands', () => {
  it('converts, diffs, accepts and tracks a unit through JSON envelopes', async () => {
    const root = await makeTempDir('mp-cli-ws-src-');
    const write = async (name: string, content: string) => {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), content);
    };
    await write('project.config.json', JSON.stringify({ miniprogramRoot: 'mini/' }));
    await write('mini/app.json', JSON.stringify({ pages: ['pages/home/index'] }));
    await write('mini/pages/home/index.wxml', '<view><text>{{title}}</text></view>');
    await write('mini/pages/home/index.js', 'Page({ data: { title: "Hi" } })');
    const host = await makeTempDir('mp-cli-ws-host-');
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const run = async (...args: string[]) => {
      stdout.mockClear();
      const code = await runCli(['node', 'weapp-convertor', ...args, '--format', 'json']);
      return { code, out: JSON.parse(String(stdout.mock.calls.at(-1)![0])) };
    };
    const ws = ['--workspace', host];

    expect((await run('init', root, '-o', host)).out).toMatchObject({
      command: 'init',
      created: true,
    });
    const plan = await run('plan', ...ws);
    expect(plan.out.batches).toEqual([['page:pages/home/index']]);

    const converted = await run('convert', 'page', 'pages/home/index', ...ws);
    expect(converted.code).toBe(0);
    const candidate = converted.out.candidate;
    expect(candidate).toMatchObject({
      unitId: 'page:pages/home/index',
      parent: null,
      progress: 'generated',
    });
    expect((await fs.readdir(host)).sort()).toEqual(['migration']);
    const bad = await run('convert', 'page', 'pages/home/index', ...ws, '-o', path.join(host, 'x'));
    expect(bad.code).toBe(2);

    const diff = await run('diff', 'page:pages/home/index', ...ws);
    expect(diff.out.candidate.id).toBe(candidate.id);
    // Integrate the files verbatim, then record where they went.
    for (const file of diff.out.files as { generated: string; patch: string }[]) {
      const content = file.patch
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1))
        .join('\n');
      await fs.mkdir(path.dirname(path.join(host, file.generated)), { recursive: true });
      await fs.writeFile(path.join(host, file.generated), content + '\n');
    }
    const mapping = path.join(root, 'mapping.json');
    const files = (candidate.files as { path: string }[]).map((f) => ({
      generated: f.path,
      targets: [f.path],
    }));
    await fs.writeFile(mapping, JSON.stringify({ unitId: 'page:pages/home/index', files }));
    const checks = path.join(root, 'checks.json');
    await fs.writeFile(checks, JSON.stringify({ checks: { typecheck: 'PASS' } }));
    const accepted = await run(
      'accept',
      candidate.id,
      ...ws,
      '--mapping',
      mapping,
      '--checks',
      checks,
    );
    expect(accepted.out).toMatchObject({ status: 'success', unit: { progress: 'verified' } });

    await write('mini/pages/home/index.wxml', '<view><text>{{title}}!</text></view>');
    const changes = await run('changes', ...ws);
    expect(changes.out.units).toEqual([
      expect.objectContaining({ id: 'page:pages/home/index', state: 'changed' }),
    ]);
    // Repeating the accepted version without --checks keeps its evidence.
    const again = await run('accept', candidate.id, ...ws, '--mapping', mapping);
    expect(again.out).toMatchObject({ idempotent: true, unit: { progress: 'verified' } });
    const next = (await run('convert', 'page', 'pages/home/index', ...ws)).out.candidate;
    await write('mini/pages/home/index.wxml', '<view><text>{{title}}?</text></view>');
    const nextMapping = path.join(root, 'next.json');
    await fs.writeFile(
      nextMapping,
      JSON.stringify({
        unitId: 'page:pages/home/index',
        files: (next.files as { path: string }[]).map((f) => ({
          generated: f.path,
          targets: [f.path],
        })),
      }),
    );
    const stale = await run('accept', next.id, ...ws, '--mapping', nextMapping);
    expect(stale).toMatchObject({
      code: 2,
      out: { status: 'failed', diagnostics: [{ code: 'MP7007' }] },
    });

    // Baselines survive lost local snapshots when the recorded sources still exist.
    await write('mini/pages/home/index.wxml', '<view><text>{{title}}</text></view>');
    await fs.rm(path.join(host, 'migration/workspace/objects'), { recursive: true });
    const status = await run('status', ...ws);
    expect(status.out.units[0]).toMatchObject({
      progress: 'verified',
      sourceChanged: false,
      accepted: { baselineAvailable: true },
    });
    const missing = await run('status', '--workspace', root);
    expect(missing).toMatchObject({ code: 2, out: { diagnostics: [{ code: 'MP7006' }] } });
    const usage = await run('accept', candidate.id, ...ws);
    expect(usage).toMatchObject({ code: 2, out: { command: 'accept', status: 'failed' } });
  });
});
