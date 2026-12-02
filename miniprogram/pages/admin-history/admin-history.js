const app = getApp();
const store = require('../../utils/store');
const { decorate } = require('../../utils/merchant-bills');

const STATUS_OPTIONS = [
    { key: 'closed', label: '已结算和作废' },
    { key: 'settled', label: '已结算' },
    { key: 'void', label: '已作废' },
    { key: 'legacy', label: '旧版订单' },
];

function boundary(date, end = false) {
    if (!date) return undefined;
    const start = Date.parse(date + 'T00:00:00+08:00');
    return end ? start + 86400000 - 1 : start;
}

Page({
    data: {
        statuses: STATUS_OPTIONS,
        statusIndex: 0,
        tables: [{ code: '', label: '全部桌台' }],
        tableIndex: 0,
        dateFrom: '',
        dateTo: '',
        rows: [],
        cursor: '',
        busy: false,
        hasQueried: false,
        filtersDirty: false,
        exporting: false,
        error: '',
        filePath: '',
    },

    async onLoad() {
        await app.ready();
        const tableQuery = store.service('merchant.tables');
        const historyQuery = this.query();
        const result = await tableQuery;
        if (!result.error) {
            const values = Array.isArray(result.data) ? result.data : (result.data.rows || result.data.tables || []);
            const tables = values.map((item) => ({ code: item.code, label: item.name || item.displayCode || item.code }));
            this.setData({ tables: this.data.tables.concat(tables) });
        }
        return historyQuery;
    },

    onDate(event) {
        this.changeFilter(event.currentTarget.dataset.field, event.detail.value);
    },

    onTable(event) { this.changeFilter('tableIndex', Number(event.detail.value)); },
    onStatus(event) { this.changeFilter('statusIndex', Number(event.detail.value)); },

    changeFilter(field, value) {
        this.setData({ [field]: value, filtersDirty: true, error: '', filePath: '' });
    },

    clearFilters() {
        if (this.data.busy || this.data.exporting) return;
        this.setData({ dateFrom: '', dateTo: '', tableIndex: 0, statusIndex: 0, filtersDirty: true });
        this.query();
    },

    currentFilter() {
        const { statusIndex, tables, tableIndex, dateFrom, dateTo } = this.data;
        return {
            status: STATUS_OPTIONS[statusIndex].key,
            tableCode: tables[tableIndex].code,
            dateFrom: boundary(dateFrom),
            dateTo: boundary(dateTo, true),
        };
    },

    validDate(filter) {
        if (filter.dateFrom && filter.dateTo && filter.dateFrom > filter.dateTo) {
            this.setData({ error: '开始日期不能晚于结束日期' });
            return false;
        }
        return true;
    },

    searchHistory(filter, cursor, limit) {
        return store.service(filter.status === 'legacy' ? 'bill.legacyList' : 'bill.list', { ...filter, cursor, limit });
    },

    query() { return this.load(false); },
    loadMore() { return this.load(true); },

    async load(append) {
        if (this.data.busy || this.data.exporting || (append && (!this.data.cursor || this.data.filtersDirty))) return;
        const filter = append ? this.filter : this.currentFilter();
        if (!this.validDate(filter)) return;
        this.setData({ busy: true, error: '', ...(append ? {} : { filePath: '' }) });
        try {
            const result = await this.searchHistory(filter, append ? this.data.cursor : '', 25);
            if (result.error) this.setData({ error: result.error.message });
            else {
                this.filter = filter;
                const found = result.data.rows.map(decorate);
                this.setData({
                    rows: append ? this.data.rows.concat(found) : found,
                    cursor: result.data.nextCursor || '',
                    hasQueried: true,
                    filtersDirty: false,
                });
            }
        } finally {
            this.setData({ busy: false });
        }
    },

    onPullDownRefresh() { this.query().finally(() => wx.stopPullDownRefresh()); },

    goBill(event) {
        const { id, status } = event.currentTarget.dataset;
        if (id) wx.navigateTo({ url: '/pages/admin-bill/admin-bill?id=' + encodeURIComponent(id) + (status === 'legacy' ? '&legacy=1' : '') });
    },

    async exportBills() {
        if (this.data.exporting || this.data.busy) return;
        const filter = this.currentFilter();
        if (!this.validDate(filter)) return;
        this.setData({ exporting: true, error: '', filePath: '' });
        try {
            const bills = [];
            const cursors = new Set();
            let cursor = '';
            do {
                const result = await this.searchHistory(filter, cursor, 80);
                if (result.error) throw new Error(result.error.message);
                const rows = result.data.rows;
                if (filter.status === 'legacy') bills.push(...rows);
                else {
                    for (let i = 0; i < rows.length; i += 8) {
                        const details = await Promise.all(rows.slice(i, i + 8).map((row) => store.service('bill.detail', { billId: row._id })));
                        const failed = details.find((detail) => detail.error);
                        if (failed) throw new Error(failed.error.message);
                        bills.push(...details.map((detail) => detail.data.bill));
                    }
                }
                cursor = result.data.nextCursor || '';
                if (cursor && cursors.has(cursor)) throw new Error('账单分页未完成，请缩小日期范围后重试');
                if (cursor) cursors.add(cursor);
            } while (cursor);
            if (!bills.length) {
                this.setData({ error: '当前筛选范围没有可导出的账单' });
                return;
            }
            const fs = wx.getFileSystemManager();
            const time = Date.now();
            const path = wx.env.USER_DATA_PATH + '/小火锅账单-' + time + '.json';
            fs.writeFileSync(path, JSON.stringify({ exportedAt: new Date(time).toISOString(), currency: 'CNY-fen', filter, bills }, null, 2), 'utf8');
            this.setData({ filePath: path });
            this.shareExport();
        } catch (err) {
            this.setData({ error: err.message || '导出失败，请重试' });
        } finally {
            this.setData({ exporting: false });
        }
    },

    shareExport() {
        const path = this.data.filePath;
        if (!path) return;
        if (wx.shareFileMessage) {
            wx.shareFileMessage({
                filePath: path,
                fileName: path.split('/').pop(),
                fail: (err) => {
                    if (!String(err.errMsg || '').includes('cancel')) this.shareFallback(path);
                },
            });
            return;
        }
        this.shareFallback(path);
    },

    shareFallback(path) {
        const fs = wx.getFileSystemManager();
        try {
            const text = fs.readFileSync(path, 'utf8');
            if (text.length <= 100000) {
                wx.setClipboardData({
                    data: text,
                    success: () => wx.showToast({ title: '账单备份已复制', icon: 'none' }),
                    fail: () => this.setData({ error: '复制失败，请重试分享备份文件' }),
                });
                return;
            }
            this.setData({ error: '当前设备无法分享大文件，请缩小日期范围后重试' });
        } catch (err) {
            this.setData({ error: err.message || '读取备份失败' });
        }
    },
});
