import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileDirectory } from '../packages/node/src/index.js';

describe('Golden and Security Fixtures', () => {
  it('compiles examples/miniprogram deterministically with zero errors', async () => {
    const mpDir = path.resolve(process.cwd(), 'examples/miniprogram');
    const r1 = await compileDirectory(mpDir, {
      migration: 'project',
      mode: 'strict',
      profile: 'expo',
    });
    const r2 = await compileDirectory(mpDir, {
      migration: 'project',
      mode: 'strict',
      profile: 'expo',
    });

    expect(r1.status).toBe('success');
    expect(r1.diagnostics).toHaveLength(0);
    expect(r1.manifest.inputHash).toBe(r2.manifest.inputHash);
    expect(r1.manifest.configHash).toBe(r2.manifest.configHash);
    expect(r1.files.map((f) => [f.path, f.content])).toEqual(
      r2.files.map((f) => [f.path, f.content]),
    );

    expect(r1.manifest.routes.map((r) => r.pagePath)).toEqual([
      'pages/home/index',
      'pages/about/index',
      'pages/detail/index',
    ]);
    expect(r1.manifest.stateModes['ComponentsCounterIndex']).toBe('hooks');
    expect(r1.manifest.stateModes['PagesDetailIndex']).toBe('store');
  });
});
