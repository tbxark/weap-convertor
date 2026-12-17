import { describe, expect, it } from 'vitest';
import { ConvertInputError, MemoryVirtualFileSystem } from '@weapp-convertor/core';
import { convertUnit } from './convert.js';

const PROJECT: Record<string, string | Uint8Array> = {
  'app.json': JSON.stringify({
    pages: ['pages/home/index', 'pages/detail/index', 'pages/broken/index'],
    window: { navigationBarTitleText: 'Demo' },
  }),
  'app.js': 'App({ globalData: { user: "ann" } })',
  'app.wxss': '.global { color: #333333; }',
  'pages/home/index.wxml':
    '<wxs module="fmt" src="../../wxs/format.wxs" />\n<view class="page"><text class="title">{{fmt.price(price)}}</text><counter-box title="Visits" /><button bindtap="open">Open</button></view>',
  'pages/home/index.js':
    'Page({ data: { price: 2599 }, open() { wx.navigateTo({ url: "/pages/detail/index?id=1" }) } })',
  'pages/home/index.json': JSON.stringify({
    navigationBarTitleText: 'Home',
    usingComponents: { 'counter-box': '../../components/counter/index' },
  }),
  'pages/home/index.wxss':
    '.page { padding: 24rpx; }\n.title { font-size: 32rpx; }\n.page .title { color: #ff0000; }',
  'pages/detail/index.wxml': '<view><text>{{id}}</text></view>',
  'pages/detail/index.js': 'Page({ data: { id: "" }, onLoad(q) { this.setData({ id: q.id }) } })',
  'pages/broken/index.wxml': '<view><unknown-thing /></view>',
  'pages/broken/index.json': '{ not json',
  'components/counter/index.wxml':
    '<view class="box"><text>{{title}}: {{count}}</text><button bindtap="inc">+1</button></view>',
  'components/counter/index.js':
    'Component({ properties: { title: { type: String, value: "" } }, data: { count: 0 }, methods: { inc() { this.setData({ count: this.data.count + 1 }) } } })',
  'components/counter/index.json': JSON.stringify({ component: true }),
  'components/multi/a.wxml': '<view />',
  'components/multi/b.wxml': '<view />',
  'wxs/format.wxs':
    'var cur = require("./currency.wxs");\nfunction price(c) { return cur.symbol + (c / 100).toFixed(2) }\nmodule.exports = { price: price };',
  'wxs/currency.wxs': 'module.exports = { symbol: "$" };',
  'utils/math.js':
    'const fmt = require("./fmt.js"); exports.double = function (x) { return fmt.n(x * 2) }',
  'utils/fmt.js': 'exports.n = function (x) { return Number(x) }',
  'data/list.json': '[1, 2, 3]',
  'images/logo.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255]),
};

const fs = () => new MemoryVirtualFileSystem(PROJECT);
const paths = (r: { artifacts: { emit: string; path?: string }[] }) =>
  r.artifacts.map((a) => a.path);

describe('convertUnit', () => {
  it('converts a page in isolation with the same code as the whole project', async () => {
    const project = await convertUnit({ kind: 'project', input: '.', fs: fs() });
    const byPath = new Map(
      project.artifacts.map((a) => [
        a.emit === 'file' ? a.path : '',
        a.emit === 'file' ? a.content : '',
      ]),
    );
    const page = await convertUnit({
      kind: 'page',
      input: 'pages/home/index',
      fs: fs(),
      deps: 'include',
    });
    expect(page.status).toBe('success');
    expect(page.artifacts.length).toBeGreaterThan(5);
    for (const artifact of page.artifacts) {
      if (artifact.emit !== 'file') throw new Error('expected files');
      expect(byPath.get(artifact.path), artifact.path).toBe(artifact.content);
    }
  });

  it('lists local dependencies without generating them in report mode', async () => {
    const result = await convertUnit({ kind: 'page', input: 'pages/home', fs: fs() });
    expect(result.unit).toEqual({
      id: 'page:pages/home/index',
      kind: 'page',
      entry: 'pages/home/index.wxml',
    });
    expect(paths(result).some((p) => p?.includes('ComponentsCounterIndex'))).toBe(false);
    expect(paths(result)).toContain('src/generated/screens/PagesHomeIndex/index.tsx');
    const counter = result.dependencies.find(
      (d) => d.unit === 'component:components/counter/index',
    );
    expect(counter).toMatchObject({ kind: 'component', provided: false });
    expect(counter?.targets).toContain('src/generated/components/ComponentsCounterIndex/index.tsx');
    expect(result.dependencies).toContainEqual(
      expect.objectContaining({ kind: 'route', unit: 'page:pages/detail/index', provided: false }),
    );
    expect(result.dependencies).toContainEqual(
      expect.objectContaining({ kind: 'wxs', unit: 'wxs:wxs/currency.wxs' }),
    );
    // The broken page is unrelated and must not affect this unit.
    expect(result.diagnostics.filter((d) => d.blocking)).toEqual([]);
  });

  it('extracts a JSX fragment with imports and bindings from a template', async () => {
    const result = await convertUnit({
      kind: 'wxml',
      input: 'pages/home/index.wxml',
      fs: fs(),
      emit: 'fragment',
    });
    const [fragment] = result.artifacts;
    expect(fragment).toMatchObject({ emit: 'fragment', syntax: 'jsx', insertion: 'jsx-element' });
    if (fragment?.emit !== 'fragment') throw new Error('expected fragment');
    expect(fragment.content).toMatch(/^<View style=\{styles\.page\}>/);
    expect(fragment.bindings).toEqual(
      expect.arrayContaining(['data.price', 'handlers.open', 'styles.page']),
    );
    expect(fragment.freeVariables).toEqual(['data', 'handlers', 'styles']);
    expect(fragment.imports).toContainEqual(
      expect.objectContaining({ from: 'react-native', names: expect.arrayContaining(['View']) }),
    );
    expect(result.dependencies).toContainEqual(
      expect.objectContaining({ kind: 'style', unit: 'wxss:pages/home/index.wxss' }),
    );
    expect(result.dependencies.every((d) => !d.provided)).toBe(true);
  });

  it('keeps context-dependent style rules pending without a template', async () => {
    const result = await convertUnit({ kind: 'wxss', input: 'pages/home/index.wxss', fs: fs() });
    const file = result.artifacts[0];
    if (file?.emit !== 'file') throw new Error('expected file');
    expect(file.path).toBe('src/generated/styles/PagesHomeIndex.ts');
    expect(file.content).toContain('title: { fontSize: rpx(32) }');
    expect(file.content).not.toContain('#ff0000');
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ feature: 'style.pending', blocking: false }),
    );
    expect(result.tasks.some((t) => t.message.includes('element context'))).toBe(true);

    const matched = await convertUnit({
      kind: 'wxss',
      input: 'pages/home/index.wxss',
      template: 'pages/home/index.wxml',
      fs: fs(),
    });
    const styles = matched.artifacts[0];
    if (styles?.emit !== 'file') throw new Error('expected file');
    expect(styles.path).toBe('src/generated/components/PagesHomeIndex/styles.ts');
    expect(styles.content).toContain('#ff0000');
  });

  it('reports ambiguous inputs with the valid choices', async () => {
    const error = await convertUnit({
      kind: 'component',
      input: 'components/multi',
      fs: fs(),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConvertInputError);
    expect((error as ConvertInputError).code).toBe('MP5006');
    expect((error as ConvertInputError).options).toEqual([
      'components/multi/a.wxml',
      'components/multi/b.wxml',
    ]);

    const part = await convertUnit({
      kind: 'page',
      input: 'pages/home/index',
      fs: fs(),
      emit: 'fragment',
    }).catch((e: unknown) => e);
    expect((part as ConvertInputError).code).toBe('MP7005');
    expect((part as ConvertInputError).options).toContain(
      'src/generated/screens/PagesHomeIndex/PagesHomeIndexView.tsx',
    );

    const chosen = await convertUnit({
      kind: 'page',
      input: 'pages/home/index',
      fs: fs(),
      emit: 'fragment',
      part: 'src/generated/screens/PagesHomeIndex/styles.ts',
    });
    expect(chosen.artifacts[0]).toMatchObject({ insertion: 'style-object' });

    await expect(
      convertUnit({ kind: 'page', input: '../outside', fs: fs() }),
    ).rejects.toMatchObject({ code: 'MP7001' });
  });

  it('emits versioned IR without Babel location noise', async () => {
    const result = await convertUnit({
      kind: 'component',
      input: 'components/counter',
      fs: fs(),
      emit: 'ir',
    });
    const [ir] = result.artifacts;
    if (ir?.emit !== 'ir') throw new Error('expected IR');
    expect(ir.irVersion).toBe(2);
    const content = ir.content as {
      irVersion: number;
      component: { contract: { props: unknown[] } };
    };
    expect(content.irVersion).toBe(2);
    expect(content.component.contract.props).toHaveLength(1);
    expect(JSON.stringify(content)).not.toContain('"loc"');
    expect(result.files.map((f) => f.path)).toContain(
      'migration/ir/component_components_counter_index.json',
    );
    expect(result.manifest.unit).toEqual({
      id: 'component:components/counter/index',
      kind: 'component',
      emit: 'ir',
      deps: 'report',
    });
  });

  it('fails strict conversions without artifacts', async () => {
    const memory = fs();
    memory.setFile('pages/pay/index.wxml', '<view />');
    memory.setFile('pages/pay/index.js', 'Page({ onLoad() { wx.requestPayment({}) } })');
    const loose = await convertUnit({ kind: 'page', input: 'pages/pay/index', fs: memory });
    expect(loose.status).toBe('partial');
    expect(loose.diagnostics).toContainEqual(expect.objectContaining({ code: 'MP5007' }));
    const strict = await convertUnit(
      { kind: 'page', input: 'pages/pay/index', fs: memory },
      { mode: 'strict' },
    );
    expect(strict.status).toBe('failed');
    expect(strict.artifacts).toEqual([]);
    expect(strict.files.every((f) => f.path.startsWith('migration/'))).toBe(true);
  });

  it('converts scripts by registration', async () => {
    const page = await convertUnit({ kind: 'script', input: 'pages/home/index.js', fs: fs() });
    expect(paths(page)).toContain('src/generated/screens/PagesHomeIndex/usePagesHomeIndex.ts');
    expect(paths(page).some((p) => p?.endsWith('View.tsx'))).toBe(false);

    const module = await convertUnit({ kind: 'script', input: 'utils/math.js', fs: fs() });
    expect(paths(module)).toEqual(['src/generated/modules/utils/math.ts']);
    expect(module.dependencies).toContainEqual(
      expect.objectContaining({ kind: 'module', unit: 'module:utils/fmt.js', provided: false }),
    );
    const included = await convertUnit({ kind: 'module', input: 'utils/math.js', fs: fs() });
    expect(included.deps).toBe('include');
    expect(paths(included)).toEqual([
      'src/generated/modules/utils/fmt.ts',
      'src/generated/modules/utils/math.ts',
    ]);

    const app = await convertUnit({ kind: 'script', input: 'app.js', fs: fs() });
    expect(paths(app)).toEqual(['src/generated/app/appStore.ts']);
  });

  it('converts WXS, JSON, assets, routes and the app shell', async () => {
    const wxs = await convertUnit({
      kind: 'wxs',
      input: 'wxs/format.wxs',
      fs: fs(),
      deps: 'include',
    });
    expect(paths(wxs)).toEqual([
      'src/generated/wxs/deps/wxs/currency.ts',
      'src/generated/wxs/deps/wxs/format.ts',
    ]);

    const data = await convertUnit({ kind: 'json', input: 'data/list.json', fs: fs() });
    expect(data.artifacts[0]).toMatchObject({ path: 'src/generated/modules/data/list.json.ts' });
    const config = await convertUnit({ kind: 'json', input: 'pages/home/index.json', fs: fs() });
    const configFile = config.artifacts[0];
    expect(configFile?.emit === 'file' && configFile.content).toContain("title: 'Home'");
    const ambiguous = fs();
    ambiguous.setFile('views/card.wxml', '<view />');
    ambiguous.setFile('views/card.json', '{}');
    await expect(
      convertUnit({ kind: 'json', input: 'views/card.json', fs: ambiguous }),
    ).rejects.toMatchObject({ code: 'MP5006', options: ['page', 'component'] });

    const asset = await convertUnit({ kind: 'asset', input: 'images/logo.png', fs: fs() });
    expect(asset.artifacts[0]).toMatchObject({ encoding: 'base64', content: 'iVBORwD/' });
    const remote = await convertUnit({
      kind: 'asset',
      input: 'https://cdn.example/a.png',
      fs: fs(),
    });
    expect(remote.artifacts).toEqual([]);
    expect(remote.dependencies[0]).toMatchObject({ kind: 'asset', provided: false });

    const routes = await convertUnit({ kind: 'routes', input: 'app.json', fs: fs() });
    const table = routes.artifacts[0];
    expect(table?.emit === 'file' && table.content).toContain("title: 'Home'");
    expect(routes.dependencies.filter((d) => d.kind === 'page')).toHaveLength(3);

    const app = await convertUnit({ kind: 'app', input: '.', fs: fs() });
    expect(paths(app)).toEqual([
      'src/generated/app/AppProvider.tsx',
      'src/generated/app/appStore.ts',
      'src/generated/app/globalStyles.ts',
      'src/generated/runtime/adapters/app.ts',
    ]);
    expect(app.tasks.some((t) => t.message.includes('AppProvider'))).toBe(true);
  });

  it('honours miniprogramRoot from project.config.json', async () => {
    const nested = new MemoryVirtualFileSystem({
      'project.config.json': JSON.stringify({ miniprogramRoot: 'src/' }),
      ...Object.fromEntries(Object.entries(PROJECT).map(([k, v]) => ['src/' + k, v])),
    });
    const result = await convertUnit({ kind: 'page', input: 'pages/home/index', fs: nested });
    expect(result.status).toBe('success');
    expect(result.unit.entry).toBe('pages/home/index.wxml');
    expect(result.manifest.entry).toBe('src/pages/home/index.wxml');
    expect(result.dependencies).toContainEqual(
      expect.objectContaining({ unit: 'component:components/counter/index' }),
    );
  });

  it('keeps reference errors of the unit and drops self-dependencies', async () => {
    const memory = fs();
    memory.setFile('pages/lost/index.wxml', '<view><ghost /></view>');
    memory.setFile(
      'pages/lost/index.json',
      JSON.stringify({ usingComponents: { ghost: '/components/ghost/index' } }),
    );
    const lost = await convertUnit({ kind: 'page', input: 'pages/lost/index', fs: memory });
    expect(lost.status).toBe('partial');
    expect(lost.diagnostics).toContainEqual(
      expect.objectContaining({ feature: 'project.discovery', blocking: true }),
    );

    const wxs = await convertUnit({
      kind: 'wxs',
      input: 'wxs/format.wxs',
      fs: fs(),
      deps: 'include',
    });
    expect(wxs.dependencies.filter((d) => d.kind === 'wxs')).toEqual([
      expect.objectContaining({ unit: 'wxs:wxs/currency.wxs', provided: true }),
    ]);
  });

  it('scopes every project conversion separately from compile', async () => {
    const result = await convertUnit({ kind: 'project', input: '.', fs: fs() });
    expect(result.manifest.unit).toMatchObject({ id: 'project:.', emit: 'file' });
    const manifest = result.files.find((f) => f.path === 'migration/manifest.json');
    expect(JSON.parse(String(manifest?.content)).unit.id).toBe('project:.');
    const ir = await convertUnit({ kind: 'project', input: '.', fs: fs(), emit: 'ir' });
    expect(ir.files.filter((f) => f.path.startsWith('migration/ir/')).map((f) => f.path)).toEqual([
      'migration/ir/project.json',
    ]);
    expect(ir.manifest.generatedFiles.map((f) => f.path)).toEqual(['migration/ir/project.json']);
  });

  describe('native strategy', () => {
    const file = (
      result: { files: { path: string; content: string | Uint8Array }[] },
      end: string,
    ) => String(result.files.find((f) => f.path.endsWith(end))?.content);
    const runtime = (result: { files: { path: string }[] }) =>
      result.files.filter((f) => f.path.includes('/runtime/')).map((f) => f.path);

    it('inlines view helpers and lowers static navigation to React Navigation', async () => {
      const compat = await convertUnit({ kind: 'page', input: 'pages/home/index', fs: fs() });
      const native = await convertUnit(
        { kind: 'page', input: 'pages/home/index', fs: new MemoryVirtualFileSystem(PROJECT) },
        { strategy: 'native' },
      );
      expect(runtime(compat)).toEqual(
        expect.arrayContaining(['src/generated/runtime/adapters/navigation.ts']),
      );
      expect(runtime(native)).toEqual([]);
      const view = file(native, 'PagesHomeIndexView.tsx');
      expect(view).toContain("String(fmt.price(data.price) ?? '')");
      expect(view).not.toContain('runtime/');
      const hook = file(native, 'usePagesHomeIndex.ts');
      expect(hook).toContain(
        "import { StackActions, useNavigation } from '@react-navigation/native';",
      );
      expect(hook).toContain('const navigation = useNavigation();');
      expect(hook).toMatch(/StackActions\.push\('pages\/detail\/index', \{\s*id: '1',?\s*\}\)/);
      expect(native.tasks.filter((t) => t.id.startsWith('MP5008'))).toEqual([]);
      // The option is part of the configuration fingerprint.
      expect(native.configHash).not.toBe(compat.configHash);
    });

    it('never puts ?? behind operands TypeScript knows are never or always nullish', async () => {
      const result = await convertUnit(
        {
          kind: 'page',
          input: 'pages/detail/index',
          fs: new MemoryVirtualFileSystem({
            ...PROJECT,
            'pages/detail/index.wxml':
              '<view wx:for="{{[1, 2]}}"><text>{{index + 1}}</text></view>' +
              '<text>{{id ? "Yes" : "No"}}</text><text>{{id ? id : "-"}}</text>' +
              '<text>{{null}}</text><view wx:for="{{items}}">{{item}}</view>',
            'pages/detail/index.js': 'Page({ data: { id: "", items: [] } })',
          }),
        },
        { strategy: 'native' },
      );
      const view = file(result, 'PagesDetailIndexView.tsx');
      expect(view).toContain('[1, 2].map(');
      expect(view).toContain('String(index + 1)');
      expect(view).toContain("String(data.id ? 'Yes' : 'No')");
      expect(view).toContain("String((data.id ? data.id : '-') ?? '')");
      expect(view).toContain('(data.items ?? []).map(');
      // Loop items have unknown types, so they still go through the WXML text conversion.
      expect(view).toContain("String(item ?? '')");
      expect(view).not.toMatch(/null \?\?|String\(null/);
    });

    it('keeps the adapter and reports why when equivalence is not provable', async () => {
      const page = (js: string) =>
        convertUnit(
          {
            kind: 'page',
            input: 'pages/home/index',
            fs: new MemoryVirtualFileSystem({ ...PROJECT, 'pages/home/index.js': js }),
          },
          { strategy: 'native' },
        );
      const cases: [string, RegExp][] = [
        [
          'Page({ open(id) { wx.navigateTo({ url: "/pages/detail/index?id=" + id }) } })',
          /computed at runtime/,
        ],
        [
          'Page({ open() { wx.navigateTo({ url: "/pages/detail/index", success() {} }) } })',
          /option "success"/,
        ],
        [
          'Page({ open() { wx.navigateTo({ url: "/pages/missing/index" }) } })',
          /not a registered page/,
        ],
        ['Page({ open() { wx.navigateTo({ url: "../detail/index" }) } })', /relative/],
        ['Page({ open() { const navigation = 1; wx.navigateBack() } })', /declared in the method/],
        ['Page({ open() { return wx.navigateBack({ delta: 2 }) } })', /used as a value/],
      ];
      for (const [js, reason] of cases) {
        const result = await page(js);
        expect(file(result, 'usePagesHomeIndex.ts')).toContain('wxNavigate');
        expect(result.diagnostics.map((d) => d.message)).toEqual(
          expect.arrayContaining([expect.stringMatching(reason)]),
        );
        expect(result.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              blocking: false,
              message: expect.stringContaining('runtime/adapters/navigation'),
            }),
          ]),
        );
      }
      for (const capabilities of [
        { 'wx.navigateTo': false },
        { navigation: false },
        { 'wx.navigateTo': { provider: './custom/navigation' } },
      ]) {
        const result = await convertUnit(
          { kind: 'page', input: 'pages/home/index', fs: fs() },
          { strategy: 'native', capabilities },
        );
        const hook = file(result, 'usePagesHomeIndex.ts');
        expect(hook, JSON.stringify(capabilities)).not.toContain('StackActions');
        expect(result.diagnostics.map((d) => d.message)).toEqual(
          expect.arrayContaining([expect.stringMatching(/disabled or overridden/)]),
        );
      }
      const back = await page('Page({ open() { wx.navigateBack({ delta: 2 }) } })');
      expect(file(back, 'usePagesHomeIndex.ts')).toMatch(
        /for \(let i = 0; i < 2; i\+\+\) \{\s*if \(navigation\.canGoBack\(\)\) navigation\.goBack\(\);\s*else break;/,
      );
    });
  });

  it('scopes diagnostics on standalone modules and clean pages away from unrelated app dependencies', async () => {
    const withAppBlockers = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({ pages: ['pages/home/index', 'pages/clean/index'] }),
      'app.js': 'const priv = require("./utils/privacy"); App({ onLaunch() { void priv; } });',
      'utils/privacy.js': 'export function checkPrivacy() { wx.getPrivacySetting({}); }',
      'utils/icons.ts': 'export const ICONS = { home: "M0 0" };',
      'pages/clean/index.wxml': '<view><text>Clean</text></view>',
      'pages/clean/index.js': 'Page({});',
      'pages/home/index.wxml': '<view><text>Home</text></view>',
      'pages/home/index.js': 'Page({});',
    });
    const iconMod = await convertUnit({
      kind: 'module',
      input: 'utils/icons.ts',
      fs: withAppBlockers,
    });
    expect(iconMod.status).toBe('success');
    expect(iconMod.diagnostics.filter((d) => d.blocking)).toEqual([]);

    const cleanPage = await convertUnit({
      kind: 'page',
      input: 'pages/clean/index',
      fs: withAppBlockers,
    });
    expect(cleanPage.status).toBe('success');
    expect(cleanPage.diagnostics.filter((d) => d.blocking)).toEqual([]);
  });
});
