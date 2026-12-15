import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from './index.js';
import { handleApiCompile } from './serve.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('@weapp-convertor/cli', () => {
  it('compiles a single WXML file via CLI and returns exit code 0', async () => {
    const dir = await makeTempDir('mp-cli-view-');
    const out = await makeTempDir('mp-cli-out-');
    const wxml = path.join(dir, 'card.wxml');
    await fs.writeFile(wxml, '<view class="card"><text>{{title}}</text></view>');
    await fs.writeFile(path.join(dir, 'card.wxss'), '.card { padding: 16rpx; }');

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

  it('handles HTTP /api/compile requests cleanly in memory', async () => {
    const res = await handleApiCompile({
      kind: 'component',
      componentName: 'Counter',
      files: {
        'index.wxml': '<view><text>{{count}}</text><button bindtap="inc">+</button></view>',
        'index.js':
          'Component({ data: { count: 0 }, methods: { inc() { this.setData({ count: this.data.count + 1 }); } } });',
      },
    });
    expect(res.status).toBe('success');
    expect(res.files.some((f) => f.path.endsWith('useCounter.ts'))).toBe(true);
  });

  it('supports --tier1 CLI flag for opt-in native adapters', async () => {
    const dir = await makeTempDir('mp-cli-tier1-');
    const out = await makeTempDir('mp-cli-tier1-out-');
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

    const code = await runCli([
      'node',
      'weapp-convertor',
      'compile',
      dir,
      '--migration',
      'project',
      '--tier1',
      '-o',
      out,
      '--format',
      'json',
    ]);
    expect(code).toBe(0);
    const manifest = JSON.parse(
      await fs.readFile(path.join(out, 'migration/manifest.json'), 'utf8'),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['@react-native-community/slider']).toBe('^4.5.0');
  });
});
