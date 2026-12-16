import { expect, it } from 'vitest';
import { PRESETS } from '../apps/playground/src/presets.js';
import {
  exportZip as createZipArchive,
  importZip,
  compileInBrowser,
} from '../packages/host-browser/src/index.js';

it('compiles every playground preset in each available mode', async () => {
  for (const { kind, componentName, files } of PRESETS) {
    for (const migration of kind === 'component' ? ['view', 'component'] : ['project']) {
      const result = await compileInBrowser({ kind, componentName, files, options: { migration } });
      expect(result.status, componentName + ' ' + migration).toBe('success');
      expect(result.files.length).toBeGreaterThan(0);
      expect(createZipArchive(result.files).length).toBeGreaterThan(22);
    }
  }
});

it('stores original binary bytes and rejects ambiguous archive paths', () => {
  const content = new Uint8Array([0, 255, 17]);
  const path = '图标.png';
  const bytes = createZipArchive([{ path, content }]);
  expect(importZip(bytes)[path]).toEqual(content);
  const start = 30 + new TextEncoder().encode(path).length;
  expect(bytes.slice(start, start + content.length)).toEqual(content);
  for (const name of ['../file', '/file', 'C:\\file', 'a/../file', '图标.PNG']) {
    expect(() =>
      createZipArchive([
        { path, content },
        { path: name, content },
      ]),
    ).toThrow(/ZIP path/);
  }
});
