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
    ['--format', 'xml'],
    ['--rpx-mode', 'fixed'],
  ]) {
    expect(await runCli(['node', 'weapp-convertor', 'compile', dir, '-o', out, ...args])).toBe(2);
  }
  await expect(fs.stat(out)).rejects.toMatchObject({ code: 'ENOENT' });
});
