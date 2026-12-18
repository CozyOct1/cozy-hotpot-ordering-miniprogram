const app = getApp();
const store = require('../../utils/store');
const { decorate } = require('../../utils/merchant-bills');
const settlementRecovery = require('../../utils/settlement-recovery');
const alerts = require('../../utils/merchant-alerts');
const { requestNotifySubscription } = require('../../utils/merchant-subscribe');

const OWNER_LINKS = {
    dishes: '/pages/admin-dishes/admin-dishes',
    tables: '/pages/admin-tables/admin-tables',
    team: '/pages/admin-team/admin-team',
    settings: '/pages/admin-settings/admin-settings',
    history: '/pages/admin-history/admin-history',
};
const TABLE_REFRESH_MS = 30000;
const BILL_REFRESH_MS = 4000;

function tablePriority(table) {
    if (!table.bill) return 2;
    return table.bill.pendingCount > 0 ? 0 : 1;
}

function compareTables(first, second) {
    return tablePriority(first) - tablePriority(second);
}

Page({
    data: {
        loaded: false,
        role: '',
        name: '',
        joinMode: '',
        identityName: '',
        credential: '',
        busy: false,
        error: '',
        identityError: '',
        mode: '',
        tables: [],
        pendingTables: [],
        pendingSettlements: [],
        testTables: [],
        tableFilter: 'all',
        activeCount: 0,
        waitingCount: 0,
        loadedBills: false,
        billError: '',
        refreshingBills: false,
        liveAlert: '',
        liveAlertBillId: '',
        notifyEnabled: false,
    },

    onLoad(options = {}) {
        const code = typeof options.invite === 'string' ? options.invite.trim().toUpperCase() : '';
        this.inviteCode = /^[A-F0-9]{10}$/.test(code) ? code : '';
        this.ownerSetup = options.setup === '1';
    },

    async onShow() {
        this.visible = true;
        const visit = this.visit = (this.visit || 0) + 1;
        this.setData({ loaded: false, refreshingBills: false });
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
            this.resetAlerts();
            this.setData({ loaded: true, role: '', joinMode: '', identityError: result.error.message, credential: '' });
            return;
        }
        const identity = result.data;
        const identityKey = (identity.role || '') + '|' + (identity.name || '');
        if (!identity.role || (this.alertIdentity && this.alertIdentity !== identityKey)) this.resetAlerts();
        this.alertIdentity = identityKey;
        let joinMode = '';
        if (!identity.role) {
            if (identity.hasOwner && this.inviteCode) joinMode = 'staff';
            else if (!identity.hasOwner && this.ownerSetup) joinMode = 'owner';
        }
        this.setData({
            loaded: true,
            role: identity.role || '',
            name: identity.name || '',
            pendingSettlements: settlementRecovery.list(identity),
            joinMode,
            error: '',
            identityError: '',
            ...(identity.role ? {} : { tables: [], pendingTables: [], testTables: [], loadedBills: false }),
        });
        if (identity.role) {
            if (this.billRequest && this.billRequest.visit === visit) {
                return;
            }
            await this.refreshBills(true);
            if (this.visible && this.visit === visit && this.data.role && !this.timer) {
                this.timer = setInterval(() => this.refreshBills(), BILL_REFRESH_MS);
            }
            this.requestSubscription(identity);
        }
    },

    // 每次进入工作台请求一次订阅授权（微信规定一次授权只能推送一条）。
    async requestSubscription(identity) {
        const visit = this.visit;
        try {
            const result = await requestNotifySubscription(store);
            if (this.visit !== visit || !result.accepted) return;
            this.setData({ notifyEnabled: true });
        } catch (error) { /* 订阅失败不影响工作台 */ }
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
                    this.resetAlerts();
                    this.setData({
                        role: '', tables: [], pendingTables: [], testTables: [], loadedBills: false, identityError: failure.message,
                    });
                } else if (failure.message !== this.data.billError) {
                    this.setData({ billError: failure.message });
                }
                return;
            }
            const cloudTables = tablesResult.data;
            if (!cache) this.tableCache = { tables: cloudTables, until: Date.now() + TABLE_REFRESH_MS };
            const bills = billsResult.data.rows || [];
            this.notifyNewOrders(bills, cloudTables);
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
            tables.sort(compareTables);
            testTables.sort(compareTables);
            const pendingTables = tables.filter((table) => table.bill && table.bill.pendingCount > 0);
            this.setData({
                tables, testTables, pendingTables,
                loadedBills: true, billError: '',
                activeCount: tables.filter((table) => table.bill).length,
                waitingCount: pendingTables.reduce((sum, table) => sum + table.bill.pendingCount, 0),
            });
        } catch (error) {
            if (this.visit === visit) this.setData({ billError: error.message || '未能刷新桌账，请重试' });
        }
    },

    resetAlerts() {
        alerts.resetTracker(this.alertTracker);
        this.alertIdentity = '';
        if (this.data.liveAlert || this.data.liveAlertBillId) this.setData({ liveAlert: '', liveAlertBillId: '' });
    },

    notifyNewOrders(bills, cloudTables) {
        if (!this.alertTracker) this.alertTracker = alerts.createTracker();
        const labels = new Map((cloudTables || []).map((table) => [table.code, table.name || table.displayCode || table.code]));
        const active = bills.filter((bill) => (!bill.status || bill.status === 'open')
            && !(bill.table && bill.table.isTest === true) && bill.tableCode !== 'TEST02')
            .map((bill) => ({
                ...bill,
                tableLabel: labels.get(bill.tableCode)
                    || (bill.table && (bill.table.name || bill.table.displayCode)) || bill.tableCode || '',
            }));
        const fresh = alerts.trackBills(this.alertTracker, active);
        if (!fresh.length) return;
        const message = alerts.describeAlerts(fresh);
        this.setData({ liveAlert: message, liveAlertBillId: fresh[fresh.length - 1].billId });
        alerts.announce(message);
    },

    dismissAlert() {
        this.setData({ liveAlert: '', liveAlertBillId: '' });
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

    async retryBills() {
        if (this.data.refreshingBills) return;
        const visit = this.visit;
        this.setData({ refreshingBills: true });
        try {
            if (this.billRequest && this.billRequest.visit === visit) await this.billRequest.promise;
            if (this.visit === visit) await this.refreshBills(true);
        } finally {
            if (this.visit === visit) this.setData({ refreshingBills: false });
        }
    },

    filterTables(event) {
        const { filter } = event.currentTarget.dataset;
        if (filter === 'all' || filter === 'pending') this.setData({ tableFilter: filter });
    },

    togglePendingTables() {
        this.setData({ tableFilter: this.data.tableFilter === 'pending' ? 'all' : 'pending' });
    },

    onPullDownRefresh() {
        const operation = this.data.role ? this.refreshBills(true) : this.refreshIdentity();
        operation.finally(() => wx.stopPullDownRefresh());
    },

    inputName(event) { this.setData({ identityName: event.detail.value }); },
    inputCredential(event) { this.setData({ credential: event.detail.value, error: '' }); },

    async connect() {
        const { busy, joinMode } = this.data;
        if (busy || !joinMode || this.data.role) return;
        const joining = joinMode === 'staff';
        const name = this.data.identityName.trim();
        const credential = joining ? this.inviteCode : this.data.credential.trim();
        if (!name || !credential) {
            this.setData({ error: joining ? '请填写工作台称呼' : '请填写称呼和门店管理员口令' });
            return;
        }
        this.setData({ busy: true, error: '' });
        const visit = this.visit;
        try {
            const result = joining
                ? await store.service('merchant.join', { code: credential, name })
                : await store.service('merchant.claim', { pin: credential, name });
            if (this.visit !== visit) return;
            if (result.error) {
                this.setData({ error: result.error.message });
                return;
            }
            if (joining) this.inviteCode = '';
            this.setData({ credential: '' });
            await this.refreshIdentity();
        } finally {
            this.setData({ busy: false });
        }
    },

    goProfile() { wx.switchTab({ url: '/pages/profile/profile' }); },

    openBill(event) {
        const id = event.currentTarget.dataset.id;
        if (id) wx.navigateTo({ url: '/pages/admin-bill/admin-bill?id=' + encodeURIComponent(id) });
    },

    ownerPage(event) {
        const route = OWNER_LINKS[event.currentTarget.dataset.page];
        if (this.data.role === 'owner' && route) wx.navigateTo({ url: route });
    },
});
