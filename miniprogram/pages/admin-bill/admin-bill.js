const app = getApp();
const store = require('../../utils/store');
const fmt = require('../../utils/format');
const recovery = require('../../utils/settlement-recovery');
const customRecovery = require('../../utils/custom-item-recovery');
const { decorate, toFen, requestId } = require('../../utils/merchant-bills');
const alerts = require('../../utils/merchant-alerts');
const { requestNotifySubscription } = require('../../utils/merchant-subscribe');

const PURCHASE_EDITORS = ['add', 'potAdd', 'potReplace'];

function settlementFields(value, total) {
    const received = toFen(value);
    if (received === null) return { differenceText: '填写实收后查看差额', showSettlementReason: false };
    const difference = received - total;
    if (!difference) return { differenceText: '实收与应收一致', showSettlementReason: false };
    const differenceText = (difference < 0 ? '少收 ' : '多收 ') + fmt.yuan(Math.abs(difference));
    return { differenceText, showSettlementReason: true };
}

Page({
    data: {
        bill: null,
        error: '',
        editorError: '',
        editor: '',
        editorTitle: '',
        fieldValue: '',
        customName: '',
        customPending: false,
        pendingCustomName: '',
        pendingCustomAmount: '',
        differenceText: '',
        showSettlementReason: false,
        reason: '',
        discardCart: false,
        saving: false,
        settlementPending: false,
        pendingReceivedText: '',
        showEvents: false,
        dishes: [],
        pickerLoading: false,
        pickerError: '',
        liveAlert: '',
    },

    onLoad(options) {
        this.billId = options.id || '';
        this.legacy = options.legacy === '1';
    },

    onShow() {
        this.visible = true;
        this.visit = (this.visit || 0) + 1;
        requestNotifySubscription(store).catch(() => {});
        return this.loadBill();
    },

    onHide() { this.stop(); },
    onUnload() { this.unloaded = true; this.stop(); },

    stop() {
        this.visible = false;
        this.visit += 1;
        this.loadingIdentity = null;
        this.refreshing = null;
        clearInterval(this.timer);
        this.timer = null;
    },

    async loadBill() {
        if (this.loadingIdentity) return this.loadingIdentity;
        const visit = this.visit;
        const loading = this.checkIdentity().catch(() => {
            if (this.visible && this.visit === visit) this.setData({ error: '暂时无法打开桌账，请重试' });
        });
        this.loadingIdentity = loading;
        try { await loading; } finally {
            if (this.loadingIdentity === loading) this.loadingIdentity = null;
        }
    },

    async checkIdentity() {
        const visit = this.visit;
        clearInterval(this.timer);
        this.timer = null;
        this.identity = null;
        this.showCustomPending(null);
        this.setData({ bill: null, editor: '', error: '', settlementPending: false, pendingReceivedText: '', liveAlert: '' });
        await app.ready();
        if (!this.visible || this.visit !== visit) return;
        const result = await store.service('merchant.status');
        if (!this.visible || this.visit !== visit) return;
        const actorId = recovery.actorId(result.data);
        if (result.error || !actorId) {
            this.setData({ error: result.error ? result.error.message : '请先绑定商家账号' });
            return;
        }
        this.identity = result.data;
        if (!this.legacy) this.showCustomPending(customRecovery.get(this.identity, this.billId));
        if (this.confirmedReceipt) {
            if (this.confirmedActor === actorId) {
                this.applyBill(this.confirmedReceipt);
                return;
            }
            this.confirmedReceipt = null;
        }
        const request = recovery.get(this.identity, this.billId);
        this.settlementRequest = request;
        if (request) {
            this.showSettlementPending(request);
            return;
        }
        await this.refresh();
        if (this.visible && this.visit === visit && !this.legacy && (!this.data.bill || this.data.bill.status === 'open')) {
            this.timer = setInterval(() => this.refresh(), 4000);
        }
    },

    retryBill() { return this.identity ? this.refresh() : this.loadBill(); },

    async refresh() {
        if (!this.identity || this.settlementRequest || this.confirmedReceipt) return;
        if (!this.billId) {
            if (this.visible) this.setData({ error: '缺少桌账编号，请从工作台或历史账单重新打开' });
            return;
        }
        if (this.refreshing) return this.refreshing;
        const reading = this.readBill();
        this.refreshing = reading;
        try {
            await reading;
        } finally {
            if (this.refreshing === reading) this.refreshing = null;
        }
    },

    async readBill() {
        const lastSettlement = this.lastSettlementRequest;
        const visit = this.visit;
        try {
            const result = await store.service(this.legacy ? 'bill.legacyDetail' : 'bill.detail', { billId: this.billId });
            if (!this.visible || this.visit !== visit || this.settlementRequest || this.lastSettlementRequest !== lastSettlement) return;
            if (this.customRequest && !customRecovery.get(this.identity, this.billId)) {
                this.showCustomPending(null);
                this.closeCustomResult();
            }
            if (result.error) {
                const denied = ['FORBIDDEN', 'UNAUTHORIZED'].includes(result.error.code);
                this.setData({ error: result.error.message, ...(denied ? { bill: null, editor: '' } : {}) });
                return;
            }
            this.applyBill(result.data.bill);
        } catch (error) {
            if (this.visible && this.visit === visit && !this.settlementRequest && this.lastSettlementRequest === lastSettlement) {
                this.setData({ error: error.message || '未能读取桌账，请重试' });
            }
        }
    },

    onPullDownRefresh() { this.retryBill().finally(() => wx.stopPullDownRefresh()); },
    stopScroll() {},

    toggleEvents() { this.setData({ showEvents: !this.data.showEvents }); },

    trackNewCustomerBatch(incoming) {
        if (this.legacy || !incoming || incoming.status !== 'open' || !Array.isArray(incoming.batches)) return;
        const batches = incoming.batches.filter((batch) => batch && batch._id);
        if (this._alertBillId !== incoming._id) {
            this._alertBillId = incoming._id;
            this._alertSeen = new Set(batches.map((batch) => batch._id));
            return;
        }
        const seen = this._alertSeen || (this._alertSeen = new Set());
        const fresh = batches.filter((batch) => !seen.has(batch._id));
        batches.forEach((batch) => seen.add(batch._id));
        if (!fresh.some((batch) => batch.kind === 'customer' && batch.status === 'pending')) return;
        const table = incoming.table || {};
        const label = incoming.tableName || table.name || table.displayCode || incoming.tableCode || '桌台';
        const message = label + ' 有新点餐或加菜';
        this.setData({ liveAlert: message });
        alerts.announce(message);
    },

    dismissAlert() { this.setData({ liveAlert: '' }); },

    applyBill(incoming) {
        if (!incoming) return;
        const current = this.data.bill;
        if (current && current._id === incoming._id && current.revision > incoming.revision) return;
        const isOpen = incoming.status === 'open';
        if (!isOpen) clearInterval(this.timer);
        if (!this.legacy && current && current._id === incoming._id
            && current.status === incoming.status && current.revision === incoming.revision) {
            if (this.data.error) this.setData({ error: '' });
            return;
        }
        if (isOpen) this.trackNewCustomerBatch(incoming);
        const bill = decorate(incoming);
        if (isOpen) bill.batches.sort((first, second) => Number(second.status === 'pending') - Number(first.status === 'pending'));
        this.setData({
            bill, error: '', ...(isOpen ? {} : { editor: '' }),
            ...(this.data.editor === 'settle' ? settlementFields(this.data.fieldValue, bill.total) : {}),
        });
    },

    inputValue(event) {
        if (this.data.editor === 'custom' && this.data.customPending) return;
        const fieldValue = event.detail.value;
        this.setData({
            fieldValue, editorError: '',
            ...(this.data.editor === 'settle' ? settlementFields(fieldValue, this.data.bill.total) : {}),
        });
    },
    inputReason(event) { this.setData({ reason: event.detail.value, editorError: '' }); },
    inputCustomName(event) {
        if (!this.data.customPending) this.setData({ customName: event.detail.value, editorError: '' });
    },
    toggleDiscard(event) { this.setData({ discardCart: event.detail.value, editorError: '' }); },

    closeEditor() {
        if (this.data.saving) return;
        this.editContext = null;
        this.setData({ editor: '', editorError: '' });
    },

    openEditor(type, title, fieldValue = '', params = {}) {
        const bill = this.data.bill;
        if (!bill || bill.status !== 'open' || this.data.saving || this.settlementRequest) return;
        this.editContext = { requestId: requestId(), revision: bill.revision, params };
        this.setData({
            editor: type, editorTitle: title, fieldValue, editorError: '', reason: '', discardCart: false,
            ...(type === 'settle' ? settlementFields(fieldValue, bill.total) : { differenceText: '', showSettlementReason: false }),
        });
        return true;
    },

    changePersons() {
        this.openEditor('persons', '修改用餐人数', String(this.data.bill.persons));
    },

    changeQuantity(event) {
        const { batch, line } = event.currentTarget.dataset;
        const owner = this.data.bill.batches.find((row) => row._id === batch);
        const item = owner && owner.items.find((row) => row._id === line);
        if (item) this.openEditor('quantity', '修改 ' + item.name + ' 的份数', String(item.qty), { batchId: batch, lineId: line });
    },

    async openPicker(event) {
        const { type, line } = event.currentTarget.dataset;
        const title = { add: '店员代点', potAdd: '加锅', potReplace: '更换锅底' }[type];
        if (!title || !this.data.bill || this.data.bill.status !== 'open' || this.data.saving) return;
        this.openEditor(type, title, '', { lineId: line || '' });
        return this.loadPicker();
    },

    openCustomItem() {
        const pending = customRecovery.get(this.identity, this.billId);
        this.showCustomPending(pending);
        const opened = this.openEditor('custom', '自定义加项', pending ? fmt.plainYuan(pending.amount) : '');
        if (opened) this.setData({
            customName: pending ? pending.name : '',
            editorError: pending ? '添加结果待确认，请确认原提交' : '',
        });
    },

    async loadPicker() {
        const type = this.data.editor;
        const context = this.editContext;
        if (!PURCHASE_EDITORS.includes(type)) return;
        this.setData({ pickerLoading: true, pickerError: '', dishes: [] });
        const result = await store.listDishes();
        if (this.editContext !== context || this.data.editor !== type) return;
        if (result.error) {
            this.setData({ pickerError: result.error.message, pickerLoading: false });
            return;
        }
        const potsOnly = type !== 'add';
        const dishes = result.data.filter((dish) => {
            const isPot = dish.isPot === undefined ? dish.categoryId === 'cat_pot' : dish.isPot === true;
            return isPot === potsOnly && dish.enabled !== false && !dish.archived && !dish.soldOut && !dish.perPerson;
        });
        this.setData({ dishes, pickerLoading: false });
    },

    picked(event) {
        const { editor } = this.data;
        const item = event.detail.item;
        if (!PURCHASE_EDITORS.includes(editor) || !item) return;
        if (editor === 'add') this.mutate('bill.add', { items: [item] }, this.editContext);
        else this.mutate('bill.pot', { lineId: this.editContext.params.lineId, item, mode: editor === 'potAdd' ? 'add' : 'replace' }, this.editContext);
    },

    removePot(event) {
        const lineId = event.currentTarget.dataset.line;
        const bill = this.data.bill;
        if (!bill || bill.status !== 'open' || !bill.pots.some((line) => line._id === lineId)) return;
        if (bill.pots.length <= 1) {
            wx.showToast({ title: '需保留至少一份锅底', icon: 'none' });
            return;
        }
        this.confirmMutation('撤掉锅底', '桌账会移除这一项锅底费用。', 'bill.pot', { lineId, mode: 'remove' });
    },

    acceptBatch(event) {
        const batchId = event.currentTarget.dataset.batch;
        this.mutate('bill.accept', { batchId });
    },

    cancelBatch(event) {
        const batchId = event.currentTarget.dataset.batch;
        this.confirmMutation('取消这个批次', '桌账将扣除这个批次的菜品费用，历史里保留取消记录。', 'bill.cancelBatch', { batchId });
    },

    confirmMutation(title, content, action, payload) {
        if (this.data.saving || this.confirming || !this.data.bill) return;
        const revision = this.data.bill.revision;
        this.confirming = true;
        wx.showModal({ title, content, success: (answer) => {
            if (answer.confirm) this.mutate(action, payload, { requestId: requestId(), revision });
        }, complete: () => {
            this.confirming = false;
        } });
    },

    openSettlement() {
        const { bill } = this.data;
        if (!bill) return;
        if (this.data.customPending) {
            wx.showToast({ title: '请先确认自定义加项结果', icon: 'none' });
            return;
        }
        if (bill.pendingCount) {
            wx.showToast({ title: '请先处理全部待接单批次', icon: 'none' });
            return;
        }
        this.openEditor('settle', '确认线下收款', fmt.plainYuan(bill.total));
    },

    openVoid() { this.openEditor('void', '作废当前桌账'); },

    openBillActions() {
        const { bill, saving } = this.data;
        if (!bill || bill.status !== 'open' || saving || this.settlementRequest) return;
        wx.showActionSheet({
            itemList: ['作废桌账'],
            success: ({ tapIndex }) => {
                if (this.visible && tapIndex === 0) this.openVoid();
            },
        });
    },

    confirmEditor() {
        const { editor, fieldValue, customName, reason, discardCart, bill } = this.data;
        const ctx = this.editContext;
        if (!bill || bill.status !== 'open' || !ctx || this.data.saving) return;
        const text = fieldValue.trim();
        const explanation = reason.trim();

        switch (editor) {
        case 'custom': {
            if (this.customRequest) return this.confirmCustomResult();
            const name = customName.trim();
            const amount = toFen(text);
            if (!name || name.length > 60) {
                this.setData({ editorError: '请输入 1 至 60 字的名称' });
                return;
            }
            if (amount === null || amount < 1 || amount > 999999999) {
                this.setData({ editorError: '请输入 0.01 至 9999999.99 元，最多两位小数' });
                return;
            }
            return this.mutate('bill.addCustom', { name, amount }, ctx);
        }
        case 'persons':
        case 'quantity': {
            const persons = editor === 'persons';
            const value = Number(text);
            if (!/^\d+$/.test(text) || value < (persons ? 1 : 0) || value > (persons ? 20 : 99)) {
                this.setData({ editorError: persons ? '请输入 1 至 20 位' : '请输入 0 至 99 份' });
                return;
            }
            if (persons) this.mutate('bill.persons', { persons: value }, ctx);
            else this.mutate('bill.quantity', { ...ctx.params, qty: value }, ctx);
            break;
        }
        case 'settle': {
            const received = toFen(text);
            const hasDifference = received !== bill.total;
            if (received === null || (hasDifference && !explanation)) {
                this.setData({ editorError: received === null ? '请输入有效的实收金额' : '实收与应收不同时，请填写原因' });
                return;
            }
            if (bill.cartCount && !discardCart) {
                this.setData({ editorError: '请选择放弃购物车，或返回让顾客先发送' });
                return;
            }
            this.mutate('bill.settle', {
                received, discardCart, ...(hasDifference ? { reason: explanation } : {}),
            }, ctx);
            break;
        }
        case 'void':
            if (!explanation) {
                this.setData({ editorError: '请填写作废原因' });
                return;
            }
            this.mutate('bill.void', { reason: explanation }, ctx);
            break;
        default:
            break;
        }
    },

    async mutate(action, payload, context) {
        const bill = this.data.bill;
        if (!bill || bill.status !== 'open' || this.data.saving || this.settlementRequest
            || (action === 'bill.settle' && this.data.customPending)) return;
        const call = context || { requestId: requestId(), revision: bill.revision };
        const request = { ...payload, billId: this.billId, requestId: call.requestId, revision: call.revision };
        if (action === 'bill.addCustom') {
            const saved = customRecovery.remember(this.identity, request);
            if (!saved) {
                this.setData({ editorError: '请重新打开桌账并确认当前微信身份' });
                return;
            }
            this.showCustomPending(saved);
            if (saved.requestId !== request.requestId) {
                this.setData({
                    customName: saved.name, fieldValue: fmt.plainYuan(saved.amount),
                    editorError: '添加结果待确认，请确认原提交',
                });
                return;
            }
            return this.submitCustom(saved);
        }
        if (action === 'bill.settle') {
            const actorId = recovery.actorId(this.identity);
            if (!actorId) {
                this.setData({ editorError: '请重新打开桌账并确认当前微信身份' });
                return;
            }
            const saved = recovery.get(this.identity, this.billId);
            if (saved) {
                this.settlementRequest = saved;
                this.showSettlementPending(saved);
                return;
            }
            request.actorId = actorId;
            recovery.remember(this.identity, request, bill.tableLabel);
            this.settlementRequest = request;
            this.lastSettlementRequest = request;
            this.refreshing = null;
        }
        return this.submitMutation(action, request);
    },

    showCustomPending(request) {
        this.customRequest = request;
        this.setData({
            customPending: Boolean(request),
            pendingCustomName: request ? request.name : '',
            pendingCustomAmount: request ? fmt.yuan(request.amount) : '',
        });
    },

    confirmCustomResult() {
        if (this.data.saving || this.settlementRequest) return;
        const request = customRecovery.get(this.identity, this.billId);
        this.showCustomPending(request);
        if (request) return this.submitCustom(request);
        if (this.data.editor === 'custom') this.closeEditor();
        return this.refresh();
    },

    async submitCustom(request) {
        const identity = this.identity;
        const visit = this.visit;
        this.setData({ saving: true, editorError: '' });
        try {
            let result;
            try { result = await store.service('bill.addCustom', request); } catch (error) { /* The previous request may have been applied. */ }
            const receipt = !result?.error && result?.data?.bill;
            const confirmed = receipt && receipt._id === request.billId;
            const unsupported = result?.error?.message === '此操作已更新，请使用新版小程序';
            const rejected = result?.error?.code === 'CUSTOM_ITEM_REJECTED' || unsupported;
            if (confirmed || rejected) customRecovery.forget(identity, request);
            if (this.unloaded || !this.visible || this.visit !== visit) return;

            this.showCustomPending(customRecovery.get(identity, this.billId));
            if (confirmed) {
                if (receipt.status === 'open' && Number.isSafeInteger(receipt.revision) && Number.isSafeInteger(receipt.total)) this.applyBill(receipt);
                else await this.refresh();
                if (!this.visible || this.visit !== visit) return;
                this.closeCustomResult();
                wx.showToast({ title: '已添加', icon: 'success' });
            } else if (rejected) {
                await this.refresh();
                if (!this.visible || this.visit !== visit) return;
                const message = unsupported ? '当前云函数版本暂不支持自定义加项' : result.error.message;
                if (this.data.editor === 'custom' && !/桌账已更新|桌账已变化/.test(message)) {
                    this.setData({ editorError: message });
                } else {
                    this.closeCustomResult();
                    wx.showToast({ title: message, icon: 'none' });
                }
            } else {
                this.setData({ editorError: '添加结果待确认，请确认原提交' });
            }
        } finally {
            if (!this.unloaded) this.setData({ saving: false });
        }
    },

    closeCustomResult() {
        if (this.data.editor === 'custom') {
            this.editContext = null;
            this.setData({ editor: '', editorError: '' });
        }
    },

    confirmSettlementResult() {
        if (!this.settlementRequest || !this.data.settlementPending || this.data.saving
            || recovery.actorId(this.identity) !== this.settlementRequest.actorId) return;
        return this.submitMutation('bill.settle', this.settlementRequest);
    },

    showSettlementPending(request) {
        this.setData({ settlementPending: true, editor: '', pendingReceivedText: fmt.yuan(request.received) });
    },

    async submitMutation(action, request) {
        const settlement = action === 'bill.settle';
        const identity = this.identity;
        const visit = this.visit;
        this.setData({ saving: true, editorError: '', error: '' });
        try {
            const result = await store.service(action, request);
            if (this.unloaded || (settlement && (!this.visible || this.visit !== visit))) return;
            const receipt = result.data && result.data.bill;
            const missingReceipt = !result.error && (!receipt || receipt._id !== request.billId || receipt.status !== 'settled');
            const uncertain = result.error && (!result.error.code || ['NETWORK', 'AUTH_REQUIRED'].includes(result.error.code)
                || (result.error.code === 'SERVER' && result.error.message === '云端处理失败，请稍后重试'));
            if (settlement && (uncertain || missingReceipt)) {
                this.showSettlementPending(request);
                return;
            }
            if (settlement) {
                this.settlementRequest = null;
                this.setData({ settlementPending: false, pendingReceivedText: '' });
                if (result.error && ['FORBIDDEN', 'UNAUTHORIZED'].includes(result.error.code)) {
                    this.identity = null;
                    this.setData({ bill: null, editor: '', error: result.error.message });
                    return;
                }
                recovery.forget(identity, request);
                if (!result.error) {
                    this.confirmedReceipt = receipt;
                    this.confirmedActor = request.actorId;
                }
            }
            if (result.error) {
                await this.refresh();
                const stale = result.error.code === 'STALE_BILL' || /桌账已更新|桌账已变化/.test(result.error.message);
                if (stale) {
                    this.setData({ editor: '', error: '桌账已更新，请核对后重新操作' });
                } else if (this.data.editor) this.setData({ editorError: result.error.message });
                else this.setData({ error: result.error.message });
                return;
            }
            this.applyBill(receipt);
            this.setData({ editor: '' });
            wx.showToast({ title: action === 'bill.settle' ? '已结算' : action === 'bill.void' ? '已作废' : '已更新', icon: 'success' });
        } finally {
            if (!this.unloaded) this.setData({ saving: false });
        }
    },
});
