import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { MemoryVirtualFileSystem } from '../packages/core/src/index.js';
import { compile, compileProject } from '../packages/compiler/src/index.js';

describe('Benchmark and Performance Gates (M6.2)', () => {
  it('achieves deterministic coverage on a realistic multi-feature MiniProgram benchmark', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({
        pages: ['pages/feed/index', 'pages/profile/index'],
        subPackages: [{ root: 'subpkg', pages: ['detail/index'] }],
        tabBar: {
          list: [
            { pagePath: 'pages/feed/index', text: 'Feed' },
            { pagePath: 'pages/profile/index', text: 'Profile' },
          ],
        },
        window: { navigationBarTitleText: 'BenchShop' },
      }),
      'app.wxss': `.muted { color: #8c8c8c; font-size: 24rpx; }`,
      'behaviors/selectable.js': `module.exports = Behavior({
        properties: { selected: { type: Boolean, value: false } },
        data: { meta: { source: 'behavior' } },
      });`,
      'wxs/price.wxs': `function yuan(cents) { return (cents / 100).toFixed(2); } module.exports = { yuan: yuan };`,
      'components/sku-card/index.json': JSON.stringify({ component: true }),
      'components/sku-card/index.wxml': `<view class="card custom-class" bindtap="onSelect">
        <text>{{title}}</text>
        <progress percent="{{stockPct}}" show-info="true" />
      </view>`,
      'components/sku-card/index.wxss': `:host { margin-bottom: 16rpx; } .card { padding: 20rpx; background-color: #ffffff; }`,
      'components/sku-card/index.js': `const selectable = require('../../behaviors/selectable');
      Component({
        behaviors: [selectable],
        externalClasses: ['custom-class'],
        options: { pureDataPattern: /^_/ },
        properties: { title: String, stockPct: { type: Number, value: 80 } },
        data: { _traceId: 't1', meta: { local: true } },
        methods: {
          onSelect() {
            this.triggerEvent('select', { selected: this.data.selected });
          }
        }
      });`,
      'pages/feed/index.json': JSON.stringify({
        usingComponents: { 'sku-card': '../../components/sku-card/index' },
      }),
      'pages/feed/index.wxml': `<wxs module="price" src="../../wxs/price.wxs" />
      <view class="feed">
        <input model:value="{{ keyword }}" placeholder="Search" />
        <sku-card wx:for="{{ items }}" wx:key="id" title="{{item.name}}" stockPct="{{item.pct}}" custom-class="card-gap" bindselect="onPick" />
        <text class="muted">Total: {{price.yuan(totalCents)}}</text>
      </view>`,
      'pages/feed/index.wxss': `.feed { padding: 24rpx; } .card-gap { border-radius: 12rpx; }`,
      'pages/feed/index.js': `Page({
        data: { keyword: '', totalCents: 1990, items: [{ id: '1', name: 'Tea', pct: 90 }] },
        onLoad() {
          wx.request({ url: 'https://api.example.com/feed' });
        },
        onPick() {}
      });`,
      'pages/profile/index.json': JSON.stringify({}),
      'pages/profile/index.wxml': `<view>
        <rich-text nodes="{{bio}}" />
        <button bindtap="uploadAvatar">Upload</button>
      </view>`,
      'pages/profile/index.js': `Page({
        data: { bio: [{ name: 'p', children: [{ type: 'text', text: 'Member' }] }] },
        uploadAvatar() {
          wx.uploadFile({ url: 'https://api.example.com/avatar', filePath: '/tmp/a.jpg', name: 'avatar' });
        }
      });`,
      'subpkg/detail/index.json': JSON.stringify({}),
      'subpkg/detail/index.wxml': `<view><radio-group bindchange="onRate"><radio value="5" checked>5 Stars</radio></radio-group></view>`,
      'subpkg/detail/index.js': `Page({ onRate() {} });`,
    });

    const res = await compileProject(
      { root: 'bench-shop', fs },
      { migration: 'project', mode: 'strict', profile: 'expo' },
    );
    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.manifest.routes).toHaveLength(3);
    expect(res.manifest.coverage.template.supported).toBeGreaterThanOrEqual(10);
    expect(res.manifest.coverage.api.supported).toBe(2);
    expect(res.manifest.coverage.wxs.supported).toBe(1);
  });

  it('meets compiler performance targets: single component warm < 200ms and 100-component project < 10s', async () => {
    const sampleComp = {
      componentName: 'PerfCard',
      filename: 'components/perf-card/index.wxml',
      wxml: `<view class="box"><text class="title">{{title}} - {{count}}</text><button bindtap="inc">+1</button></view>`,
      script: {
        path: 'components/perf-card/index.js',
        content: `Component({ properties: { title: String }, data: { count: 0 }, methods: { inc() { this.setData({ count: this.data.count + 1 }); } } });`,
      },
      styles: [
        {
          path: 'components/perf-card/index.wxss',
          content: `.box { padding: 24rpx; } .title { font-size: 32rpx; color: #222222; }`,
        },
      ],
      json: { path: 'components/perf-card/index.json', content: '{"component": true}' },
    };

    // Warm-up call (ensures Prettier/Babel/PostCSS modules are loaded)
    await compile(sampleComp, { migration: 'component', mode: 'strict' });

    const singleStart = performance.now();
    const singleRes = await compile(sampleComp, { migration: 'component', mode: 'strict' });
    const singleElapsed = performance.now() - singleStart;
    expect(singleRes.status).toBe('success');
    expect(singleElapsed).toBeLessThan(200);

    // 100-component project compile (< 10s)
    const files: Record<string, string> = {};
    const pages: string[] = [];
    const usingComponents: Record<string, string> = {};

    for (let i = 0; i < 99; i++) {
      const dir = `components/item-${i}`;
      usingComponents[`item-${i}`] = `/${dir}/index`;
      files[`${dir}/index.json`] = '{"component": true}';
      files[`${dir}/index.wxml`] = `<view class="c"><text>{{label}} #${i}</text></view>`;
      files[`${dir}/index.wxss`] = `.c { padding: 12rpx; }`;
      files[`${dir}/index.js`] =
        `Component({ properties: { label: { type: String, value: 'Item' } } });`;
    }

    pages.push('pages/main/index');
    files['app.json'] = JSON.stringify({ pages });
    files['pages/main/index.json'] = JSON.stringify({ usingComponents });
    files['pages/main/index.wxml'] =
      `<view>${Array.from({ length: 99 }, (_, i) => `<item-${i} label="Row" />`).join('')}</view>`;
    files['pages/main/index.js'] = 'Page({});';

    const projectStart = performance.now();
    const projectRes = await compileProject(
      { root: 'perf-100', fs: new MemoryVirtualFileSystem(files) },
      { migration: 'project', mode: 'strict', profile: 'expo' },
    );
    const projectElapsed = performance.now() - projectStart;

    expect(projectRes.status).toBe('success');
    expect(projectElapsed).toBeLessThan(10000);
  });
});
