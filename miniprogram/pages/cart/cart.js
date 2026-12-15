const customer = require('../../utils/customer-bill');
const store = require('../../utils/store');
const recovery = require('../../utils/submission-recovery');
const { dishPhoto, yuan } = require('../../utils/format');
const { MAX_QTY_PER_ITEM } = require('../../utils/domain');

const MAX_PENDING_EDITS = 4;
const UNCERTAIN_SEND = new Set(['NETWORK', 'SERVER', 'AUTH_REQUIRED']);

function reviewChanges(changes, previous, cart, meta) {
    const current = new Map(cart.map((line) => [line.key, line]));
    const edit = meta.action === 'bill.cart' ? meta.payload : null;
    const editedKey = edit && edit.item && edit.item.key;
    const keys = new Set([...previous.keys(), ...current.keys()]);
    for (const key of keys) {
        const old = previous.get(key);
        const line = current.get(key);
        const count = old ? old.qty : 0;
        const expected = key === editedKey ? (edit.remove ? 0 : Math.max(0, count + (Number(edit.delta) || 0))) : count;
        if (!changes.has(key) && (expected !== (line ? line.qty : 0) || (old && line && old.price !== line.price))) {
            const info = old || line;
            changes.set(key, { name: [info.name, info.specLabel].filter(Boolean).join(' · '), qty: count, price: old && old.price });
        }
    }
    return [...changes].map(([key, old]) => {
        const line = current.get(key);
        const qty = line ? line.qty : 0;
        const details = [];
        if (old.qty !== qty) details.push(qty ? `${old.qty} → ${qty} 份` : '已移除');
        if (line && old.price != null && old.price !== line.price) details.push(`单价 ${yuan(old.price)} → ${yuan(line.price)}`);
        return { key, name: old.name, detail: details.join('，') || `清单已更新 · ${qty} 份` };
    });
}

Page({
    data: {
        loading: true,
        retrying: false,
        refreshingAvailability: false,
        open: false,
        connectionError: '',
        definitiveError: false,
        actionError: '',
        review: '',
        reviewRequired: false,
        reviewChanges: [],
        updating: 0,
        queueFull: false,
        pendingLines: {},
        sending: false,
        confirming: false,
        sendUncertain: false,
        sendConfirmed: false,
        cart: [],
        cartCount: 0,
        availableCount: 0,
        availableQuantity: 0,
        hasUnavailable: false,
        cartTotalText: yuan(0),
        showAmounts: false,
        failedPhotos: {},
    },

    onLoad(query) {
        const context = customer.routeContext(query, false);
        this._pendingLines = new Map();
        this._catalog = null;
        this._reviewChanges = new Map();
        this._sendAttempt = recovery.get(context.billId);
        this._conn = customer.connect(this, context);
        this.setData({
            tableCode: context.tableCode, loading: Boolean(context.tableCode),
            sendUncertain: Boolean(this._sendAttempt),
        });
    },

    onShow() {
        this._conn.start();
        if (this.data.tableCode) this.loadAvailability();
    },

    onHide() { this._conn.stop(); },

    onUnload() {
        this._destroyed = true;
        this._conn.destroy();
    },

    async loadAvailability(force = false) {
        const request = (this._availabilityRequest || 0) + 1;
        this._availabilityRequest = request;
        try {
            await getApp().ready();
            const result = await store.listDishes({ force });
            if (this._destroyed || this._availabilityRequest !== request || result.error || !Array.isArray(result.data)) return false;
            this._catalog = new Map(result.data.map((dish) => [dish._id, dish]));
            this.setData(this.cartAmounts(this.data.cart));
            return true;
        } catch (error) {
            // Submitting still uses the server's authoritative availability check.
            return false;
        }
    },

    async refreshAvailability() {
        if (this.data.refreshingAvailability) return;
        this.setData({ refreshingAvailability: true, actionError: '' });
        const refreshed = await this.loadAvailability(true);
        if (this._destroyed) return;
        this.setData({ refreshingAvailability: false, actionError: refreshed ? '' : '暂无最新库存，请稍后重试' });
    },

    cartAmounts(lines) {
        const cart = lines.map((line) => {
            const dish = this._catalog && this._catalog.get(line.dishId);
            const unavailable = this._catalog && (!dish || dish.enabled === false || dish.archived);
            const availabilityText = unavailable ? '停售' : (dish && dish.soldOut ? '售罄' : '');
            return {
                ...line,
                soldOut: Boolean(availabilityText),
                availabilityText,
                displayImage: (dish && dishPhoto(dish)) || line.displayImage,
            };
        });
        const available = cart.filter((line) => !line.soldOut);
        const { total, count } = customer.amounts(available);
        return {
            cart,
            availableCount: available.length,
            availableQuantity: count,
            hasUnavailable: available.length !== cart.length,
            cartTotalText: yuan(total),
        };
    },

    onBillView(result, meta = {}) {
        const { billId, tableName, open, statusText, cart, cartCount, cartRevision } = customer.billView(result.table, result.bill, this.data.tableCode);
        const sameBill = Boolean(billId && billId === this._viewBillId);
        const previous = new Map(sameBill ? this.data.cart.map((line) => [line.key, line]) : []);
        if (!sameBill && billId) {
            this._viewBillId = billId;
            this._sendAttempt = this._sendAttempt || recovery.get(billId);
        }
        const lines = cart.map((line) => {
            const old = previous.get(line.key);
            let previousPrice = old && old.previousPrice;
            if (old && old.price !== line.price && previousPrice == null) previousPrice = old.price;
            return {
                ...line,
                maxQuantity: line.qty >= MAX_QTY_PER_ITEM,
                previousPrice: previousPrice == null ? null : previousPrice,
                previousPriceText: previousPrice != null && previousPrice !== line.price ? yuan(previousPrice) : '',
            };
        });
        const patch = {
            billId, tableName, open, statusText, cartCount,
            cartRevision: Number.isSafeInteger(cartRevision) ? cartRevision : 0,
            ...this.cartAmounts(lines), loading: false, connectionError: '', definitiveError: false,
        };
        if (this._sendAttempt && !this.data.sending) patch.sendUncertain = true;
        if (sameBill && !result.batchId) {
            patch.reviewChanges = reviewChanges(this._reviewChanges, previous, cart, meta);
            if (patch.reviewChanges.length) {
                patch.reviewRequired = true;
                if (this.data.cartRevision !== patch.cartRevision) patch.showAmounts = false;
            }
        }
        if (meta.isMutation && result.review) {
            patch.review = result.review;
            patch.reviewRequired = true;
            patch.showAmounts = false;
        }
        if (!open || !cartCount) patch.showAmounts = false;
        this.setData(patch);
    },

    onBillError(message, error, meta = {}) {
        this.setData({
            loading: false, connectionError: message,
            definitiveError: Boolean(meta.definitive || meta.scanExpired),
        });
    },

    async retry() {
        if (this.data.retrying) return;
        this.setData({ retrying: true });
        this._conn.start();
        try {
            await Promise.all([this._conn.refresh(), this.loadAvailability(true)]);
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
        this.setData(error && error.code === 'NETWORK'
            ? { actionError, showAmounts: false, connectionError: actionError }
            : { actionError, showAmounts: false });
    },

    async changeCart(event) {
        const { open, sending, confirming, sendUncertain, sendConfirmed, connectionError, queueFull } = this.data;
        if (!open || this._confirmedSend || sending || confirming || sendUncertain || sendConfirmed || connectionError || queueFull) return;
        const { key, delta, remove } = event.currentTarget.dataset;
        const line = this.data.cart.find((entry) => entry.key === key);
        const removeLine = remove === true || remove === 'true';
        const difference = Number(delta || 0);
        if (!line || (line.soldOut && !removeLine) || (line.maxQuantity && difference > 0)) return;
        if (!this.data.updating) this.setData({ review: '', actionError: '' });
        this.markLine(key, 1);
        try {
            const result = await this._conn.write('bill.cart', {
                item: { key: line.key, dishId: line.dishId, qty: line.qty, specOptions: line.specOptions || [] },
                delta: difference,
                remove: removeLine,
            });
            if (!this._destroyed && result.error) this.showActionError(result.error);
        } catch (error) {
            if (!this._destroyed) this.showActionError(error);
        } finally {
            if (!this._destroyed) this.markLine(key, -1);
        }
    },

    canSend() {
        const { open, sending, confirming, updating, cartCount, connectionError, hasUnavailable, sendUncertain, sendConfirmed } = this.data;
        return open && !this._confirmedSend && !sending && !confirming && !updating && cartCount > 0
            && !connectionError && !hasUnavailable && !sendUncertain && !sendConfirmed;
    },

    async send() {
        if (this.data.sendUncertain) return this.recoverSend();
        if (!this.canSend()) return;
        const { cartRevision, tableCode, billId } = this.data;
        if (this.data.reviewRequired) {
            this.setData({ confirming: true, showAmounts: false });
            const confirmed = await new Promise((resolve) => wx.showModal({
                title: '确认更新后的菜品',
                content: `本次 ${this.data.cartCount} 份，共 ${this.data.cartTotalText}。按当前清单提交吗？`,
                confirmText: '确认提交',
                success: ({ confirm }) => resolve(confirm),
                fail: () => resolve(false),
            }));
            if (this._destroyed) return;
            this.setData({ confirming: false });
            if (!confirmed || !this.canSend()) return;
            if (this.data.cartRevision !== cartRevision) {
                this.setData({ review: '菜品又有变动，请重新核对后提交' });
                return;
            }
        }
        return this.submitAttempt({ tableCode, billId, cartRevision, requestId: customer.requestId() }, false);
    },

    recoverSend() {
        if (this.data.sending || !this._sendAttempt) return;
        return this.submitAttempt(this._sendAttempt, true);
    },

    async submitAttempt(attempt, replay) {
        const { tableCode, billId, cartRevision, requestId } = attempt;
        this._sendAttempt = attempt;
        recovery.save(attempt);
        this._reviewChanges.clear();
        this.setData({ sending: true, showAmounts: false, review: '', reviewRequired: false, reviewChanges: [], actionError: '' });
        try {
            const result = await this._conn.write('bill.send', { cartRevision, requestId }, { replay });
            const receipt = result.data && typeof result.data.batchId === 'string' && result.data.batchId;
            const review = result.data && result.data.review;
            const rejected = result.error && result.error.code && !UNCERTAIN_SEND.has(result.error.code);
            if (receipt || review || rejected) {
                recovery.clear(attempt);
                this._sendAttempt = null;
            }
            if (this._destroyed) return;
            if (receipt) {
                this._confirmedSend = receipt;
                this._reviewChanges.clear();
                this.setData({ sendUncertain: false, review: '', reviewRequired: false, reviewChanges: [] });
                customer.openOrders(tableCode, billId, () => {
                    if (!this._destroyed) this.setData({ sendConfirmed: true, actionError: '暂时无法打开订单，可重新打开' });
                }, receipt);
            } else if (review) {
                this.setData({ sendUncertain: false, review, reviewRequired: true });
            } else if (rejected) {
                this.setData({ sendUncertain: false });
                this.showActionError(result.error);
            } else {
                this.setData({ sendUncertain: true });
                if (result.error) this.showActionError(result.error);
            }
        } catch (error) {
            if (!this._destroyed && this._sendAttempt) {
                this.setData({ sendUncertain: true });
                this.showActionError(error);
            }
        } finally {
            if (!this._destroyed) this.setData({ sending: false });
        }
    },

    openAmounts() { if (this.data.cartCount) this.setData({ showAmounts: true }); },
    closeAmounts() { this.setData({ showAmounts: false }); },
    toggleAmounts() {
        if (this.data.showAmounts) this.closeAmounts();
        else this.openAmounts();
    },
    stopTouch() {},

    onDishPhotoError(event) {
        const { key, photo } = event.currentTarget.dataset;
        this.setData({ failedPhotos: { ...this.data.failedPhotos, [key]: photo } });
    },

    goOrders() {
        const { tableCode } = this.data;
        const billId = this.data.billId || (this._sendAttempt && this._sendAttempt.billId);
        if (billId) customer.openOrders(tableCode, billId, undefined, this._confirmedSend);
    },

    goMenu() {
        const pages = getCurrentPages();
        const previous = pages[pages.length - 2];
        if (previous && previous.route === 'pages/index/index') {
            wx.navigateBack();
        } else {
            const { tableCode, billId } = this.data;
            wx.redirectTo({ url: customer.route('index', tableCode, billId) });
        }
    },

    scanAgain: customer.scanAgain,
});
