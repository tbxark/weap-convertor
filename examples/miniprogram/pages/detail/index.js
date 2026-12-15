Page({
  data: { status: 'init' },
  refresh() {
    this.setData({ status: 'loaded' });
    console.log(this.data.status);
  },
});
