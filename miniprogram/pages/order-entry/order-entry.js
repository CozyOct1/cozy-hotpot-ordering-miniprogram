const customer = require('../../utils/customer-bill');

Page({
    data: {
        view: 'unbound',
        tableCode: '',
        tableName: '',
        billId: '',
        persons: 0,
        errorText: '',
        definitive: false,
        recommendedDish: '',
    },

    onShow() {
        this._navigating = false;
        const intent = customer.takeMenuIntent();
        if (intent) this._menuDish = intent.dish;
        const context = customer.routeContext({}, false);
        const recommendedDish = this._menuDish ? this._menuDish.name : '';
        if (this._conn && context.tableCode === this._context.tableCode && context.billId === this._context.billId) {
            this.setData({ recommendedDish });
            this._conn.start();
            return;
        }
        if (this._conn) this._conn.destroy();
        this._conn = null;
        this._context = context;
        this.setData({
            view: context.tableCode ? 'loading' : 'unbound',
            tableCode: context.tableCode,
            tableName: '',
            billId: context.billId,
            persons: 0,
            errorText: '',
            definitive: false,
            recommendedDish,
        });
        if (!context.tableCode) return;
        this._conn = customer.connect(this, context);
        this._conn.start();
    },

    onHide() { if (this._conn) this._conn.stop(); },

    onUnload() { if (this._conn) this._conn.destroy(); },

    onBillView(result) {
        const bill = customer.billView(result.table, result.bill, this.data.tableCode);
        const active = customer.routeContext({}, false);
        if (active.tableCode === this.data.tableCode && active.billId === bill.billId) this._context = active;
        this.setData({
            view: !bill.billId ? 'bound' : (bill.open ? 'open' : 'closed'),
            tableName: bill.tableName,
            billId: bill.billId,
            persons: bill.persons,
            errorText: '',
            definitive: false,
        });
    },

    onBillError(message, error, meta = {}) {
        if (meta.definitive) {
            this.setData({
                view: 'error', errorText: message, definitive: true,
                tableCode: '', tableName: '', billId: '', persons: 0,
            });
            return;
        }
        this.setData({ view: 'error', errorText: message, definitive: false });
    },

    retry() {
        if (!this._conn || this.data.definitive) return;
        this.setData({ view: 'loading', errorText: '' });
        this._conn.start();
    },

    startOrder() {
        const { view, tableCode, billId } = this.data;
        if (view === 'bound' || view === 'open') {
            this.openOrderPage(customer.route('index', tableCode, billId, this._menuDish && this._menuDish.id));
        }
    },

    scanTable() {
        if (this._navigating) return;
        customer.scanAgain(url => this.openOrderPage(url), this._menuDish && this._menuDish.id);
    },

    openOrderPage(url) {
        if (this._navigating) return;
        this._navigating = true;
        wx.navigateTo({
            url,
            success: () => { this._menuDish = null; },
            fail: () => {
                this._navigating = false;
                customer.toast('暂时无法打开点餐，请重试');
            },
        });
    },
});
