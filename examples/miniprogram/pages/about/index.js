Page({
  data: { note: '', enabled: true },
  onInput(e) {
    this.setData({ note: e.detail.value });
  },
  onToggle(e) {
    this.setData({ enabled: e.detail.value });
    wx.showToast({ title: 'Updated' });
  },
});
