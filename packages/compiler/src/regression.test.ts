import { describe, expect, it } from 'vitest';
import { MemoryVirtualFileSystem, type CompileResult } from '@weapp-convertor/core';
import { compile, compileProject } from './index.js';
import { convertUnit } from './convert.js';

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

  it('lowers default params, this aliases, instance fields, and colliding setters', async () => {
    const res = await compile(
      {
        componentName: 'Counter',
        filename: 'counter.wxml',
        wxml: '<view><text>{{count}}</text><text>{{msg}}</text><button bindtap="setCount">+</button></view>',
        script: {
          path: 'counter.js',
          content: `Component({
            data: { count: 0, msg: '' },
            attached() { const self = this as any; self.cache = 1; },
            methods: {
              setCount(e) { const self = this as any; self.cache = (self.cache || 0) + 1; this.setData({ count: this.data.count + 1 }); },
              load(reset = false) { const self = this as any; const current = this.data.count; this.setData({ msg: String(reset) + String(self.cache) + String(current) }); }
            }
          });`,
        },
      },
      { migration: 'component' },
    );
    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    const hook = output(res, 'useCounter.ts');
    expect(hook).toContain('useRef');
    expect(hook).toContain('__setCount');
    expect(hook).toContain('fieldsRef.current.cache');
    expect(hook).not.toContain('this.');
    expect(output(res, 'types.ts')).toContain('load: (reset: boolean) => void');
  });

  it('uses source-relative component names when project.config sets miniprogramRoot', async () => {
    const projectFs = () =>
      new MemoryVirtualFileSystem({
        'project.config.json': JSON.stringify({ miniprogramRoot: 'miniprogram/' }),
        'miniprogram/app.json': JSON.stringify({ pages: ['pages/home/index'] }),
        'miniprogram/pages/home/index.json': JSON.stringify({
          usingComponents: { 'counter-box': '../../components/counter/index' },
        }),
        'miniprogram/pages/home/index.wxml': '<view><counter-box /></view>',
        'miniprogram/pages/home/index.js': 'Page({})',
        'miniprogram/components/counter/index.json': JSON.stringify({ component: true }),
        'miniprogram/components/counter/index.wxml': '<view><text>Hi</text></view>',
        'miniprogram/components/counter/index.js': 'Component({})',
      });
    const res = await compileProject({ root: '.', fs: projectFs() }, { mode: 'strict' });
    expect(res.status).toBe('success');
    const paths = res.files.map((f) => f.path);
    expect(paths).toContain('src/generated/components/ComponentsCounterIndex/index.tsx');
    expect(paths.some((p) => p.includes('Miniprogram'))).toBe(false);
    expect(output(res, 'PagesHomeIndexView.tsx')).toContain(
      "from '../../components/ComponentsCounterIndex'",
    );
    const converted = await convertUnit({
      kind: 'component',
      input: 'components/counter/index',
      fs: projectFs(),
      deps: 'include',
    });
    expect(converted.artifacts.map((a) => (a.emit === 'file' ? a.path : ''))).toContain(
      'src/generated/components/ComponentsCounterIndex/index.tsx',
    );
  });

  it('lowers unitless line-height and border side shorthands without stderr warnings', async () => {
    const res = await compile(
      {
        ...card,
        wxml: '<view class="box"><text class="title">Hi</text></view>',
        styles: [
          {
            path: 'card.wxss',
            content:
              '.box { border-bottom: 1rpx solid #eeeeee; } .title { font-size: 20rpx; line-height: 1.5; }',
          },
        ],
      },
      { migration: 'view' },
    );
    expect(res.status).toBe('success');
    const styles = output(res, 'styles.ts');
    expect(styles).toContain('borderBottomWidth: rpx(1)');
    expect(styles).toContain("borderBottomColor: '#eeeeee'");
    expect(styles).toContain("borderStyle: 'solid'");
    expect(styles).toContain('lineHeight: rpx(20) * 1.5');
    expect(res.diagnostics.some((d) => d.message.includes('borderBottom'))).toBe(false);
  });

  it('rewrites wx feature checks and getCurrentPages inside shared modules', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.wxml': '<view><text>{{msg}}</text></view>',
      'home.js':
        "import { check } from './bridge'; Page({ data: { msg: '' }, onLoad() { this.setData({ msg: check() }); } });",
      'bridge.ts':
        "export function check() { if (typeof wx === 'undefined' || typeof wx.getStorageSync !== 'function' || !wx.env) return 'no'; const pages = getCurrentPages(); return String(pages.length) + wx.env.USER_DATA_PATH; }",
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    const bridge = output(res, 'modules/bridge.ts');
    expect(bridge).not.toContain('typeof wx');
    expect(bridge).toContain("'object' as string");
    expect(bridge).toContain("'function' as string");
    expect(bridge).toContain('currentPages()');
    expect(bridge).toContain('USER_DATA_PATH');
  });

  it('applies dynamic ancestor selectors to static descendants and lowers custom props', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({ pages: ['home'] }),
      'home.json': JSON.stringify({ usingComponents: { 'my-card': './card' } }),
      'home.wxml': '<view><my-card card-title="Hi" /></view>',
      'home.js': 'Page({});',
      'home.wxss': '.page { padding: 8px; }',
      'card.json': JSON.stringify({ component: true }),
      'card.wxml':
        "<view class=\"{{['root', compact ? 'compact' : '']}}\"><text class=\"title\">T</text></view>",
      'card.js': 'Component({ properties: { cardTitle: String }, data: { compact: false } });',
      'card.wxss':
        '.title { font-size: 20rpx; } .compact .title { font-size: 30rpx; } .root { padding: 4rpx; }',
    });
    const res = await compileProject({ root: '.', fs: fs2 }, { mode: 'strict' });
    expect(res.status).toBe('success');
    const home = output(res, 'HomeView.tsx');
    expect(home).toContain('cardTitle="Hi"');
    expect(home).not.toContain('card-title');
    const view = output(res, 'CardView.tsx');
    expect(view).toContain(".includes('compact')");
    const styles = output(res, 'Card/styles.ts');
    expect(styles).toContain('fontSize: rpx(30)');
    expect(styles).not.toContain('fontSize: rpx(14)');
  });

  it('normalizes non-standard font weights and unsupported CSS math functions', async () => {
    const res = await compile(
      {
        ...card,
        wxml: '<view class="box"><text class="label">Hi</text></view>',
        styles: [
          {
            path: 'card.wxss',
            content:
              '.box { align-items: start; cursor: default; } .label { font-size: 22rpx; font-weight: 850; } .label2 { font-size: max(11px, 22rpx); }',
          },
        ],
      },
      { migration: 'view' },
    );
    expect(res.status).toBe('success');
    const styles = output(res, 'styles.ts');
    expect(styles).toContain("alignItems: 'flex-start'");
    expect(styles).toContain("cursor: 'auto'");
    expect(styles).toContain("fontWeight: '900'");
    expect(styles).not.toContain('max(');
    expect(
      res.diagnostics.some(
        (d) => d.feature === 'style.value' && d.severity === 'warning' && !d.blocking,
      ),
    ).toBe(true);
  });

  it('compiles video, web-view, and extended SDK 58 APIs without blocking errors', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home","web"]}',
      'home.wxml':
        '<view><video src="https://example.com/a.mp4" autoplay="{{true}}" muted="{{true}}" object-fit="cover" /></view>',
      'home.js': `Page({
        onLoad() {
          wx.setNavigationBarTitle({ title: 'Home' });
          wx.nextTick(() => wx.stopPullDownRefresh());
          wx.previewImage({ urls: ['https://example.com/1.png'] });
          wx.saveImageToPhotosAlbum({ filePath: 'https://example.com/1.png' });
          const audio = wx.createInnerAudioContext();
          audio.play();
          wx.createSelectorQuery().select('#box').boundingClientRect().exec();
        }
      });`,
      'web.wxml': '<web-view src="https://example.com" />',
      'web.js': 'Page({});',
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    expect(output(res, 'HomeView.tsx')).toContain('<WxVideo');
    expect(output(res, 'WebView.tsx')).toContain('<WxWebView');
    expect(output(res, 'AppProvider.tsx')).toContain('<WxUiHost />');
    expect(output(res, 'manualCreateSelectorQuery.ts')).toContain('returning safe chainable stub');
    expect(res.report.dependencies['expo-video']).toBeDefined();
    expect(res.report.dependencies['react-native-webview']).toBeDefined();
    expect(res.report.dependencies['expo-media-library']).toBeDefined();
    expect(res.report.dependencies['expo-audio']).toBeDefined();
    // Only wx.createSelectorQuery remains blocking; video, web-view, previewImage, etc. are resolved
    const blockingFeatures = res.diagnostics.filter((d) => d.blocking).map((d) => d.feature);
    expect(blockingFeatures).toEqual(['api.wx.createSelectorQuery']);
  });

  it('lowers scroll-view refresh/load-more, swiper current, form submit, and input/button attrs', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["list"]}',
      'list.wxml': `<view>
        <swiper current="{{tabIdx}}" bindchange="onSlide"><swiper-item><text>A</text></swiper-item></swiper>
        <scroll-view scroll-y refresher-enabled="{{true}}" refresher-triggered="{{refreshing}}" lower-threshold="120" bindrefresherrefresh="onRefresh" bindscrolltolower="onLoadMore">
          <form bindsubmit="onSubmit">
            <input name="nickname" placeholder-class="ph" confirm-type="search" />
            <button form-type="submit" loading="{{saving}}">Save</button>
          </form>
        </scroll-view>
      </view>`,
      'list.wxss': '.ph { color: #888888; }',
      'list.js':
        'Page({ data: { tabIdx: 0, refreshing: false, saving: false }, onSlide(e) {}, onRefresh() {}, onLoadMore() {}, onSubmit(e) {} });',
    });
    const res = await compileProject({ root: '.', fs: fs2 }, { mode: 'strict' });
    expect(res.status).toBe('success');
    const view = output(res, 'ListView.tsx');
    expect(view).toContain('<WxSwiper');
    expect(view).toContain('<WxScrollView');
    expect(view).toContain('lowerThreshold={120}');
    expect(view).toContain('<WxForm');
    expect(view).toContain('<WxFormTextInput');
    expect(view).toContain('placeholderTextColor="#888888"');
    expect(view).toContain('returnKeyType="search"');
    expect(view).toContain('<WxFormButton');
    expect(view).toContain('loading={data.saving}');
  });

  it('inherits app CSS variables, safe-area insets, and child pseudo-classes across project units', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'app.wxss': 'page { --brand: #fed603; }',
      'home.wxml':
        '<view class="list"><view class="item"><text>1</text></view><view class="item"><text>2</text></view></view>',
      'home.wxss': `
        .list { background: var(--brand); padding-bottom: calc(20rpx + env(safe-area-inset-bottom)); }
        .item:first-child { opacity: 0.5; }
        .item:last-child { opacity: 0.9; }
      `,
      'home.js': 'Page({});',
    });
    const res = await compileProject({ root: '.', fs: fs2 }, { mode: 'strict' });
    expect(res.status).toBe('success');
    const styles = output(res, 'Home/styles.ts');
    expect(styles).toContain("backgroundColor: '#fed603'");
    expect(styles).toContain('insets.bottom');
    expect(styles).toContain('opacity: 0.5');
    expect(styles).toContain('opacity: 0.9');
    const idx = output(res, 'Home/index.tsx');
    expect(idx).toContain('useSafeAreaInsets');
  });

  it('emits clean TypeScript for default params, store reads, transform rpx, and non-strict tsconfig flags', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: false,
          strictNullChecks: false,
          noImplicitAny: false,
        },
      }),
      'home.wxml':
        '<view class="box" bindtap="onCheck"><text>{{tags.length}}</text></view>',
      'home.wxss': '.box { transform: translateY(16rpx) rotate(-4deg); }',
      'home.ts': `
        const DEFAULT_SIZE = 120;
        Page({
          data: { tags: [] as string[] },
          onCheck(url: string, size = DEFAULT_SIZE) {
            const left = (this.data.tags || []).filter((tag) => tag !== 'a');
            this.setData({ tags: left });
          },
        });
      `,
    });
    const res = await compileProject({ root: '.', fs: fs2 }, { stateMode: 'store' });
    const types = output(res, 'Home/types.ts');
    expect(types).toContain('size: any');
    const hook = output(res, 'Home/useHome.ts');
    expect(hook).not.toContain('useInstance<Record<string, any>>');
    const styles = output(res, 'Home/styles.ts');
    expect(styles).toContain('translateY: rpx(16)');
    expect(styles).toContain('as const');
    expect(styles).not.toContain('910001');
    const tsconfig = JSON.parse(output(res, 'tsconfig.json')!);
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.strictNullChecks).toBe(false);
    expect(tsconfig.compilerOptions.noImplicitAny).toBe(false);
    expect(tsconfig.compilerOptions.noUncheckedIndexedAccess).toBeUndefined();
    const nav = output(res, 'AppNavigator.tsx');
    expect(nav).toContain('<Stack.Navigator id={undefined}');
  });

  it('prevents TDZ self-shadowing in hooks mode and preserves this-as-any reads in store mode', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home","comp"]}',
      'home.wxml': '<view><text>{{id}}</text></view>',
      'home.ts': `
        const items = [{ id: '1' }];
        Page({
          data: { id: '1', items: items.map((x) => x.id) },
          onLoad() {
            const id = this.data.id;
            this.setData({ id });
          },
          setIdParam(id: string) {
            this.setData({ id });
          },
        });
      `,
      'comp.json': '{"component":true}',
      'comp.wxml': '<view><text>{{out}}</text></view>',
      'comp.ts': `
        Component({
          properties: { kind: { type: String, value: 'cat' } },
          data: { out: '' },
          observers: {
            kind() {
              const self = this as any;
              const k = self.data.kind;
              self.setData({ out: k });
            },
          },
        });
      `,
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    const homeHook = output(res, 'Home/useHome.ts');
    expect(homeHook).toContain('const __init_items = items.map');
    expect(homeHook.indexOf('const __init_items')).toBeLessThan(
      homeHook.indexOf('export function useHome'),
    );
    expect(homeHook).toContain('const _id = id');
    expect(homeHook).toContain('setId(id)');
    expect(homeHook).not.toContain('const id = id');
    const compHook = output(res, 'Comp/useComp.ts');
    expect(compHook).toContain('(__store.read() as Record<string, any>).kind');
  });

  it('lowers this.selectComponent, getOpenerEventChannel, this.createSelectorQuery, and optional instance calls safely', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.wxml': '<view><text>Hi</text></view>',
      'home.ts': `
        Page({
          onShow() {
            const child = this.selectComponent('#child');
            child?.reload?.();
            const children = this.selectAllComponents('.row');
            const channel = this.getOpenerEventChannel();
            channel.on('done', () => {});
            const q = this.createSelectorQuery();
            q.select('#box').boundingClientRect().exec();
            (this as any).__cleanup();
          },
        });
      `,
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    const hook = output(res, 'Home/useHome.ts');
    expect(hook).not.toContain('fieldsRef.current.selectComponent');
    expect(hook).not.toContain('fieldsRef.current.getOpenerEventChannel');
    expect(hook).not.toContain('fieldsRef.current.createSelectorQuery');
    expect(hook).toContain('manualCreateSelectorQuery()');
    expect(hook).toContain('fieldsRef.current.__cleanup?.()');
    expect(output(res, 'manualCreateSelectorQuery.ts')).toContain('returning safe chainable stub');
  });

  it('generates multi-column CSS grids, inline-flex rows, centered fixed bars, and WxSwiper slide wrappers', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.wxml': `
        <view>
          <swiper current="{{slideIdx}}"><swiper-item><image src="/hero.png" /></swiper-item></swiper>
          <scroll-view scroll-x="true"><view class="nav-list"><view wx:for="{{cats}}" wx:key="id"><text>{{item.name}}</text></view></view></scroll-view>
          <view class="product-grid"><view class="card" wx:for="{{items}}" wx:key="id"><text>{{item.title}}</text></view></view>
          <view class="bottom-nav {{inline ? 'bottom-nav-static' : ''}}"><text>Nav</text></view>
        </view>
      `,
      'home.wxss': `
        .nav-list { display: inline-flex; gap: 4rpx; }
        .product-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16rpx; }
        .card { width: 100%; }
        .bottom-nav { position: fixed; bottom: 0; left: 50%; width: 100%; max-width: 480px; transform: translateX(-50%); }
        .bottom-nav-static { position: relative; left: auto; transform: none; }
      `,
      'home.ts': 'Page({ data: { inline: false, cats: [{ id: 1, name: "A" }], items: [{ id: 1, title: "X" }] } });',
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    const stylesTs = output(res, 'Home/styles.ts');
    const viewTsx = output(res, 'Home/HomeView.tsx');
    const controlsTsx = output(res, 'components/controls.tsx');

    // inline-flex -> flexDirection: 'row'
    expect(stylesTs).toContain("flexDirection: 'row'");
    // CSS grid columns -> 50% cells + negative half gap without leaking __gridColumns
    expect(stylesTs).not.toContain('__gridColumns');
    expect(stylesTs).toContain("width: '50%'");
    expect(stylesTs).toContain('marginHorizontal: rpx(-8)');
    expect(stylesTs).toContain('paddingHorizontal: rpx(8)');
    // fixed left: 50% + translateX(-50%) -> left: 0, right: 0 + variant right: 'auto'
    expect(stylesTs).toContain('left: 0');
    expect(stylesTs).toContain('right: 0');
    expect(stylesTs).toContain("right: 'auto'");

    // View wraps grid loop items in cell <View style={styles.product_grid_grid_cell}> inside row <View style={styles.product_grid_grid_row}>
    expect(viewTsx).toContain('styles.product_grid_grid_row');
    expect(viewTsx).toContain('styles.product_grid_grid_cell');

    // WxSwiper gives slide wrappers explicit slide dimensions
    expect(controlsTsx).toContain('useWindowDimensions');
    expect(controlsTsx).toContain('flattenSwiperChildren(children)');
  });

  it('handles this.data destructuring, width/height/styles data collisions, dynamic inline style, WxImage widthFix, mixed button children, and safe runtime adapters', async () => {
    const fs2 = new MemoryVirtualFileSystem({
      'app.json': '{"pages":["home"]}',
      'home.wxml': `
        <view style="{{boxStyle}}">
          <image src="{{banner}}" mode="widthFix" />
          <button bindtap="save"><image src="/i.png" />Save</button>
          <input maxlength="-1" value="{{width}}" />
        </view>
      `,
      'home.wxss': '.title { white-space: nowrap; text-overflow: ellipsis; }',
      'home.ts': `
        Page({
          data: { width: '10', height: 20, styles: 'ok', boxStyle: 'width:24px;height:24px;', banner: 'https://x.test/a.png', items: [] },
          save() {
            const { width, height } = this.data;
            this.setData({ width: String(width) + String(height) });
          },
        });
      `,
    });
    const res = await compileProject({ root: '.', fs: fs2 }, {});
    const indexTsx = output(res, 'Home/index.tsx');
    const hookTs = output(res, 'Home/useHome.ts');
    const viewTsx = output(res, 'Home/HomeView.tsx');
    const wxmlTs = output(res, 'runtime/wxml.ts');
    const controlsTsx = output(res, 'runtime/components/controls.tsx');

    // No duplicate identifier collision with data fields named width/height/styles
    expect(indexTsx).toContain('width: __layoutWidth');
    expect(indexTsx).toContain('const __styles = useMemo');
    // Page measures actual viewport height so 100vh fits inside native headers
    expect(indexTsx).toContain('__onViewportLayout');
    // Destructuring this.data automatically forces store mode
    expect(hookTs).toContain('useInstance');
    expect(hookTs).not.toContain('fieldsRef.current.data');
    // Dynamic inline style lowered via parseInlineStyle and widthFix via WxImage
    expect(viewTsx).toContain('parseInlineStyle(');
    expect(viewTsx).toContain('<WxImage');
    // maxlength="-1" omitted rather than emitting invalid string maxLength="-1"
    expect(viewTsx).not.toContain('maxLength="-1"');
    // Mixed button children wrap "Save" inside <Text>
    expect(viewTsx).toContain('<Text>Save</Text>');
    // WxmlEvent includes target and parseInlineStyle
    expect(wxmlTs).toContain('target:');
    expect(wxmlTs).toContain('export function parseInlineStyle');
    // WxImage handles widthFix aspect ratio
    expect(controlsTsx).toContain('export function WxImage');
  });
});
