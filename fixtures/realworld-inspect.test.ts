import { describe, expect, it } from 'vitest';
import { MemoryVirtualFileSystem } from '../packages/core/src/index.js';
import { compile, compileProject } from '../packages/compiler/src/index.js';

function decodeVlq(segment: string): number[] {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const values: number[] = [];
  let i = 0;
  while (i < segment.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont && i < segment.length) {
      const digit = chars.indexOf(segment[i++]!);
      cont = (digit & 32) !== 0;
      result |= (digit & 31) << shift;
      shift += 5;
    }
    const neg = (result & 1) !== 0;
    const val = result >> 1;
    values.push(neg ? -val : val);
  }
  return values;
}

describe('Real-World MiniProgram Patterns, SourceMaps & Tier 1 Flag', () => {
  it('emits valid V3 WXML->TSX source maps when emitSourceMaps is enabled', async () => {
    const res = await compile(
      {
        componentName: 'ArticleCard',
        filename: 'components/article/index.wxml',
        wxml: `<view class="card">\n  <text class="title">{{title}}</text>\n  <button bindtap="open">Read</button>\n</view>`,
        script: {
          path: 'components/article/index.js',
          content: `Component({ properties: { title: String }, methods: { open() {} } });`,
        },
        styles: [{ path: 'components/article/index.wxss', content: `.card { padding: 16rpx; }` }],
      },
      { migration: 'component', emitSourceMaps: true },
    );

    expect(res.status).toBe('success');
    const viewFile = res.files.find((f) => f.path.endsWith('ArticleCardView.tsx'));
    const mapFile = res.files.find((f) => f.path.endsWith('ArticleCardView.tsx.map'));
    expect(String(viewFile?.content)).toContain('//# sourceMappingURL=ArticleCardView.tsx.map');
    expect(mapFile).toBeDefined();

    const parsedMap = JSON.parse(String(mapFile?.content)) as {
      version: number;
      file: string;
      sources: string[];
      mappings: string;
    };
    expect(parsedMap.version).toBe(3);
    expect(parsedMap.file).toBe('ArticleCardView.tsx');
    expect(parsedMap.sources).toEqual(['components/article/index.wxml']);

    const mappedSrcLines = new Set<number>();
    let srcLine = 0;
    for (const line of parsedMap.mappings.split(';')) {
      if (!line) continue;
      for (const seg of line.split(',')) {
        const vals = decodeVlq(seg);
        if (vals.length >= 4) {
          srcLine += vals[2]!;
          mappedSrcLines.add(srcLine);
        }
      }
    }
    // WXML spans lines 0 (<view>), 1 (<text>), 2 (<button>)
    expect(mappedSrcLines.has(0)).toBe(true);
    expect(mappedSrcLines.has(1)).toBe(true);
    expect(mappedSrcLines.has(2)).toBe(true);
  });

  it('forwards React Navigation route.params to Page onLoad(options) and supports tier1: true option', async () => {
    const fs = new MemoryVirtualFileSystem({
      'app.json': JSON.stringify({
        pages: ['pages/home/index', 'pages/order/index'],
        tabBar: {
          list: [
            { pagePath: 'pages/home/index', text: 'Home' },
            { pagePath: 'pages/order/index', text: 'Orders' },
          ],
        },
      }),
      'pages/home/index.json': JSON.stringify({}),
      'pages/home/index.wxml': `<view>
        <slider min="1" max="10" value="{{rating}}" bindchange="onRate" />
        <button bindtap="goOrder">Order</button>
      </view>`,
      'pages/home/index.js': `Page({
        data: { rating: 5 },
        onRate(e) { this.setData({ rating: e.detail.value }); },
        goOrder() { wx.navigateTo({ url: '/pages/order/index?id=42' }); },
        saveLocal() { wx.setStorageSync('draft_rating', this.data.rating); }
      });`,
      'pages/order/index.json': JSON.stringify({}),
      'pages/order/index.wxml': `<view><text>Order {{orderId}}</text></view>`,
      'pages/order/index.js': `Page({
        data: { orderId: '' },
        onLoad(options) {
          this.setData({ orderId: options.id || 'none' });
        }
      });`,
    });

    const res = await compileProject(
      { root: 'shop-app', fs },
      { migration: 'project', mode: 'strict', profile: 'expo', tier1: true },
    );

    expect(res.diagnostics.filter((d) => d.blocking || d.severity === 'error')).toEqual([]);
    expect(res.status).toBe('success');
    expect(res.manifest.dependencies).toMatchObject({
      '@react-native-community/slider': '^4.5.0',
      'react-native-mmkv': '^3.2.0',
    });

    const orderTypes = String(
      res.files.find((f) => f.path.endsWith('PagesOrderIndex/types.ts'))?.content ?? '',
    );
    expect(orderTypes).toContain('route?: { params?: Record<string, string | undefined> }');

    const orderHook = String(
      res.files.find((f) => f.path.endsWith('PagesOrderIndex/usePagesOrderIndex.ts'))?.content ??
        '',
    );
    expect(orderHook).toContain('props?.route?.params ?? {}');
  });
});
