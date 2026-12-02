const customer = require('../../utils/customer-bill');
const MAX_PENDING_EDITS = 4;

Page({
    data: {
        loading: true,
        retrying: false,
        connectionError: '',
        actionError: '',
        review: '',
        updating: 0,
        queueFull: false,
        pendingLines: {},
        sending: false,
        sent: false,
        cart: [],
        events: [],
    },

    onLoad(query) {
        const context = customer.routeContext(query, false);
        this._pendingLines = new Map();
        this._conn = customer.connect(this, context);
        this.setData({ tableCode: context.tableCode });
        if (!context.tableCode) this.setData({ loading: false });
    },

    onShow() { this._conn.start(); },
    onHide() { this._conn.stop(); },

    onUnload() {
        this._destroyed = true;
        this._conn.destroy();
    },

    onBillView(result, meta) {
        const view = customer.billView(result.table, result.bill, this.data.tableCode);
        const patch = { ...view, events: view.events.slice(0, 8), loading: false, connectionError: '' };
        if (meta.isMutation && result.review) patch.review = result.review;
        if (view.cartCount) patch.sent = false;
        this.setData(patch);
    },

    onBillError(message) { this.setData({ loading: false, connectionError: message }); },
    async retry() {
        if (this.data.retrying) return;
        this.setData({ retrying: true });
        this._conn.start();
        try {
            await this._conn.refresh();
        } finally {
            if (!this._destroyed) this.setData({ retrying: false });
        }
    },

    markLine(key, delta) {
        const remaining = (this._pendingLines.get(key) || 0) + delta;
        if (remaining) this._pendingLines.set(key, remaining);
        else this._pendingLines.delete(key);
        const updating = this.data.updating + delta;
        this.setData({
            updating,
            queueFull: updating >= MAX_PENDING_EDITS,
            pendingLines: Object.fromEntries(this._pendingLines),
        });
    },

    showActionError(error) {
        const actionError = customer.failureText(error);
        this.setData(error.code === 'NETWORK' ? { actionError, connectionError: actionError } : { actionError });
    },

    async changeCart(event) {
        if (!this.data.open || this.data.sending || this.data.connectionError || this.data.queueFull) return;
        const { key, delta, remove } = event.currentTarget.dataset;
        const line = this.data.cart.find((entry) => entry.key === key);
        if (!line) return;
        if (!this.data.updating) this.setData({ review: '', actionError: '' });
        this.markLine(key, 1);
        try {
            const result = await this._conn.write('bill.cart', {
                item: { key: line.key, dishId: line.dishId, qty: line.qty, specOptions: line.specOptions || [] },
                delta: Number(delta || 0),
                remove: remove === true || remove === 'true',
            });
            if (!this._destroyed && result.error) this.showActionError(result.error);
        } catch (error) {
            if (!this._destroyed) this.showActionError(error);
        } finally {
            if (!this._destroyed) this.markLine(key, -1);
        }
    },

    async send() {
        const { open, sending, updating, cartCount, cartRevision, connectionError } = this.data;
        if (!open || sending || updating || !cartCount || connectionError) return;
        this.setData({ sending: true, review: '', actionError: '', sent: false });
        try {
            const result = await this._conn.write('bill.send', { cartRevision });
            if (this._destroyed) return;
            if (result.error) {
                this.showActionError(result.error);
                return;
            }
            if (result.data && result.data.review) return;
            this.setData({ sent: !this.data.cartCount });
            wx.showToast({ title: '菜品已发送', icon: 'success' });
        } catch (error) {
            if (!this._destroyed) this.showActionError(error);
        } finally {
            if (!this._destroyed) this.setData({ sending: false });
        }
    },

    goMenu() {
        if (getCurrentPages().length > 1) {
            wx.navigateBack();
        } else {
            const { tableCode, billId } = this.data;
            wx.reLaunch({ url: customer.route('index', tableCode, billId) });
        }
    },

    goOrders() {
        const { tableCode, billId } = this.data;
        if (billId) wx.navigateTo({ url: customer.route('orders', tableCode, billId) });
    },

    scanAgain: customer.scanAgain,
});
