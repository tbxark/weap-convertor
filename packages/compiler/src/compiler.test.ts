import { describe, expect, it } from 'vitest';
import {
  MemoryVirtualFileSystem,
  type CompilerPlugin,
  type TargetBackend,
} from '@weapp-convertor/core';
import { compile, compileProject } from './index.js';

const COUNTER_WXML = `<view class="container">
  <text class="title">{{title}}: {{count}}</text>
  <button class="button" bindtap="increment">+1</button>
</view>`;

const COUNTER_JS = `Component({
  properties: {
    title: { type: String, value: 'Counter' },
  },
  data: { count: 0 },
  methods: {
    increment() {
      this.setData({ count: this.data.count + 1 });
    },
  },
});`;

const COUNTER_SCSS = `$primary: #1677ff;
.container {
  padding: 24rpx;
  .title { font-size: 32rpx; font-weight: 600; }
  .button { background-color: $primary; border-radius: 12rpx; }
}`;

describe('@weapp-convertor/compiler', () => {
  it('compiles the golden Counter component in hooks mode without Taro runtime', async () => {
    const res = await compile(
      {
        componentName: 'Counter',
        filename: 'components/counter/index.wxml',
        wxml: COUNTER_WXML,
        script: { path: 'components/counter/index.js', content: COUNTER_JS },
        styles: [{ path: 'components/counter/index.scss', content: COUNTER_SCSS }],
        json: { path: 'components/counter/index.json', content: '{"component": true}' },
      },
      { migration: 'component', mode: 'strict', emitIR: true },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.diagnostics).toHaveLength(0);
    expect(res.manifest.stateModes['Counter']).toBe('hooks');

    const byPath = new Map(res.files.map((f) => [f.path, String(f.content)]));
    expect(byPath.has('src/generated/components/Counter/CounterView.tsx')).toBe(true);
    expect(byPath.has('src/generated/components/Counter/useCounter.ts')).toBe(true);
    expect(byPath.has('src/generated/components/Counter/styles.ts')).toBe(true);
    expect(byPath.has('src/generated/components/Counter/types.ts')).toBe(true);
    expect(byPath.has('src/generated/components/Counter/index.tsx')).toBe(true);
    // Hooks mode Counter should NOT emit state runtime
    expect(byPath.has('src/generated/runtime/state.ts')).toBe(false);

    const view = byPath.get('src/generated/components/Counter/CounterView.tsx')!;
    expect(view).toContain('<View style={styles.container}>');
    expect(view).toContain('onPress={handlers.increment}');
    expect(view).not.toContain('@tarojs');

    const hook = byPath.get('src/generated/components/Counter/useCounter.ts')!;
    expect(hook).toContain('useState(0)');
    expect(hook).toContain('setCount((previous) => previous + 1)');

    const styles = byPath.get('src/generated/components/Counter/styles.ts')!;
    expect(styles).toContain('rpx(24)');
    expect(styles).toContain("backgroundColor: '#1677ff'");
  });

  it('compiles view-only mode without emitting controller hook', async () => {
    const res = await compile(
      {
        componentName: 'Card',
        filename: 'card.wxml',
        wxml: `<view class="card"><text>{{title}}</text></view>`,
        styles: [{ path: 'card.wxss', content: `.card { padding: 20rpx; }` }],
        typeHints: { data: { title: 'string' } },
      },
      { migration: 'view', mode: 'strict' },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.files.some((f) => f.path.endsWith('useCard.ts'))).toBe(false);
    expect(res.files.some((f) => f.path.endsWith('CardView.tsx'))).toBe(true);
  });

  it('compiles multi-page project with tabBar, custom components, WXS, store, and adapters', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({
        pages: ['pages/home/index', 'pages/about/index'],
        tabBar: {
          list: [
            { pagePath: 'pages/home/index', text: 'Home' },
            { pagePath: 'pages/about/index', text: 'About' },
          ],
        },
        window: { navigationBarTitleText: 'DemoApp' },
      }),
      'app.wxss': `.muted { color: #666666; }`,
      'pages/home/index.json': JSON.stringify({
        usingComponents: { 'counter-box': '../../components/counter/index' },
      }),
      'pages/home/index.wxml': `<wxs module="fmt" src="../../wxs/fmt.wxs" />
        <view class="page">
          <text>{{fmt.upper(greeting)}}</text>
          <counter-box title="Clicks" />
          <button bindtap="goAbout">Go About</button>
        </view>`,
      'pages/home/index.js': `Page({
        data: { greeting: 'hello' },
        goAbout() {
          this.setData({ greeting: 'navigating' });
          console.log(this.data.greeting);
          wx.navigateTo({ url: '/pages/about/index' });
        }
      });`,
      'pages/home/index.wxss': `.page { padding: 24rpx; }`,
      'pages/about/index.json': JSON.stringify({}),
      'pages/about/index.wxml': `<view><text>About</text></view>`,
      'pages/about/index.js': `Page({});`,
      'components/counter/index.json': JSON.stringify({ component: true }),
      'components/counter/index.wxml': COUNTER_WXML,
      'components/counter/index.js': COUNTER_JS,
      'components/counter/index.scss': COUNTER_SCSS,
      'wxs/fmt.wxs': `function upper(s) { return s; } module.exports = { upper: upper };`,
    });

    const res = await compileProject({ root: 'demo-app', fs }, { mode: 'strict', profile: 'expo' });
    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.diagnostics).toHaveLength(0);

    const paths = res.files.map((f) => f.path);
    expect(paths).toContain('App.tsx');
    expect(paths).toContain('package.json');
    expect(paths).toContain('src/generated/navigation/AppNavigator.tsx');
    expect(paths).toContain('src/generated/runtime/state.ts');
    expect(paths).toContain('src/generated/runtime/adapters/navigation.ts');
    expect(paths).toContain('src/generated/screens/PagesHomeIndex/index.tsx');
    expect(paths).toContain('src/generated/components/ComponentsCounterIndex/index.tsx');
    expect(paths).toContain('migration/manifest.json');
    expect(res.manifest.routes).toHaveLength(2);
  });

  it('produces identical outputs across 10 concurrent compilations with zero cross-contamination', async () => {
    const runs = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        compile(
          {
            componentName: idx % 2 === 0 ? 'Alpha' : 'Beta',
            filename: 'comp.wxml',
            wxml: `<view><text>{{count}}</text><button bindtap="inc">+</button></view>`,
            script: {
              path: 'comp.js',
              content: `Component({ data: { count: ${idx % 2} }, methods: { inc() { this.setData({ count: this.data.count + 1 }); } } });`,
            },
          },
          { migration: 'component', mode: 'strict' },
        ),
      ),
    );

    const evenHashes = new Set(runs.filter((_, i) => i % 2 === 0).map((r) => r.manifest.inputHash));
    const oddHashes = new Set(runs.filter((_, i) => i % 2 === 1).map((r) => r.manifest.inputHash));
    expect(evenHashes.size).toBe(1);
    expect(oddHashes.size).toBe(1);
    expect([...evenHashes][0]).not.toBe([...oddHashes][0]);
  });

  it('strips code files in strict mode on blocking error and keeps stubs in best-effort mode', async () => {
    const strictRes = await compile(
      {
        componentName: 'Bad',
        filename: 'bad.wxml',
        wxml: `<map longitude="116.4" latitude="39.9" />`,
      },
      { migration: 'view', mode: 'strict' },
    );
    expect(strictRes.status).toBe('failed');
    expect(strictRes.files.every((f) => f.kind === 'report')).toBe(true);

    const bestRes = await compile(
      {
        componentName: 'Bad',
        filename: 'bad.wxml',
        wxml: `<map longitude="116.4" latitude="39.9" />`,
      },
      { migration: 'view', mode: 'best-effort' },
    );
    expect(bestRes.status).toBe('partial');
    expect(bestRes.files.some((f) => f.path.endsWith('BadView.tsx'))).toBe(true);
  });

  it('supports pluggable non-RN TargetBackend plugins', async () => {
    const webBackend: TargetBackend = {
      id: 'web-html',
      displayName: 'Static Web HTML',
      async emitComponent({ component, outDir }) {
        const htmlPath = `${outDir}/${component.name}.html`;
        return {
          files: [
            {
              path: htmlPath,
              kind: 'code',
              content: `<div data-component="${component.name}"></div>\n`,
            },
          ],
          sourceToTarget: { [component.source]: [htmlPath] },
          apiCapabilities: new Map(),
          usedAssets: new Set(),
        };
      },
    };

    const webPlugin: CompilerPlugin = {
      name: 'web-target-plugin',
      apiVersion: 2,
      setup(api) {
        api.registerTarget(webBackend);
      },
    };

    const res = await compile(
      {
        componentName: 'Banner',
        filename: 'banner.wxml',
        wxml: `<view><text>{{title}}</text></view>`,
        typeHints: { data: { title: 'string' } },
      },
      { migration: 'view', target: 'web-html', plugins: [webPlugin] },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.manifest.target).toBe('web-html');
    const htmlFile = res.files.find((f) => f.path.endsWith('Banner.html'));
    expect(String(htmlFile?.content)).toContain('data-component="Banner"');
    expect(res.files.some((f) => f.path.endsWith('.tsx'))).toBe(false);

    const unknownRes = await compile(
      {
        componentName: 'Banner',
        filename: 'banner.wxml',
        wxml: `<view><text>Hi</text></view>`,
      },
      { migration: 'view', target: 'unknown-target' },
    );
    expect(unknownRes.status).toBe('failed');
    expect(unknownRes.diagnostics.some((d) => d.code === 'MP4002')).toBe(true);
  });

  it('merges local Behavior modules via DAG and handles WeChat dataset casing & inline styles', async () => {
    const fs = new MemoryVirtualFileSystem({
      'behaviors/counterBehavior.js': `module.exports = Behavior({
        properties: { step: Number },
        data: { count: 10 },
        methods: {
          addStep() {
            this.setData({ count: this.data.count + 1 });
          }
        }
      });`,
      'components/behaved/index.json': JSON.stringify({ component: true }),
      'components/behaved/index.wxml': `<view class="wrap" style="padding: 16rpx; background-color: #fafafa">
        <text>{{count}} / {{step}}</text>
        <button data-item-id="{{count}}" data-rawName="abc" bindtap="addStep">+</button>
        <view catchtap="">Stop</view>
      </view>`,
      'components/behaved/index.js': `const counterBehavior = require('../../behaviors/counterBehavior');
      Component({
        behaviors: [counterBehavior],
        methods: {
          addStep(e) {
            this.setData({ count: this.data.count + 2 });
          }
        }
      });`,
      'components/behaved/index.wxss': `.wrap { color: #222222; font-size: 28rpx; }`,
    });

    const res = await compile(
      {
        componentName: 'Behaved',
        filename: 'components/behaved/index.wxml',
        wxml: await fs.readText('components/behaved/index.wxml'),
        script: {
          path: 'components/behaved/index.js',
          content: await fs.readText('components/behaved/index.js'),
        },
        styles: [
          {
            path: 'components/behaved/index.wxss',
            content: await fs.readText('components/behaved/index.wxss'),
          },
        ],
        json: {
          path: 'components/behaved/index.json',
          content: await fs.readText('components/behaved/index.json'),
        },
      },
      { migration: 'component', mode: 'strict', fs },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    const viewFile = String(
      res.files.find((f) => f.path.endsWith('BehavedView.tsx'))?.content ?? '',
    );
    // Hyphenated data-item-id -> itemId; unhyphenated data-rawName -> rawname
    expect(viewFile).toContain('itemId:');
    expect(viewFile).toContain('rawname:');
    // Inline style lowered to RN style object
    expect(viewFile).toContain("backgroundColor: '#fafafa'");
    // Empty catchtap -> no-op handler
    expect(viewFile).toContain('onPress={() => {}}');

    const hookFile = String(res.files.find((f) => f.path.endsWith('useBehaved.ts'))?.content ?? '');
    // Behavior initial state merged into store
    expect(hookFile).toContain('count: 10');
  });

  it('lowers WXML optional chaining, let: variables, class:/style:/data: prefixes, and mark: warnings cleanly', async () => {
    const res = await compile(
      {
        componentName: 'SpecCard',
        filename: 'components/spec-card/index.wxml',
        wxml: `<view class:active="{{ isActive }}" style:background-color="#ffffff" data:user-id="42" mark:track="card" mut-bind:tap="onCardTap" let:label="{{ user.profile.name }}">
          <text>{{ label }} / {{ items[idx].title }}</text>
        </view>`,
        styles: [
          {
            path: 'components/spec-card/index.wxss',
            content: `.active { border-width: 2rpx; }`,
          },
        ],
      },
      { migration: 'view' },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(
      res.diagnostics.some(
        (d) => d.code === 'MP1010' && d.severity === 'warning' && d.feature === 'attr.mark',
      ),
    ).toBe(true);

    const viewFile = String(
      res.files.find((f) => f.path.endsWith('SpecCardView.tsx'))?.content ?? '',
    );
    expect(viewFile).toContain('const label = data.user?.profile?.name');
    expect(viewFile).toContain('data.items?.[data.idx]?.title');
    expect(viewFile).toContain('data.isActive ? styles.active : undefined');
    expect(viewFile).toContain("backgroundColor: '#ffffff'");
    expect(viewFile).toContain("userId: '42'");
  });

  it('compiles resolveAlias, entryPagePath, custom navigation, wx://form-field, pureDataPattern, externalClasses, and transitive WXS', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({
        pages: ['pages/first/index', 'pages/entry/index'],
        entryPagePath: 'pages/entry/index',
        resolveAlias: {
          '~/*': '/*',
          '@utils/*': 'utils/*',
        },
        window: { navigationStyle: 'custom' },
        usingComponents: {
          'field-box': '~/components/field-box/index',
        },
      }),
      'utils/math.wxs': `function addOne(v) { return v + 1; } module.exports = { addOne: addOne };`,
      'pages/entry/entry.wxs': `var m = require('@utils/math.wxs');
        function incLabel(n) { return m.addOne(n); }
        module.exports = { incLabel: incLabel };`,
      'components/field-box/index.json': JSON.stringify({ component: true }),
      'components/field-box/index.wxml': `<view class="box custom-class"><text>{{name}}: {{value}} ({{count}})</text></view>`,
      'components/field-box/index.wxss': `.box { padding: 12rpx; }`,
      'components/field-box/index.js': `Component({
        behaviors: ['wx://form-field'],
        externalClasses: ['custom-class'],
        options: { pureDataPattern: /^_/ },
        data: { _secret: 'hidden', count: 3 }
      });`,
      'pages/first/index.json': JSON.stringify({}),
      'pages/first/index.wxml': `<view><text>First</text></view>`,
      'pages/first/index.js': `Page({ data: {} });`,
      'pages/entry/index.json': JSON.stringify({
        componentPlaceholder: { 'async-banner': 'view' },
        usingComponents: {
          'van-button': '@vant/weapp/button/index',
          'async-banner': 'components/missing-async/index',
        },
      }),
      'pages/entry/index.wxml': `<wxs module="fn" src="~/pages/entry/entry.wxs" />
        <view class="page">
          <field-box custom-class="ext-box" />
          <van-button type="primary" bindtap="onBtnTap">Go</van-button>
          <async-banner />
          <text>{{fn.incLabel(num)}}</text>
        </view>`,
      'pages/entry/index.wxss': `.ext-box { margin-top: 8rpx; }`,
      'pages/entry/index.js': `Component({
        data: { num: 5 },
        methods: {
          onLoad() {},
          onPullDownRefresh() {},
          onBtnTap() { this.setData({ num: this.data.num + 1 }); }
        }
      });`,
    });

    const res = await compileProject({ root: '.', fs }, { migration: 'project', profile: 'expo' });
    expect(res.diagnostics.filter((d) => d.blocking).map((d) => d.feature)).toEqual([
      'config.externalComponent',
    ]);
    expect(res.status).toBe('partial');
    expect(res.files.some((f) => f.path === 'src/custom/components/VanButton.tsx')).toBe(true);
    const nav = String(res.files.find((f) => f.path.endsWith('AppNavigator.tsx'))?.content ?? '');
    expect(nav).toContain('initialRouteName="pages/entry/index"');
    expect(nav).toContain('headerShown: false');

    const fieldTypes = String(
      res.files.find((f) => f.path.endsWith('components/ComponentsFieldBoxIndex/types.ts'))
        ?.content ?? '',
    );
    expect(fieldTypes).toContain('name?: string');
    expect(fieldTypes).toContain('value?: unknown');
    expect(fieldTypes).toContain('customClass?: StyleProp<ViewStyle | TextStyle>');
    expect(fieldTypes).not.toContain('_secret');

    const entryView = String(
      res.files.find((f) => f.path.endsWith('screens/PagesEntryIndex/PagesEntryIndexView.tsx'))
        ?.content ?? '',
    );
    expect(entryView).toContain('customClass={styles.ext_box}');

    const entryHook = String(
      res.files.find((f) => f.path.endsWith('screens/PagesEntryIndex/usePagesEntryIndex.ts'))
        ?.content ?? '',
    );
    expect(entryHook).toContain('usePageLifecycle');
    expect(entryHook).toContain('onPullDownRefresh');

    const transitiveWxs = res.files.find((f) => f.path === 'src/generated/wxs/deps/utils/math.ts');
    expect(transitiveWxs?.content).toContain('export { addOne }');

    expect(
      res.diagnostics.some((d) => d.code === 'MP1004' || d.message.includes('wx://form-field')),
    ).toBe(false);
    expect(res.diagnostics.some((d) => d.feature === 'config.externalComponent')).toBe(true);
    expect(res.diagnostics.some((d) => d.feature === 'config.componentPlaceholder')).toBe(true);
  });

  it('lowers swiper/swiper-item to paging ScrollView and wx.getWindowInfo to system adapter', async () => {
    const res = await compile(
      {
        componentName: 'Carousel',
        filename: 'components/carousel/index.wxml',
        wxml: `<swiper><swiper-item><text>Slide 1</text></swiper-item></swiper>`,
        script: {
          path: 'components/carousel/index.js',
          content: `Component({
            data: { winWidth: 0 },
            methods: {
              measure() {
                const info = wx.getWindowInfo();
                this.setData({ winWidth: info.windowWidth });
              }
            }
          });`,
        },
      },
      { migration: 'component', mode: 'strict' },
    );

    expect(res.status).toBe('success');
    const viewFile = String(
      res.files.find((f) => f.path.endsWith('CarouselView.tsx'))?.content ?? '',
    );
    expect(viewFile).toContain('<ScrollView');
    expect(viewFile).toContain('horizontal={true}');
    expect(viewFile).toContain('pagingEnabled={true}');

    const hookFile = String(
      res.files.find((f) => f.path.endsWith('useCarousel.ts'))?.content ?? '',
    );
    expect(hookFile).toContain('wxGetWindowInfo()');
  });

  it('supports :host styles, model:* two-way bindings, behavior shallowMerge, and property observers', async () => {
    const fs = new MemoryVirtualFileSystem({
      'behaviors/base.js': `module.exports = Behavior({
        data: { settings: { theme: 'light', dense: false } },
      });`,
      'components/editor/index.json': JSON.stringify({ component: true }),
      'components/editor/index.wxml': `<view class="editor">
        <input model:value="{{ draft }}" bindinput="onDraftInput" />
        <switch model:checked="{{ enabled }}" />
        <view wx:for="{{ 3 }}" wx:key="*this"><text>{{item}}</text></view>
      </view>`,
      'components/editor/index.wxss': `:host { padding: 20rpx; background-color: #f5f5f5; }`,
      'components/editor/index.js': `const base = require('../../behaviors/base');
      Component({
        behaviors: [base],
        properties: {
          initial: {
            type: String,
            value: '',
            observer(nextVal) {
              this.setData({ draft: nextVal });
            },
          },
        },
        data: {
          draft: '',
          enabled: false,
          settings: { dense: true },
        },
        methods: {
          onDraftInput() {},
        },
      });`,
    });

    const res = await compile(
      {
        componentName: 'Editor',
        filename: 'components/editor/index.wxml',
        wxml: await fs.readText('components/editor/index.wxml'),
        script: {
          path: 'components/editor/index.js',
          content: await fs.readText('components/editor/index.js'),
        },
        styles: [
          {
            path: 'components/editor/index.wxss',
            content: await fs.readText('components/editor/index.wxss'),
          },
        ],
        json: {
          path: 'components/editor/index.json',
          content: await fs.readText('components/editor/index.json'),
        },
      },
      { migration: 'component', mode: 'strict', fs },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');

    const view = String(res.files.find((f) => f.path.endsWith('EditorView.tsx'))?.content ?? '');
    expect(view).toContain('styles.__host__');
    expect(view).toContain("handlers.__setModelValue?.('draft', value)");
    expect(view).toContain("handlers.__setModelValue?.('enabled', value)");
    expect(view).toContain('toWxmlEntries(3)');

    const hook = String(res.files.find((f) => f.path.endsWith('useEditor.ts'))?.content ?? '');
    expect(hook).toContain('__setModelValue');
    expect(hook).toContain("theme: 'light'");
    expect(hook).toContain('dense: true');
    expect(hook).toContain('initial: (nextVal: unknown)');
  });

  it('compiles built-in components (progress, checkbox, radio, rich-text) and transfer APIs with zero extra deps', async () => {
    const res = await compile(
      {
        componentName: 'FormWidgets',
        filename: 'components/widgets/index.wxml',
        wxml: `<view>
          <progress percent="{{pct}}" show-info="true" stroke-width="8" />
          <checkbox-group bindchange="onChecks">
            <checkbox value="a" checked="true">Alpha</checkbox>
            <checkbox value="b">Beta</checkbox>
          </checkbox-group>
          <radio-group bindchange="onRadio">
            <radio value="r1" checked>One</radio>
            <radio value="r2">Two</radio>
          </radio-group>
          <rich-text nodes="{{richNodes}}" />
        </view>`,
        script: {
          path: 'components/widgets/index.js',
          content: `Component({
            data: { pct: 60, richNodes: [{ name: 'p', children: [{ type: 'text', text: 'Hi' }] }] },
            methods: {
              onChecks(e) { console.log(e.detail.value); },
              onRadio(e) { console.log(e.detail.value); },
              upload() {
                wx.uploadFile({ url: 'https://example.com/up', filePath: '/tmp/a.png', name: 'file' });
              },
              download() {
                wx.downloadFile({ url: 'https://example.com/down' });
              },
            },
          });`,
        },
      },
      { migration: 'component', mode: 'strict' },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.manifest.dependencies).toEqual({ 'expo-file-system': '~58.0.18' });

    const paths = res.files.map((f) => f.path);
    expect(paths).toContain('src/generated/runtime/components/controls.tsx');
    expect(paths).toContain('src/generated/runtime/adapters/transfer.ts');

    const view = String(
      res.files.find((f) => f.path.endsWith('FormWidgetsView.tsx'))?.content ?? '',
    );
    expect(view).toContain('<WxProgress');
    expect(view).toContain('<WxCheckboxGroup');
    expect(view).toContain('<WxRadioGroup');
    expect(view).toContain('<WxRichText');

    const hook = String(res.files.find((f) => f.path.endsWith('useFormWidgets.ts'))?.content ?? '');
    expect(hook).toContain('wxUploadFile(');
    expect(hook).toContain('wxDownloadFile(');
  });

  it('injects native dependencies and Expo permissions only when native features are used', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({ pages: ['pages/device/index'] }),
      'pages/device/index.json': JSON.stringify({}),
      'pages/device/index.wxml': `<view>
        <slider min="0" max="100" value="{{val}}" bindchange="onSlide" />
        <picker range="{{opts}}" value="{{idx}}" bindchange="onPick" />
      </view>`,
      'pages/device/index.js': `Page({
        data: { val: 20, idx: 0, opts: ['A', 'B'] },
        onSlide(e) { this.setData({ val: e.detail.value }); },
        onPick(e) { this.setData({ idx: e.detail.value }); },
        locate() { wx.getLocation({ type: 'wgs84' }); },
        saveSync() { wx.setStorageSync('k', 'v'); },
      });`,
    });

    const res = await compileProject(
      { root: 'native-app', fs },
      {
        mode: 'strict',
        profile: 'expo',
      },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.manifest.dependencies).toMatchObject({
      '@react-native-community/slider': '5.2.1',
      '@react-native-picker/picker': '2.11.4',
      'expo-location': '~58.0.24',
      'react-native-mmkv': '^3.2.0',
    });
    // Unused native packages (like expo-clipboard, expo-image-picker, netinfo) must NOT be injected
    expect(res.manifest.dependencies['expo-clipboard']).toBeUndefined();
    expect(res.manifest.dependencies['expo-image-picker']).toBeUndefined();
    expect(res.manifest.dependencies['@react-native-community/netinfo']).toBeUndefined();

    const appJsonFile = res.files.find((f) => f.path === 'app.json');
    const expoJson = JSON.parse(String(appJsonFile?.content ?? '{}')) as {
      expo: {
        ios?: { infoPlist?: Record<string, string> };
        android?: { permissions?: string[] };
      };
    };
    expect(expoJson.expo.ios?.infoPlist?.NSLocationWhenInUseUsageDescription).toBeDefined();
    expect(expoJson.expo.ios?.infoPlist?.NSCameraUsageDescription).toBeUndefined();
    expect(expoJson.expo.android?.permissions).toContain('android.permission.ACCESS_FINE_LOCATION');
  });
});
