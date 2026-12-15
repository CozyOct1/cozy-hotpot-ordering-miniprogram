const merchant = require('../../utils/merchant-ui');
const config = require('../../utils/config');
const qrCard = require('../../utils/table-qr-card');

function selectQrCanvas(page) {
    return new Promise((resolve, reject) => {
        if (typeof wx.createSelectorQuery !== 'function') {
            reject(new Error('当前微信版本不支持生成桌码卡片'));
            return;
        }
        const root = wx.createSelectorQuery();
        const query = root && typeof root.in === 'function' ? root.in(page) : root;
        if (!query || typeof query.select !== 'function') {
            reject(new Error('当前微信版本不支持生成桌码卡片'));
            return;
        }
        query.select('#qrCardCanvas').fields({ node: true, size: true }).exec((result) => {
            const node = Array.isArray(result) && result[0] && result[0].node;
            if (node && typeof node.getContext === 'function') resolve(node);
            else reject(new Error('桌码画布未就绪'));
        });
    });
}

function exportCanvas(canvas) {
    return new Promise((resolve, reject) => {
        if (typeof wx.canvasToTempFilePath !== 'function') {
            reject(new Error('当前微信版本不支持导出桌码卡片'));
            return;
        }
        wx.canvasToTempFilePath({
            canvas,
            x: 0, y: 0,
            width: qrCard.CARD_WIDTH, height: qrCard.CARD_HEIGHT,
            destWidth: qrCard.CARD_WIDTH, destHeight: qrCard.CARD_HEIGHT,
            fileType: 'png', quality: 1,
            success: (result) => {
                if (result && result.tempFilePath) resolve(result.tempFilePath);
                else reject(new Error('桌码卡片导出失败'));
            },
            fail: reject,
        });
    });
}

function localImagePath(src) {
    return new Promise((resolve, reject) => {
        if (!src) { reject(new Error('缺少桌码图片')); return; }
        if (typeof wx.getImageInfo !== 'function') { resolve(src); return; }
        wx.getImageInfo({
            src,
            success: (info) => {
                if (info && info.path) resolve(info.path);
                else reject(new Error('桌码图片无效'));
            },
            fail: reject,
        });
    });
}

function saveErrorText(error) {
    return String((error && (error.errMsg || error.message)) || '');
}

Page({
    data: {
        viewState: 'loading', errorText: '', tables: [],
        showEditor: false, editingId: '', form: {}, formError: '', saving: false,
        showQr: false, qrId: '', qrTitle: '', qrAlias: '', qrCode: '', qrImage: '', qrCardPath: '', qrNote: '',
        qrLoading: false, qrError: '', savingQr: false,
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
        const displayCode = table.displayCode || table.code || '';
        const alias = table.name && table.name !== displayCode && table.name !== displayCode + ' 桌' ? table.name : '';
        this.qrRequest = null;
        this.setData({
            showQr: true, qrId: table._id, qrTitle: displayCode, qrAlias: alias, qrCode: table.code,
            qrImage: '', qrCardPath: '', qrNote: '', qrError: '', qrLoading: false, savingQr: false,
        });
    },

    closeQr() {
        this.qrRequest = null;
        this.setData({ showQr: false, qrLoading: false, savingQr: false });
    },

    async generateQrcode() {
        if (this.data.qrLoading || !this.data.showQr) return;
        const request = {};
        this.qrRequest = request;
        this.setData({ qrLoading: true, qrError: '', qrNote: '', qrCardPath: '' });
        try {
            const result = await merchant.call('merchant.qrcode', { id: this.data.qrId });
            if (this.qrRequest !== request) return;
            const raw = result.imageUrl || result.fileID || '';
            this.setData({ qrImage: raw });
            if (!raw) throw new Error('未能生成桌码，请重试');
            try {
                const cardPath = await this.buildQrCard(raw);
                if (this.qrRequest === request && cardPath) this.setData({ qrCardPath: cardPath });
            } catch (cardError) {
                if (this.qrRequest === request) {
                    this.setData({ qrNote: '桌码卡片暂未生成，已显示原始桌码，仍可保存使用。' });
                }
            }
        } catch (error) {
            if (this.qrRequest === request) this.setData({ qrError: error.message || '未能生成桌码，请重试' });
        } finally {
            if (this.qrRequest === request) {
                this.qrRequest = null;
                this.setData({ qrLoading: false });
            }
        }
    },

    buildQrCard(imageSrc) {
        const info = {
            shopName: config.SHOP_NAME,
            displayCode: this.data.qrTitle,
            tableName: this.data.qrAlias,
            logoPath: qrCard.LOGO_PATH,
        };
        const render = async () => {
            const canvas = await selectQrCanvas(this);
            canvas.width = qrCard.CARD_WIDTH;
            canvas.height = qrCard.CARD_HEIGHT;
            await qrCard.renderCard(canvas, imageSrc, info);
            return exportCanvas(canvas);
        };
        const next = (this.qrCardChain || Promise.resolve()).catch(() => {}).then(render);
        this.qrCardChain = next;
        return next;
    },

    qrImageFailed(event) {
        const shown = this.data.qrCardPath || this.data.qrImage;
        if (!this.data.showQr || event.currentTarget.dataset.src !== shown) return;
        if (this.data.qrCardPath) {
            this.setData({ qrCardPath: '', qrNote: '桌码卡片图片未能加载，已切换为原始桌码。' });
            return;
        }
        this.setData({ qrImage: '', qrError: '桌码图片未能加载，请重新生成' });
    },

    async saveQrCard() {
        if (this.data.savingQr || !this.data.showQr || (!this.data.qrCardPath && !this.data.qrImage)) return;
        if (typeof wx.saveImageToPhotosAlbum !== 'function') {
            this.setData({ qrError: '当前微信版本不支持保存到相册，可长按图片保存' });
            return;
        }
        this.setData({ savingQr: true, qrError: '' });
        try {
            const filePath = this.data.qrCardPath || await localImagePath(this.data.qrImage);
            await new Promise((resolve, reject) => {
                wx.saveImageToPhotosAlbum({ filePath, success: resolve, fail: reject });
            });
            merchant.toast(this.data.qrCardPath ? '桌码卡片已保存到相册' : '桌码已保存到相册');
        } catch (error) {
            const message = saveErrorText(error);
            if (/cancel/i.test(message)) return;
            if (/auth|deny|denied|permission/i.test(message)) {
                if (typeof wx.showModal === 'function') {
                    wx.showModal({
                        title: '需要相册权限',
                        content: '请在设置中允许保存图片到相册后重试。',
                        confirmText: '去设置',
                        success: (answer) => {
                            if (answer && answer.confirm && typeof wx.openSetting === 'function') wx.openSetting({});
                        },
                    });
                } else {
                    this.setData({ qrError: '需要相册权限，请在设置中允许后重试' });
                }
                return;
            }
            this.setData({ qrError: '保存桌码卡片失败，请重试或长按图片保存' });
        } finally {
            this.setData({ savingQr: false });
        }
    },

    copyQrParam() {
        const code = this.data.qrCode;
        wx.setClipboardData({
            data: config.TABLE_QR_PATH + '?table=' + code + '\nscene: table=' + code,
            fail: () => this.setData({ qrError: '复制桌码参数失败，请重试' }),
        });
    },
});
