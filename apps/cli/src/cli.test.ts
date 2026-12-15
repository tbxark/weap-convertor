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
});
