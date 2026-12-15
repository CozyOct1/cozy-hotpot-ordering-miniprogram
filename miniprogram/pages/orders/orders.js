const customer = require('../../utils/customer-bill');
const submission = require('../../utils/submission-recovery');

function sameContext(first, second) {
    return first.tableCode === second.tableCode && first.billId === second.billId;
}

function hasPendingSubmission(tableCode, billId) {
    const attempt = submission.get(billId);
    return Boolean(attempt && attempt.tableCode === tableCode);
}

function receiptText(batch) {
    if (!batch) return '菜品已提交';
    if (batch.status === 'pending') return '已提交，等待店员接单';
    return '本次菜品' + (batch.statusText || '已提交');
}

Page({
    data: {
        loading: true,
        refreshing: false,
        showCurrentOrder: false,
        pendingSubmission: false,
        connectionError: '',
        definitiveError: false,
        billId: '',
        open: false,
        pots: [],
        fees: [],
        batches: [],
        openingBatch: null,
        submissionNotice: '',
    },

    onLoad(query) {
        const active = customer.routeContext({}, false);
        const entry = customer.routeContext(query, false);
        if (!sameContext(entry, active)) this._legacyEntry = { entry, active };
    },

    onShow() {
        const active = customer.routeContext({}, false);
        const requested = customer.ordersContext();
        if (requested) this._legacyEntry = sameContext(requested, active) ? null : { entry: requested, active };
        if (this._legacyEntry && !sameContext(active, this._legacyEntry.active)) this._legacyEntry = null;
        const context = this._legacyEntry ? this._legacyEntry.entry : active;
        this._receipt = requested?.batchId && sameContext(requested, context) ? requested : null;
        if (!this._conn || !sameContext(context, this._context)) this.bindContext(context);
        this.setData({
            showCurrentOrder: Boolean(this._legacyEntry && active.tableCode),
            pendingSubmission: hasPendingSubmission(context.tableCode, this.data.billId),
            submissionNotice: this._receipt
                ? receiptText(this.data.batches.find((batch) => batch._id === this._receipt.batchId))
                : '',
        });
        if (!this._unwatchSubmission) {
            this._unwatchSubmission = submission.subscribe((billId) => {
                if (billId === this.data.billId) {
                    this.setData({ pendingSubmission: hasPendingSubmission(this.data.tableCode, billId) });
                }
            });
        }
        this._conn.start();
        if (requested) wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    },

    bindContext(context) {
        if (this._conn) this._conn.destroy();
        this._context = context;
        this._conn = customer.connect(this, context);
        this._closed = false;
        this._refreshing = null;
        this.setData({
            tableCode: context.tableCode, loading: !!context.tableCode, connectionError: '', definitiveError: false, refreshing: false, pendingSubmission: false,
            billId: '', tableName: '', open: false, fees: [], pots: [], batches: [], openingBatch: null, submissionNotice: '',
        });
    },

    onHide() {
        if (this._billNavigation?.page !== 'cart') this._legacyEntry = null;
        this._billNavigation = null;
        this._refreshing = null;
        if (this.data.refreshing) this.setData({ refreshing: false });
        this.stopSubmissionUpdates();
        if (this._conn) this._conn.stop();
    },

    onUnload() {
        if (this._conn) this._conn.destroy();
        this._conn = null;
        this.stopSubmissionUpdates();
    },

    stopSubmissionUpdates() {
        if (this._unwatchSubmission) this._unwatchSubmission();
        this._unwatchSubmission = null;
    },

    onPullDownRefresh() {
        return this.refreshOrders().finally(() => wx.stopPullDownRefresh());
    },

    onTabItemTap() {
        // Native back from confirmation returns to its old bill. Tapping the
        // Orders tab explicitly selects the currently bound table again.
        if (this.data.showCurrentOrder) this.goCurrentOrder();
    },

    onBillView(result) {
        const view = customer.billView(result.table, result.bill, this.data.tableCode);
        const { billId, tableName, persons, status, statusText, open, totalText, receivedText, fees, pots, batches } = view;
        const { tableCode } = this._context;
        const active = customer.routeContext({}, false);
        if (billId && sameContext(active, { tableCode, billId })) {
            this._context = active;
            this._legacyEntry = null;
        }
        this._closed = Boolean(billId && !open);
        const openingBatch = batches.find((batch) => batch.kind === 'opening') || null;
        const currentPotIds = new Set(pots.map((pot) => pot._id).filter(Boolean));
        const foodBatches = batches.filter((batch) => batch.kind !== 'opening').map((batch) => {
            if (batch.purpose !== 'pot') return batch;
            return { ...batch, items: batch.items.filter((line) => !currentPotIds.has(line._id)) };
        });
        if (this._receipt && !sameContext(this._receipt, { tableCode, billId })) this._receipt = null;
        this.setData({
            billId, tableName, persons, status, statusText, open, totalText, receivedText, fees, pots,
            batches: foodBatches, openingBatch,
            loading: false, connectionError: '', definitiveError: false,
            showCurrentOrder: Boolean(this._legacyEntry && active.tableCode),
            pendingSubmission: hasPendingSubmission(tableCode, billId),
            submissionNotice: this._receipt ? receiptText(foodBatches.find((batch) => batch._id === this._receipt.batchId)) : '',
        });
    },

    onBillError(message, error, meta = {}) {
        this.setData({
            loading: false, connectionError: message,
            definitiveError: Boolean(meta.definitive || meta.scanExpired),
        });
    },
    refreshOrders() {
        if (this._refreshing) return this._refreshing;
        if (!this._conn || !this._context.tableCode) return Promise.resolve();
        // Closed bills stop polling. Rebind for a user-requested read of the same bill.
        const wasClosed = this._closed;
        if (wasClosed) {
            this._conn.destroy();
            this._conn = customer.connect(this, this._context);
            this._closed = false;
        }
        const connection = this._conn;
        this.setData({ loading: !this.data.billId, refreshing: true });
        connection.start();
        const request = connection.refresh().finally(() => {
            if (this._refreshing !== request) return;
            this._refreshing = null;
            if (this._conn === connection) {
                if (wasClosed) connection.stop();
                const { tableCode, billId } = this.data;
                this.setData({ refreshing: false, pendingSubmission: hasPendingSubmission(tableCode, billId) });
            }
        });
        this._refreshing = request;
        return request;
    },

    goCurrentOrder() {
        this._legacyEntry = null;
        this._receipt = null;
        this.bindContext(customer.routeContext({}, false));
        this.setData({ showCurrentOrder: false });
        this._conn.start();
        wx.pageScrollTo({ scrollTop: 0, duration: 0 });
    },

    goMenu() {
        if (this.data.open) this.openBillPage('index');
    },

    recoverSubmission() {
        const { tableCode, billId } = this.data;
        if (hasPendingSubmission(tableCode, billId)) {
            this.openBillPage('cart');
            return;
        }
        this.setData({ pendingSubmission: false });
        this.refreshOrders();
    },

    openBillPage(page) {
        const { tableCode, billId } = this.data;
        if (!tableCode || !billId || this._billNavigation) return;
        const navigation = this._billNavigation = { page };
        const fail = () => {
            if (this._billNavigation !== navigation) return;
            this._billNavigation = null;
            customer.toast(page === 'cart' ? '暂时无法打开确认页，请重试' : '暂时无法打开点餐，请重试');
        };
        const url = customer.route(page, tableCode, billId);
        if (page === 'index') {
            const pages = getCurrentPages();
            const previous = pages[pages.length - 2];
            if (previous?.route === 'pages/index/index' && previous.data.billId === billId && previous.data.tableCode === tableCode) {
                wx.navigateBack({ fail: () => wx.navigateTo({ url, fail }) });
                return;
            }
        }
        wx.navigateTo({ url, fail });
    },

    goOrderEntry() { wx.switchTab({ url: '/pages/order-entry/order-entry' }); },
});
