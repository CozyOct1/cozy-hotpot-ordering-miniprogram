const app = getApp();
const store = require('../../utils/store');
const fmt = require('../../utils/format');
const { decorate, toFen, requestId } = require('../../utils/merchant-bills');

const PURCHASE_EDITORS = ['add', 'potAdd', 'potReplace'];

Page({
    data: {
        bill: null,
        error: '',
        editorError: '',
        editor: '',
        editorTitle: '',
        fieldValue: '',
        reason: '',
        discardCart: false,
        saving: false,
        dishes: [],
        pickerLoading: false,
        pickerError: '',
    },

    onLoad(options) {
        this.billId = options.id || '';
        this.legacy = options.legacy === '1';
    },

    async onShow() {
        this.visible = true;
        await app.ready();
        if (!this.visible) return;
        this.refresh();
        clearInterval(this.timer);
        if (!this.legacy) this.timer = setInterval(() => this.refresh(), 4000);
    },

    onHide() { this.stop(); },
    onUnload() { this.stop(); },

    stop() {
        this.visible = false;
        clearInterval(this.timer);
        this.timer = null;
    },

    async refresh() {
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
            this.refreshing = null;
        }
    },

    async readBill() {
        try {
            const result = await store.service(this.legacy ? 'bill.legacyDetail' : 'bill.detail', { billId: this.billId });
            if (!this.visible) return;
            if (result.error) {
                const denied = ['FORBIDDEN', 'UNAUTHORIZED'].includes(result.error.code);
                this.setData({ error: result.error.message, ...(denied ? { bill: null, editor: '' } : {}) });
                return;
            }
            this.applyBill(result.data.bill);
        } catch (error) {
            if (this.visible) this.setData({ error: error.message || '未能读取桌账，请重试' });
        }
    },

    onPullDownRefresh() { this.refresh().finally(() => wx.stopPullDownRefresh()); },
    stopScroll() {},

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
        const bill = decorate(incoming);
        if (isOpen) bill.batches.sort((first, second) => Number(second.status === 'pending') - Number(first.status === 'pending'));
        this.setData({ bill, error: '', ...(isOpen ? {} : { editor: '' }) });
    },

    inputValue(event) { this.setData({ fieldValue: event.detail.value, editorError: '' }); },
    inputReason(event) { this.setData({ reason: event.detail.value, editorError: '' }); },
    toggleDiscard(event) { this.setData({ discardCart: event.detail.value, editorError: '' }); },

    closeEditor() {
        if (this.data.saving) return;
        this.editContext = null;
        this.setData({ editor: '', editorError: '' });
    },

    openEditor(type, title, fieldValue = '', params = {}) {
        const bill = this.data.bill;
        if (!bill || bill.status !== 'open' || this.data.saving) return;
        this.editContext = { requestId: requestId(), revision: bill.revision, params };
        this.setData({ editor: type, editorTitle: title, fieldValue, editorError: '', reason: '', discardCart: false });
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
        const portions = this.data.bill.pots.reduce((total, line) => total + line.qty, 0);
        if (portions <= 1) {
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
        if (bill.pendingCount) {
            wx.showToast({ title: '请先处理全部待接单批次', icon: 'none' });
            return;
        }
        this.openEditor('settle', '确认线下收款', fmt.plainYuan(bill.total));
    },

    openVoid() { this.openEditor('void', '作废当前桌账'); },

    confirmEditor() {
        const { editor, fieldValue, reason, discardCart, bill } = this.data;
        const ctx = this.editContext;
        if (!bill || !ctx) return;
        const text = fieldValue.trim();
        const explanation = reason.trim();

        switch (editor) {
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
            if (received === null || (received !== bill.total && !explanation)) {
                this.setData({ editorError: received === null ? '请输入有效的实收金额' : '实收与应收不同时，请填写原因' });
                return;
            }
            if (bill.cartCount && !discardCart) {
                this.setData({ editorError: '请选择放弃购物车，或返回让顾客先发送' });
                return;
            }
            this.mutate('bill.settle', { received, reason: explanation, discardCart }, ctx);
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
        if (!bill || bill.status !== 'open' || this.data.saving) return;
        const call = context || { requestId: requestId(), revision: bill.revision };
        this.setData({ saving: true, editorError: '', error: '' });
        try {
            const result = await store.service(action, {
                billId: this.billId,
                ...payload,
                requestId: call.requestId,
                revision: call.revision,
            });
            if (result.error) {
                await this.refresh();
                const stale = result.error.code === 'STALE_BILL' || /桌账已更新|桌账已变化/.test(result.error.message);
                if (stale) {
                    this.setData({ editor: '', error: '桌账已更新，请核对后重新操作' });
                } else if (this.data.editor) this.setData({ editorError: result.error.message });
                else this.setData({ error: result.error.message });
                return;
            }
            this.applyBill(result.data.bill);
            this.setData({ editor: '' });
            wx.showToast({ title: action === 'bill.settle' ? '已结算' : action === 'bill.void' ? '已作废' : '已更新', icon: 'success' });
        } finally {
            this.setData({ saving: false });
        }
    },
});
