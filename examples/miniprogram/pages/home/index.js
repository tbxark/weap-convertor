Page({
  data: {
    heading: 'Welcome',
    price: 2599,
    items: [
      { id: '1', label: 'Alpha', visible: true },
      { id: '2', label: 'Hidden', visible: false },
    ],
  },
  openDetail() {
    wx.navigateTo({ url: '/pages/detail/index?id=1' });
  },
});
