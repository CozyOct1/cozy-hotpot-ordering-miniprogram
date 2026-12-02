const app = getApp();
const store = require('../../utils/store');
const { decorate } = require('../../utils/merchant-bills');

const OWNER_LINKS = {
    dishes: '/pages/admin-dishes/admin-dishes',
    tables: '/pages/admin-tables/admin-tables',
    team: '/pages/admin-team/admin-team',
    settings: '/pages/admin-settings/admin-settings',
    history: '/pages/admin-history/admin-history',
};
const TABLE_REFRESH_MS = 30000;
const BILL_REFRESH_MS = 4000;

Page({
    data: {
        loaded: false,
        role: '',
        name: '',
        hasOwner: false,
        identityName: '',
        credential: '',
        busy: false,
        error: '',
        identityError: '',
        mode: '',
        tables: [],
        testTables: [],
        activeCount: 0,
        waitingCount: 0,
        loadedBills: false,
        billError: '',
    },

    async onShow() {
        this.visible = true;
        const visit = this.visit = (this.visit || 0) + 1;
        await app.ready();
        if (this.visit !== visit) return;
        this.setData({ mode: store.getMode() });
        await this.refreshIdentity();
    },

    onHide() { this.stop(); },
    onUnload() { this.stop(); },

    stop() {
        this.visible = false;
        this.visit += 1;
        clearInterval(this.timer);
        this.timer = null;
    },

    async refreshIdentity() {
        clearInterval(this.timer);
        this.timer = null;
        const visit = this.visit;
        const result = await store.service('merchant.status');
        if (!this.visible || this.visit !== visit) return;
        if (result.error) {
            this.setData({ loaded: true, role: '', identityError: result.error.message, credential: '' });
            return;
        }
        const identity = result.data;
        this.setData({
            loaded: true,
            role: identity.role || '',
            name: identity.name || '',
            hasOwner: !!identity.hasOwner,
            error: '',
            identityError: '',
            ...(identity.role ? {} : { tables: [], testTables: [], loadedBills: false }),
        });
        if (identity.role) {
            if (this.billRequest && this.billRequest.visit === visit) {
                return;
            }
            await this.refreshBills(true);
            if (this.visible && this.visit === visit && this.data.role && !this.timer) {
                this.timer = setInterval(() => this.refreshBills(), BILL_REFRESH_MS);
            }
        }
    },

    async refreshBills(force = false) {
        if (!this.visible || !this.data.role) return;
        const visit = this.visit;
        if (this.billRequest && this.billRequest.visit === visit) return this.billRequest.promise;
        const request = { visit, promise: this.readDashboard(visit, force) };
        this.billRequest = request;
        try {
            await request.promise;
        } finally {
            if (this.billRequest === request) this.billRequest = null;
        }
    },

    async readDashboard(visit, force) {
        try {
            const cache = !force && this.tableCache && this.tableCache.until > Date.now() ? this.tableCache : null;
            const requests = [cache ? { data: cache.tables } : store.listTables(), this.openBills(visit)];
            const [tablesResult, billsResult] = await Promise.all(requests);
            if (this.visit !== visit) return;
            const failure = tablesResult.error || billsResult.error;
            if (failure) {
                if (failure.code === 'FORBIDDEN' || failure.code === 'UNAUTHORIZED') {
                    clearInterval(this.timer);
                    this.timer = null;
                    this.tableCache = null;
                    this.dashboardSnapshot = '';
                    this.setData({
                        role: '', tables: [], testTables: [], loadedBills: false, identityError: failure.message,
                    });
                } else if (failure.message !== this.data.billError) {
                    this.setData({ billError: failure.message });
                }
                return;
            }
            const cloudTables = tablesResult.data;
            if (!cache) this.tableCache = { tables: cloudTables, until: Date.now() + TABLE_REFRESH_MS };
            const bills = billsResult.data.rows || [];
            const snapshot = JSON.stringify([
                cloudTables.map(({ _id, name, displayCode, enabled }) => [_id, name, displayCode, enabled]),
                bills.map(({ _id, revision, pendingCount, total, persons }) => [_id, revision, pendingCount, total, persons]),
            ]);
            if (snapshot === this.dashboardSnapshot && this.data.loadedBills && !this.data.billError) return;
            this.dashboardSnapshot = snapshot;
            const byCode = new Map(bills.map((bill) => [bill.tableCode, bill]));
            const tables = cloudTables.filter((table) => table.enabled !== false).map((table) => ({
                _id: table._id, code: table.code, title: table.name || table.displayCode || table.code,
                displayCode: table.displayCode || table.code, bill: decorate(byCode.get(table.code)),
            }));
            // 暂停营业的旧桌仍可能有历史版本创建的用餐会话。
            const codes = new Set(tables.map((table) => table.code));
            const testTables = [];
            bills.filter((bill) => !codes.has(bill.tableCode)).forEach((bill) => {
                const detail = decorate(bill);
                const row = { _id: bill.tableCode, title: detail.tableLabel, bill: detail };
                const isTest = bill.table?.isTest === true || bill.tableCode === 'TEST02';
                (isTest ? testTables : tables).push(row);
            });
            this.setData({
                tables, testTables, loadedBills: true, billError: '',
                activeCount: tables.filter((table) => table.bill).length,
                waitingCount: tables.reduce((sum, table) => sum + (table.bill ? table.bill.pendingCount : 0), 0),
            });
        } catch (error) {
            if (this.visit === visit) this.setData({ billError: error.message || '未能刷新桌账，请重试' });
        }
    },

    async openBills(visit) {
        const rows = [];
        const cursors = new Set();
        let cursor = '';
        do {
            const result = await store.service('bill.list', { status: 'open', limit: 99, cursor });
            if (result.error) return result;
            rows.push(...result.data.rows);
            cursor = result.data.nextCursor;
            if (cursor && cursors.has(cursor)) throw new Error('桌账分页未完成，请重新刷新');
            if (cursor) cursors.add(cursor);
        } while (cursor && this.visit === visit);
        return { data: { rows }, error: null };
    },

    retryBills() { return this.refreshBills(true); },

    onPullDownRefresh() {
        const operation = this.data.role ? this.refreshBills(true) : this.refreshIdentity();
        operation.finally(() => wx.stopPullDownRefresh());
    },

    inputName(event) { this.setData({ identityName: event.detail.value }); },
    inputCredential(event) { this.setData({ credential: event.detail.value, error: '' }); },

    async connect() {
        if (this.data.busy) return;
        const name = this.data.identityName.trim();
        const credential = this.data.credential.trim();
        if (!name || !credential) {
            this.setData({ error: this.data.hasOwner ? '请填写称呼和邀请码' : '请填写称呼和门店设定的管理员口令' });
            return;
        }
        this.setData({ busy: true, error: '' });
        const visit = this.visit;
        try {
            const result = this.data.hasOwner
                ? await store.service('merchant.join', { code: credential, name })
                : await store.service('merchant.claim', { pin: credential, name });
            if (this.visit !== visit) return;
            if (result.error) {
                this.setData({ error: result.error.message });
                return;
            }
            this.setData({ credential: '' });
            await this.refreshIdentity();
        } finally {
            this.setData({ busy: false });
        }
    },

    openBill(event) {
        const id = event.currentTarget.dataset.id;
        if (id) wx.navigateTo({ url: '/pages/admin-bill/admin-bill?id=' + encodeURIComponent(id) });
    },

    ownerPage(event) {
        const route = OWNER_LINKS[event.currentTarget.dataset.page];
        if (this.data.role === 'owner' && route) wx.navigateTo({ url: route });
    },
});
