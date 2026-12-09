const merchant = require('../../utils/merchant-ui');
const config = require('../../utils/config');

Page({
    data: {
        viewState: 'loading', errorText: '', tables: [],
        showEditor: false, editingId: '', form: {}, formError: '', saving: false,
        showQr: false, qrId: '', qrTitle: '', qrCode: '', qrImage: '', qrLoading: false, qrError: '',
        actionId: '',
    },

    onShow() {
        this.loadData();
    },

    async loadData() {
        if (this.loadingTables) return;
        this.loadingTables = true;
        this.setData({ viewState: 'loading', errorText: '' });
        try {
            await getApp().ready();
            const tables = await merchant.call('merchant.tables');
            this.setData({ tables, viewState: 'ready' });
        } catch (error) {
            this.setData({ viewState: 'error', errorText: error.message });
        } finally {
            this.loadingTables = false;
        }
    },

    editTable(table) {
        this.setData({
            showEditor: true, editingId: table._id || '', formError: '',
            form: {
                displayCode: table.displayCode || table.code || '', name: table.name || '',
                seats: String(table.seats || 4), sort: String(table.sort === undefined ? 99 : table.sort),
                enabled: table.enabled !== false,
            },
        });
    },

    openCreate() {
        this.editTable({});
    },

    openEdit(event) {
        const table = this.data.tables.find((row) => row._id === event.currentTarget.dataset.id);
        if (table) this.editTable(table);
    },

    closeEditor() {
        if (!this.data.saving) this.setData({ showEditor: false });
    },
    stopScroll() {},

    onField(event) {
        this.setData({ ['form.' + event.currentTarget.dataset.field]: event.detail.value, formError: '' });
    },

    async saveTable() {
        if (this.data.saving) return;
        const { form, editingId } = this.data;
        if (!form.displayCode.trim() || !/^\d+$/.test(form.seats) || Number(form.seats) < 1 || Number(form.seats) > 99) {
            this.setData({ formError: !form.displayCode.trim() ? '请填写显示桌号' : '座位数请填写 1 到 99' });
            return;
        }
        this.setData({ saving: true, formError: '' });
        try {
            const table = { ...form, seats: Number(form.seats), sort: Number(form.sort) };
            if (editingId) table._id = editingId;
            await merchant.call('merchant.saveTable', { table });
            this.setData({ showEditor: false });
            this.loadData();
        } catch (error) {
            this.setData({ formError: error.message });
        } finally {
            this.setData({ saving: false });
        }
    },

    async disableTable(event) {
        if (this.data.actionId) return;
        const id = event.currentTarget.dataset.id;
        this.setData({ actionId: id });
        try {
            if (!await merchant.confirm('停用餐桌', '桌台停用后，该桌码暂停开桌。恢复启用后可以继续使用。')) return;
            await merchant.call('merchant.disableTable', { id });
            this.loadData();
        } catch (error) {
            merchant.toast(error.message);
        } finally {
            this.setData({ actionId: '' });
        }
    },

    openQrcode(event) {
        const table = this.data.tables.find((row) => row._id === event.currentTarget.dataset.id);
        if (!table) return;
        this.qrRequest = null;
        this.setData({
            showQr: true, qrId: table._id, qrTitle: table.displayCode, qrCode: table.code, qrImage: '', qrError: '', qrLoading: false,
        });
    },

    closeQr() {
        this.qrRequest = null;
        this.setData({ showQr: false, qrLoading: false });
    },

    async generateQrcode() {
        if (this.data.qrLoading || !this.data.showQr) return;
        const request = {};
        this.qrRequest = request;
        this.setData({ qrLoading: true, qrError: '' });
        try {
            const result = await merchant.call('merchant.qrcode', { id: this.data.qrId });
            if (this.qrRequest === request) this.setData({ qrImage: result.imageUrl || result.fileID });
        } catch (error) {
            if (this.qrRequest === request) this.setData({ qrError: error.message || '未能生成桌码，请重试' });
        } finally {
            if (this.qrRequest === request) {
                this.qrRequest = null;
                this.setData({ qrLoading: false });
            }
        }
    },
    qrImageFailed(event) {
        if (!this.data.showQr || event.currentTarget.dataset.src !== this.data.qrImage) return;
        this.setData({ qrImage: '', qrError: '桌码图片未能加载，请重新生成' });
    },

    copyQrParam() {
        const code = this.data.qrCode;
        wx.setClipboardData({
            data: config.TABLE_QR_PATH + '?table=' + code + '\nscene: table=' + code,
            fail: () => this.setData({ qrError: '复制桌码参数失败，请重试' }),
        });
    },
});
