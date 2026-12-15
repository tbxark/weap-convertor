Component({
  properties: {
    title: { type: String, value: 'Counter' },
  },
  data: { count: 0 },
  methods: {
    increment() {
      this.setData({ count: this.data.count + 1 });
    },
  },
});
