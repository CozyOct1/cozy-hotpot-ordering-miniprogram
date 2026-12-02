const customer = require('../../utils/customer-bill');

Page({
    data: {
        loading: true,
        connectionError: '',
        billId: '',
        open: false,
        pots: [],
        fees: [],
        batches: [],
    },

    onLoad(query) {
        const context = customer.routeContext(query, false);
        this._conn = customer.connect(this, context);
        this.setData({ tableCode: context.tableCode });
        if (!context.tableCode) this.setData({ loading: false });
    },

    onShow() { this._conn.start(); },
    onHide() { this._conn.stop(); },
    onUnload() { this._conn.destroy(); },

    onPullDownRefresh() {
        this._conn.refresh().finally(() => wx.stopPullDownRefresh());
    },

    onBillView(result) {
        const view = customer.billView(result.table, result.bill, this.data.tableCode);
        const { billId, tableName, persons, status, statusText, open, totalText, receivedText, fees, pots, batches } = view;
        this.setData({ billId, tableName, persons, status, statusText, open, totalText, receivedText, fees, pots, batches, loading: false, connectionError: '' });
    },

    onBillError(message) { this.setData({ loading: false, connectionError: message }); },
    retry() {
        this.setData({ loading: !this.data.billId, connectionError: '' });
        this._conn.start();
    },

    goMenu() {
        const { tableCode, billId } = this.data;
        const pages = getCurrentPages();
        const previous = pages[pages.length - 2];
        if (previous && previous.route === 'pages/index/index' && previous.data.billId === billId) {
            wx.navigateBack();
            return;
        }
        wx.reLaunch({ url: customer.route('index', tableCode, billId) });
    },

    scanAgain: customer.scanAgain,
});
