import { describe, expect, it } from 'vitest';
import { MemoryVirtualFileSystem, type CompileResult } from '@weapp-convertor/core';
import { compile, compileProject } from './index.js';

const card = { componentName: 'Card', filename: 'card.wxml', wxml: '<view class="card"/>' };
const output = (result: CompileResult, suffix: string) => {
  const file = result.files.find((f) => f.path.endsWith(suffix));
  expect(file, suffix).toBeDefined();
  return String(file!.content);
};
const project = (files: Record<string, string>) =>
  compileProject({
    root: 'Shop App',
    fs: new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.wxml': '<view/>',
      'home.js': 'Page({})',
      ...files,
    }),
  });

describe('compiler regression coverage', () => {
  it('keeps viewport math and dynamic compound selectors local to the affected element', async () => {
    const result = await compile({
      ...card,
      wxml: `<view class="base {{active?'hot':''}}"/><text>plain</text>`,
      styles: [
        {
          path: 'card.wxss',
          content:
            '.base{display:flex;width:calc(80vw - 10rpx);height:30vh}.base.hot{opacity:0.3}@media (min-width:600px){.base{padding:5px}}',
        },
      ],
    });
    expect(result.status).toBe('success');
    const style = output(result, 'styles.ts');
    expect(style).toContain("flexDirection: 'row'");
    expect(style).toContain('height');
    const view = output(result, 'CardView.tsx');
    expect(view).toContain('layoutWidth >= 600');
    expect(view).toContain(".includes('hot')");
    expect(result.report.dependencies).not.toHaveProperty('react-native-reanimated');
  });
  it('replaces a missing image with an empty source and blocks strict migration', async () => {
    const input = { ...card, wxml: '<image src="./gone.png"/>' };
    const res = await compile(input);
    expect(res.status).toBe('partial');
    expect(output(res, 'CardView.tsx')).not.toContain('gone.png');
    expect(res.report.tasks.some((task) => task.blocking)).toBe(true);
    expect((await compile(input, { mode: 'strict' })).status).toBe('failed');
  });
  it('uses a manual adapter when a native capability is disabled', async () => {
    const result = await compile(
      {
        ...card,
        script: { path: 'card.js', content: 'Component({methods:{upload(){wx.uploadFile({})}}})' },
      },
      { migration: 'component', capabilities: { filesystem: false } },
    );
    expect(result.status).toBe('partial');
    expect(output(result, 'manualUploadFile.ts')).toContain('implementation required');
    expect(result.report.dependencies).not.toHaveProperty('expo-file-system');
  });
  it('keeps complex worklets out of automatic gesture lowering', async () => {
    const result = await compile(
      {
        ...card,
        wxml: '<view worklet:touchmove="move"/>',
        script: { path: 'card.js', content: 'Component({methods:{move(){this.setData({a:2})}}})' },
      },
      { migration: 'component' },
    );
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ feature: 'attr.worklet', blocking: true }),
    );
    expect(result.report.dependencies).not.toHaveProperty('react-native-gesture-handler');
  });
  it('rewrites dependencies in shared modules and attaches manual adapter locations to the report', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.js': "import {launch} from './bridge'; Page({onLoad(){launch()}})",
      'home.wxml': '<view/>',
      'bridge.ts': "import {track} from 'mini-sdk'; export function launch(){track();wx.login({})}",
    });
    const res = await compileProject(
      { root: 'app', fs },
      {
        plugins: [
          {
            name: 'map-sdk',
            apiVersion: 2,
            setup(api) {
              api.registerDependency({
                source: 'mini-sdk',
                target: 'native-sdk',
                version: '2.0.0',
              });
            },
          },
        ],
      },
    );
    expect(res.status).toBe('partial');
    expect(output(res, 'bridge.ts')).toContain("from 'native-sdk'");
    expect(output(res, 'manualLogin.ts')).toContain('implementation required');
    expect(res.report.dependencies['native-sdk']).toBe('2.0.0');
    expect(
      res.report.tasks.some((task) => task.targets.includes('src/custom/adapters/manualLogin.ts')),
    ).toBe(true);
  });
  it('reports syntax errors and recursive templates without throwing', async () => {
    const badScript = await compile(
      { ...card, script: { path: 'card.js', content: 'Component({' } },
      { migration: 'component' },
    );
    expect(badScript.status).toBe('partial');
    expect(badScript.diagnostics).toContainEqual(
      expect.objectContaining({ feature: 'script.parse' }),
    );
    const recursive = await compile({
      ...card,
      wxml: '<template name="row"><template is="row"/></template><template is="row"/>',
    });
    expect(recursive.diagnostics.map((d) => d.code)).toContain('MP5005');
  });

  it('tracks included files and binary dependencies without scanning unrelated project files', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.js': 'Page({})',
      'home.wxml': '<include src="parts/tile.wxml"/><include src="parts/tile.wxml"/>',
      'parts/tile.wxml': '<cover-image src="./icon.png"/>',
      'parts/icon.png': new Uint8Array([0, 255, 200]),
    });
    fs.list = async () => {
      throw new Error('unexpected project scan');
    };
    const run = () => compileProject({ root: 'demo', fs });
    const first = await run();
    expect(first.diagnostics).toEqual([]);
    expect(output(first, 'HomeView.tsx').match(/require\(/g)).toHaveLength(2);
    expect(first.files.find((f) => f.kind === 'asset')?.content).toEqual(
      new Uint8Array([0, 255, 200]),
    );
    fs.setFile('ignored.txt', 'not used');
    expect((await run()).manifest.inputHash).toBe(first.manifest.inputHash);
    fs.setFile('parts/icon.png', 'changed');
    expect((await run()).manifest.inputHash).not.toBe(first.manifest.inputHash);
  });

  it('runs registered preprocessors and CSS transforms, with explicit style selection', async () => {
    const fs = new MemoryVirtualFileSystem({ 'card.wxss': '', 'card.tokens': '20' });
    const result = await compile(card, {
      fs,
      styles: { entries: { card: 'card.tokens' } },
      plugins: [
        {
          name: 'tokens',
          apiVersion: 2,
          setup(api) {
            api.registerPreprocessor({
              extension: 'tokens',
              async compile(source) {
                return { css: '.card { inset-left: ' + source + '; }', dependencies: [] };
              },
            });
            api.registerStyleProperty({
              property: 'inset-left',
              rnProperty: 'marginLeft',
              transform: (value) => ({ kind: 'number', unit: 'px', value: Number(value) }),
            });
          },
        },
      ],
    });
    expect(result.diagnostics).toEqual([]);
    expect(output(result, '/styles.ts')).toContain('marginLeft: 20');
  });

  it('uses local source order after global rules and resolves app aliases in CSS and behaviors', async () => {
    const result = await project({
      'app.json': JSON.stringify({ pages: ['pages/home'], resolveAlias: { '~/*': '/*' } }),
      'app.wxss': '.other { margin: 0; } .card { width: 12px; }',
      'pages/home.wxml': '<view class="card"/>',
      'pages/home.wxss': '@import "~/shared.wxss";',
      'shared.wxss': '.card { width: 24px; }',
      'pages/home.js': "const b = require('~/shared'); Component({behaviors:[b]});",
      'shared.js': 'module.exports = Behavior({ data:{total: 10} });',
    });
    expect(result.diagnostics).toEqual([]);
    expect(output(result, '/styles.ts')).toContain('width: 24');
    expect(output(result, '/usePagesHome.ts')).toContain('total: 10');
  });

  it('distinguishes missing local components from scoped npm stubs', async () => {
    const missing = await project({
      'home.json': '{"usingComponents":{"a-box":"/missing"}}',
      'home.wxml': '<a-box/>',
    });
    expect(missing.status).toBe('partial');
    const mixed = await project({
      'app.json': '{"pages":["home","detail"]}',
      'home.json': '{"usingComponents":{"a-box":"@pkg/box"}}',
      'home.wxml': '<a-box/>',
      'detail.json': '{"usingComponents":{"a-box":"/components/box"}}',
      'detail.wxml': '<a-box/>',
      'components/box.wxml': '<view/>',
    });
    expect(mixed.status).toBe('partial');
    expect(output(mixed, 'DetailView.tsx')).toContain('../../components/ComponentsBox');
    expect(output(mixed, 'HomeView.tsx')).not.toContain('ComponentsBox');
  });

  it('does not create cycles between unrelated global components', async () => {
    const result = await project({
      'app.json': '{"pages":["home"],"usingComponents":{"a-box":"/a","b-box":"/b"}}',
      'home.wxml': '<a-box/><b-box/>',
      'a.wxml': '<view/>',
      'b.wxml': '<view/>',
    });
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('success');
  });

  it('rejects missing pages, duplicate tabs, escaping subpages and conflicting generated names', async () => {
    for (const config of [
      { pages: [] },
      {
        pages: ['home'],
        tabBar: {
          list: [
            { pagePath: 'home', text: 'A' },
            { pagePath: 'home', text: 'B' },
          ],
        },
      },
      { pages: ['home'], subPackages: [{ root: 'pkg', pages: ['../extra'] }] },
      { pages: ['a-b', 'a/b'] },
    ]) {
      const result = await project({
        'app.json': JSON.stringify(config),
        'extra.wxml': '<view/>',
        'a-b.wxml': '<view/>',
        'a/b.wxml': '<view/>',
      });
      expect(result.status).toBe('failed');
    }
  });

  it('counts config documents independently of missing assets', async () => {
    const result = await project({
      'home.json': '{}',
      'home.wxml': '<image src="./missing.png"/>',
    });
    expect(result.status).toBe('partial');
    expect(result.manifest.coverage.config).toMatchObject({
      detected: 2,
      supported: 2,
      unsupported: 0,
    });
    const invalid = await project({ 'home.json': '{' });
    expect(invalid.manifest.coverage.config).toMatchObject({
      detected: 2,
      supported: 1,
      unsupported: 1,
    });
  });

  it('isolates WXS modules with identical basenames and detects nested cycles', async () => {
    const files = {
      'home.wxml': `<wxs module="m">var a=require('./a/x.wxs');var b=require('./b/x.wxs');module.exports={a:a.x,b:b.x};</wxs><view/>`,
      'a/x.wxs': 'module.exports={x:1};',
      'b/x.wxs': 'module.exports={x:2};',
    };
    const result = await project(files);
    expect(result.diagnostics).toEqual([]);
    expect(output(result, 'deps/a/x.ts')).toContain('x = 1');
    expect(output(result, 'deps/b/x.ts')).toContain('x = 2');
    const cyclic = await project({
      ...files,
      'a/x.wxs': "var b=require('../b/x.wxs');",
      'b/x.wxs': "var a=require('../a/x.wxs');",
    });
    expect(cyclic.diagnostics.map((d) => d.code)).toContain('MP5005');
  });

  it('emits a runnable entry and uses the configured tab order and initial route', async () => {
    const result = await project({
      'app.json': JSON.stringify({
        pages: ['home', 'about'],
        entryPagePath: 'about',
        tabBar: {
          list: [
            { pagePath: 'about', text: 'About' },
            { pagePath: 'home', text: 'Home' },
          ],
        },
      }),
      'about.wxml': '<view/>',
      'about.js': 'Page({});',
    });
    const pkg = JSON.parse(output(result, 'package.json'));
    expect(pkg.name).toBe('shop-app');
    expect(pkg.dependencies.expo).toMatch(/^~58\./);
    expect(pkg.dependencies['expo-router']).toBeUndefined();
    expect(pkg.dependencies['expo-sqlite']).toBeUndefined();
    expect(JSON.parse(output(result, 'tsconfig.json')).extends).toBe('expo/tsconfig.base');
    expect(output(result, '.gitignore')).toContain('.expo/');
    expect(output(result, 'EXPO_TEMPLATE_LICENSE.txt')).toContain('650 Industries');
    expect(result.manifest).not.toHaveProperty('profile');
    expect(output(result, pkg.main)).toContain('registerRootComponent(App)');
    const nav = output(result, 'AppNavigator.tsx');
    expect(nav).toContain('Tab.Navigator initialRouteName="about"');
    expect(nav.indexOf('name="about"')).toBeLessThan(nav.indexOf('name="home"'));
  });

  it('lowers aliases and keeps native dependencies matched to emitted imports', async () => {
    const result = await compile(
      {
        ...card,
        wxml: '<slider bindchanging="change"/>',
        script: {
          path: 'card.js',
          content:
            "const api = wx; Component({data:{value:0},methods:{ change(e) { const self = this; self.setData({ value:e.detail.value }); api.setStorageSync('value',e.detail.value); } }});",
        },
      },
      { migration: 'component' },
    );
    expect(result.diagnostics).toEqual([]);
    const hook = output(result, 'useCard.ts');
    expect(hook).toContain('wxSetStorageSync(');
    expect(hook).not.toContain('self.');
    expect(output(result, 'storage.ts')).toContain('expo-sqlite/kv-store');
    expect(output(result, 'slider.tsx')).not.toContain('@react-native-picker');
    expect(result.manifest.dependencies).not.toHaveProperty('@react-native-picker/picker');
    expect(output(result, 'CardView.tsx')).toContain('value: value');
  });
});
