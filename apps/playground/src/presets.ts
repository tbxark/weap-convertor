export interface SamplePreset {
  id: string;
  label: string;
  kind: 'component' | 'project';
  componentName: string;
  files: Record<string, string>;
}

export const PRESETS: SamplePreset[] = [
  {
    id: 'counter',
    label: 'Counter (Hooks + SCSS)',
    kind: 'component',
    componentName: 'Counter',
    files: {
      'index.json': JSON.stringify({ component: true }, null, 2),
      'index.wxml': `<view class="container">
  <text class="title">{{title}}: {{count}}</text>
  <button class="button" bindtap="increment">+1</button>
</view>`,
      'index.js': `Component({
  properties: {
    title: { type: String, value: 'Counter' },
  },
  data: { count: 0 },
  methods: {
    increment() {
      this.setData({ count: this.data.count + 1 });
    },
  },
});`,
      'index.scss': `$primary: #1677ff;
.container {
  padding: 24rpx;
  .title { font-size: 32rpx; font-weight: 600; }
  .button { background-color: $primary; border-radius: 12rpx; }
}`,
    },
  },
  {
    id: 'store-sync',
    label: 'Store (Sync Read + API)',
    kind: 'component',
    componentName: 'OrderBox',
    files: {
      'index.json': JSON.stringify({ component: true }, null, 2),
      'index.wxml': `<view class="card">
  <text class="status">{{status}}</text>
  <button class="btn" bindtap="submit">Submit Order</button>
</view>`,
      'index.js': `Component({
  data: { status: 'idle', total: 0 },
  observers: {
    total(val) {
      if (val > 0) this.setData({ status: 'ready' });
    }
  },
  methods: {
    submit() {
      this.setData({ total: this.data.total + 100 });
      console.log('sync read:', this.data.total);
      wx.showToast({ title: 'Submitted' });
    },
  },
});`,
      'index.wxss': `.card { padding: 24rpx; background-color: #ffffff; }
.status { font-size: 28rpx; color: #333333; }
.btn { margin-top: 16rpx; padding: 16rpx; background-color: #1677ff; border-radius: 8rpx; }`,
    },
  },
  {
    id: 'project',
    label: 'Multi-Page Project + WXS',
    kind: 'project',
    componentName: 'shop-app',
    files: {
      'app.json': JSON.stringify(
        {
          pages: ['pages/home/index', 'pages/detail/index'],
          tabBar: {
            list: [
              { pagePath: 'pages/home/index', text: 'Home' },
              { pagePath: 'pages/detail/index', text: 'Detail' },
            ],
          },
          window: { navigationBarTitleText: 'Shop' },
        },
        null,
        2,
      ),
      'pages/home/index.wxml': `<wxs module="fmt" src="../../wxs/fmt.wxs" />
<view class="page">
  <text class="heading">{{fmt.formatPrice(price)}}</text>
  <button bindtap="openDetail">View Detail</button>
</view>`,
      'pages/home/index.js': `Page({
  data: { price: 1990 },
  openDetail() {
    wx.navigateTo({ url: '/pages/detail/index?id=42' });
  }
});`,
      'pages/home/index.wxss': `.page { padding: 32rpx; } .heading { font-size: 36rpx; font-weight: 700; }`,
      'pages/detail/index.wxml': `<view class="detail"><text>Product Detail</text></view>`,
      'pages/detail/index.js': `Page({});`,
      'pages/detail/index.wxss': `.detail { padding: 24rpx; }`,
      'wxs/fmt.wxs': `function formatPrice(cents) { return (cents / 100).toFixed(2); }
module.exports = { formatPrice: formatPrice };`,
    },
  },
];
