const assert = require('node:assert/strict');
const test = require('node:test');
const { createMemoryApp } = require('./hotpot-memory-app');
const config = require('../miniprogram/utils/config');
const seed = require('../miniprogram/utils/seed');

function capturePage(path) {
    let page;
    global.Page = (settings) => {
        page = {
            ...settings,
            data: structuredClone(settings.data),
            setData(patch) { Object.assign(this.data, patch); },
        };
    };
    try {
        delete require.cache[require.resolve(path)];
        require(path);
    } finally {
        delete global.Page;
    }
    return page;
}

function clearClientStore() {
    delete require.cache[require.resolve('../miniprogram/utils/store')];
    delete require.cache[require.resolve('../miniprogram/utils/cloud-store')];
    delete require.cache[require.resolve('../miniprogram/utils/merchant-ui')];
}

async function exerciseMerchantPages(testContext, useHttps) {
    const memory = createMemoryApp({}, { httpTest: useHttps ? testContext : undefined });
    const pin = process.env.ADMIN_PIN;
    const previousUrl = config.HTTP_API_URL;
    const previousEnv = config.ENV_ID;
    const endpoint = 'https://hotpot.example.invalid/hotpot';
    config.HTTP_API_URL = useHttps ? endpoint : '';
    config.ENV_ID = 'test-cloud-environment';
    process.env.ADMIN_PIN = 'integration-owner-pin';
    const owner = 'page-owner';
    const staff = 'page-staff';
    const diner = 'page-diner';
    let actor = owner;
    let loginCount = 0;
    const files = new Map();
    const shared = [];
    const navigation = [];
    const dashboards = [];
    const billPages = [];
    const storage = new Map();
    const settlementRequests = [];
    let interruptAfter;

    function transportResult(input, result) {
        if (input.action === 'bill.settle') settlementRequests.push(structuredClone(input.payload));
        if (input.action === interruptAfter) {
            interruptAfter = '';
            throw new Error('test connection interrupted');
        }
        return result;
    }

    global.wx = {
        ...(useHttps ? {
            login({ success }) {
                loginCount += 1;
                success({ code: memory.issueLoginCode(actor) });
            },
            request({ url, method, data, header, success, fail }) {
                assert.equal(url, endpoint);
                assert.equal(method, 'POST');
                memory.httpRequest(data, header).then((result) => transportResult(data, result)).then(success, fail);
            },
        } : {
            cloud: { init() {}, callFunction({ data }) {
                return memory.call(actor, data.action, data.payload).then((result) => ({ result: transportResult(data, result) }));
            } },
        }),
        env: { USER_DATA_PATH: '/emulated-files' },
        getFileSystemManager() {
            return {
                writeFileSync: (path, content) => files.set(path, content),
                readFileSync: (path) => files.get(path),
            };
        },
        shareFileMessage(info) { shared.push(info); },
        getStorageSync(key) { return storage.get(key); },
        setStorageSync(key, value) { storage.set(key, structuredClone(value)); },
        showModal({ success }) { success({ confirm: true }); },
        navigateTo(info) { navigation.push(info.url); },
        showToast() {},
        getAccountInfoSync() {
            return { miniProgram: { version: '2.1.1', envVersion: 'release' } };
        },
    };
    global.getApp = () => ({ globalData: { shopName: config.SHOP_NAME }, ready: () => Promise.resolve() });

    async function openClient(openid) {
        actor = openid;
        clearClientStore();
        const store = require('../miniprogram/utils/store');
        assert.equal((await store.init()).mode, 'cloud');
        const dashboard = capturePage('../miniprogram/pages/admin/admin');
        dashboards.push(dashboard);
        await dashboard.onShow();
        return { store, dashboard };
    }

    try {
        const { dashboard: main } = await openClient(owner);
        assert.equal(main.data.joinMode, '');
        main.onLoad({ setup: '1' });
        await main.refreshIdentity();
        assert.equal(main.data.joinMode, 'owner');
        main.inputName({ detail: { value: '店主甲' } });
        main.inputCredential({ detail: { value: 'integration-owner-pin' } });
        await main.connect();
        assert.equal(main.data.role, 'owner');
        assert.equal(main.data.tables.length, 11);
        const ownerProfile = capturePage('../miniprogram/pages/profile/profile');
        await ownerProfile.onShow();
        assert.equal(ownerProfile.data.canManage, true);
        assert.equal(ownerProfile.data.versionText, 'v2.1.1 · 正式版');
        interruptAfter = 'merchant.status';
        await ownerProfile.onShow();
        assert.equal(ownerProfile.data.canManage, false);
        assert.equal(ownerProfile.data.roleCheckFailed, true);
        await ownerProfile.checkRole();
        assert.equal(ownerProfile.data.canManage, true);
        assert.equal(ownerProfile.data.roleCheckFailed, false);
        main.ownerPage({ currentTarget: { dataset: { page: 'team' } } });
        assert.equal(navigation.pop(), '/pages/admin-team/admin-team');

        const team = capturePage('../miniprogram/pages/admin-team/admin-team');
        await team.loadTeam();
        await team.createInvite();
        const [ready] = team.data.invites;
        assert.equal(ready.canShare, true);
        const inviteEvent = { from: 'button', target: { id: 'share-staff-invite-' + ready.inviteId, dataset: { invite: ready.inviteId } } };
        team.onUnload();

        const restoredTeam = capturePage('../miniprogram/pages/admin-team/admin-team');
        await restoredTeam.loadTeam();
        assert.equal(restoredTeam.data.invites[0].canShare, true);
        assert.equal(restoredTeam.onShareAppMessage({ ...inviteEvent, from: 'menu' }).path, '/pages/home/home');
        const invite = restoredTeam.onShareAppMessage(inviteEvent);
        assert.match(invite.path, /^\/pages\/admin\/admin\?invite=[A-F0-9]{10}$/);
        const inviteQuery = Object.fromEntries(new URLSearchParams(invite.path.split('?')[1]));
        assert.equal(JSON.stringify(restoredTeam.data).includes(inviteQuery.invite), false);

        const cancellable = await memory.call(owner, 'merchant.invite');
        await restoredTeam.loadTeam();
        const { inviteId: cancelledId, code: cancelledCode } = cancellable.data;
        const otherDeviceInvite = restoredTeam.data.invites.find((row) => row.inviteId === cancelledId);
        assert.equal(otherDeviceInvite.canShare, false);
        const forbidden = await memory.call(diner, 'merchant.cancelInvite', { inviteId: ready.inviteId });
        assert.equal(forbidden.code, 'FORBIDDEN');
        await restoredTeam.cancelInvite({ currentTarget: { dataset: { invite: cancelledId } } });
        assert.equal(restoredTeam.data.invites.some((row) => row.inviteId === cancelledId), false);
        const cancelledJoin = await memory.call(diner, 'merchant.join', { name: '未绑定微信', code: cancelledCode });
        assert.equal(cancelledJoin.code, 'INVITE_INACTIVE');
        restoredTeam.onUnload();
        main.onHide();
        const { dashboard: second } = await openClient(staff);
        assert.equal(second.data.joinMode, '');
        const staffProfile = capturePage('../miniprogram/pages/profile/profile');
        await staffProfile.onShow();
        assert.equal(staffProfile.data.canManage, false);
        assert.equal(staffProfile.data.roleCheckFailed, false);
        staffProfile.openAdmin();
        assert.equal(navigation.length, 0);
        second.inputName({ detail: { value: '店员乙' } });
        await second.connect();
        assert.equal(second.data.role, '');
        second.onLoad({ setup: '1' });
        await second.refreshIdentity();
        assert.equal(second.data.joinMode, '');
        second.onLoad(inviteQuery);
        await second.refreshIdentity();
        assert.equal(second.data.joinMode, 'staff');
        assert.equal(second.data.credential, '');
        await second.connect();
        assert.equal(second.data.role, 'staff');
        await staffProfile.onShow();
        assert.equal(staffProfile.data.canManage, true);
        second.ownerPage({ currentTarget: { dataset: { page: 'team' } } });
        assert.equal(navigation.length, 0);
        second.onHide();

        const { dashboard: primary } = await openClient(owner);
        const primaryTeam = capturePage('../miniprogram/pages/admin-team/admin-team');
        await primaryTeam.loadTeam();
        assert.equal(primaryTeam.data.isPrimaryOwner, true);
        const newOwner = primaryTeam.data.members.find((person) => person.role === 'staff');
        const memberEvent = { currentTarget: { dataset: { id: newOwner.memberId } } };
        await primaryTeam.changeMemberRole(memberEvent);
        assert.equal(primaryTeam.data.members.find((person) => person.memberId === newOwner.memberId).role, 'owner');
        await primaryTeam.createInvite();
        const ownerInviteId = primaryTeam.data.invites.find((row) => row.canShare).inviteId;
        primaryTeam.onUnload();
        primary.onHide();

        const { dashboard: coOwner } = await openClient(staff);
        assert.equal(coOwner.data.role, 'owner');
        const coOwnerTeam = capturePage('../miniprogram/pages/admin-team/admin-team');
        await coOwnerTeam.loadTeam();
        assert.equal(coOwnerTeam.data.isPrimaryOwner, false);
        assert.equal(coOwnerTeam.data.invites.find((row) => row.inviteId === ownerInviteId).canShare, false);
        await coOwnerTeam.changeMemberRole(memberEvent);
        assert.equal(coOwnerTeam.data.members.find((person) => person.memberId === newOwner.memberId).role, 'owner');
        coOwnerTeam.onUnload();
        coOwner.onHide();

        const { dashboard: reopened } = await openClient(owner);
        assert.equal(reopened.data.role, 'owner');
        const rebinding = capturePage('../miniprogram/pages/admin-team/admin-team');
        await rebinding.loadTeam();
        await rebinding.changeMemberRole(memberEvent);
        assert.equal(rebinding.data.members.find((person) => person.memberId === newOwner.memberId).role, 'staff');
        assert.equal((await memory.call(staff, 'merchant.status')).data.role, 'staff');
        rebinding.onUnload();

        const tableCode = '1001';
        const pot = seed.DISHES.find((dish) => dish._id === 'dish_pot_002');
        const initial = await memory.call(diner, 'bill.view', { tableCode });
        const opened = await memory.call(diner, 'bill.open', {
            tableCode, openToken: initial.data.openToken, persons: 2, requestId: 'native-open-1',
            pots: [{ dishId: pot._id, qty: 1, specOptions: [{ group: '锅型', label: '小锅' }] }],
        });
        assert.equal(opened.ok, true, opened.message);
        const id = opened.data.bill._id;
        await reopened.refreshBills();
        assert.equal(reopened.data.tables.find((table) => table.code === tableCode).bill._id, id);
        assert.equal(reopened.data.waitingCount, 1);
        reopened.openBill({ currentTarget: { dataset: { id } } });
        assert.match(navigation.pop(), /\/pages\/admin-bill\/admin-bill\?id=bill_/);

        const detail = capturePage('../miniprogram/pages/admin-bill/admin-bill');
        billPages.push(detail);
        detail.onLoad({ id });
        await detail.onShow();
        assert.equal(detail.data.bill.tableCode, tableCode);
        assert.equal(detail.data.bill.pendingCount, 1);
        detail.openSettlement();
        assert.equal(detail.data.editor, '');
        const batchId = detail.data.bill.batches[0]._id;
        await detail.mutate('bill.accept', { batchId });
        assert.equal(detail.data.bill.pendingCount, 0);
        detail.openSettlement();
        assert.equal(detail.data.editor, 'settle');
        assert.equal(detail.data.fieldValue, '20.00');
        const staleContext = detail.editContext;
        const cart = await memory.call(diner, 'bill.cart', {
            tableCode, billId: id, requestId: 'changed-during-settlement', item: { dishId: 'dish_3_001' }, delta: 1,
        });
        assert.equal(cart.ok, true, cart.message);
        await detail.mutate('bill.settle', { received: 1990, reason: '抹零' }, staleContext);
        assert.equal(detail.data.editor, '');
        assert.match(detail.data.error, /桌账已更新/);
        assert.equal(detail.data.bill.cartCount, 1);
        detail.onHide();
        reopened.onHide();
        const { dashboard: staffShift } = await openClient(staff);
        const cashier = capturePage('../miniprogram/pages/admin-bill/admin-bill');
        billPages.push(cashier);
        cashier.onLoad({ id });
        await cashier.onShow();
        cashier.openSettlement();
        if (!useHttps) interruptAfter = 'bill.settle';
        const original = cashier.mutate('bill.settle', { received: 1990, reason: '抹零', discardCart: true, channel: 'offline' }, cashier.editContext);
        cashier.onUnload();
        await original;
        const submitted = settlementRequests.at(-1);
        assert.ok(submitted.actorId);
        assert.equal((await memory.call(staff, 'bill.detail', { billId: id })).code, 'FORBIDDEN');
        assert.equal((await memory.call(owner, 'bill.settle', submitted)).code, 'FORBIDDEN');
        await staffShift.refreshIdentity();
        assert.deepEqual(staffShift.data.pendingSettlements.map((row) => row.billId), [id]);
        assert.equal(staffShift.data.tables.find((row) => row.code === tableCode).bill, null);
        const recoveryPath = '../miniprogram/utils/settlement-recovery';
        const otherIdentity = (await memory.call(owner, 'merchant.status')).data;
        assert.deepEqual(require(recoveryPath).list(otherIdentity), []);
        delete require.cache[require.resolve(recoveryPath)];
        const restoredCashier = capturePage('../miniprogram/pages/admin-bill/admin-bill');
        billPages.push(restoredCashier);
        restoredCashier.onLoad({ id });
        interruptAfter = 'merchant.status';
        await restoredCashier.onShow();
        assert.equal(restoredCashier.data.settlementPending, false);
        assert.equal(restoredCashier.data.pendingReceivedText, '');
        await restoredCashier.retryBill();
        assert.equal(restoredCashier.data.settlementPending, true);
        assert.equal(restoredCashier.data.pendingReceivedText, '¥19.90');
        assert.equal(restoredCashier.data.bill, null);
        await restoredCashier.confirmSettlementResult();
        assert.deepEqual(settlementRequests.at(-1), submitted);
        assert.equal(restoredCashier.data.settlementPending, false);
        assert.equal(restoredCashier.data.bill.received, 1990);
        assert.equal(restoredCashier.data.bill.statusText, '已结算');
        await staffShift.refreshIdentity();
        assert.deepEqual(staffShift.data.pendingSettlements, []);
        staffShift.onHide();
        await openClient(owner);

        const history = capturePage('../miniprogram/pages/admin-history/admin-history');
        await history.onLoad();
        assert.equal(history.data.rows.find((item) => item._id === id).receivedText, '¥19.90');
        await history.exportBills();
        assert.equal(shared.length, 1);
        const backup = JSON.parse(files.get(shared[0].filePath));
        assert.equal(backup.currency, 'CNY-fen');
        assert.equal(backup.bills[0]._id, id);
        assert.equal(backup.bills[0].batches[0].items[0].name, pot.name);
        assert.equal(backup.bills[0].events.filter((event) => event.kind === 'settled' && event.actor === '店员乙').length, 1);
        if (useHttps) assert.equal(loginCount, 7);
    } finally {
        dashboards.forEach((dashboard) => dashboard.onUnload());
        billPages.forEach((page) => page.onUnload());
        delete global.wx;
        delete global.getApp;
        config.HTTP_API_URL = previousUrl;
        config.ENV_ID = previousEnv;
        clearClientStore();
        if (pin === undefined) delete process.env.ADMIN_PIN;
        else process.env.ADMIN_PIN = pin;
    }
}

for (const transport of ['native', 'HTTPS']) {
    test(transport + ' merchant pages bind roles, settle a bill and export complete records',
        (testContext) => exerciseMerchantPages(testContext, transport === 'HTTPS'));
}
