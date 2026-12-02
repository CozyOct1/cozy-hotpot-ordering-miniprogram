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

    global.wx = {
        ...(useHttps ? {
            login({ success }) {
                loginCount += 1;
                success({ code: memory.issueLoginCode(actor) });
            },
            request({ url, method, data, header, success, fail }) {
                assert.equal(url, endpoint);
                assert.equal(method, 'POST');
                memory.httpRequest(data, header).then(success, fail);
            },
        } : {
            cloud: { init() {}, callFunction({ data }) {
                return memory.call(actor, data.action, data.payload).then((result) => ({ result }));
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
        navigateTo(info) { navigation.push(info.url); },
        showToast() {},
    };
    global.getApp = () => ({ ready: () => Promise.resolve() });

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
        const { store, dashboard: main } = await openClient(owner);
        assert.equal(main.data.role, '');
        main.inputName({ detail: { value: '店主甲' } });
        main.inputCredential({ detail: { value: 'integration-owner-pin' } });
        await main.connect();
        assert.equal(main.data.role, 'owner');
        assert.equal(main.data.tables.length, 11);
        main.ownerPage({ currentTarget: { dataset: { page: 'team' } } });
        assert.equal(navigation.pop(), '/pages/admin-team/admin-team');

        const invite = await store.service('merchant.invite');
        assert.equal(invite.error, null);
        main.onHide();
        const { dashboard: second } = await openClient(staff);
        assert.equal(second.data.hasOwner, true);
        second.inputName({ detail: { value: '店员乙' } });
        second.inputCredential({ detail: { value: invite.data.code } });
        await second.connect();
        assert.equal(second.data.role, 'staff');
        second.ownerPage({ currentTarget: { dataset: { page: 'team' } } });
        assert.equal(navigation.length, 0);
        second.onHide();
        const { dashboard: reopened } = await openClient(owner);
        assert.equal(reopened.data.role, 'owner');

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
        detail.onLoad({ id });
        detail.visible = true;
        await detail.refresh();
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
        detail.openSettlement();
        await detail.mutate('bill.settle', { received: 1990, reason: '抹零', discardCart: true }, detail.editContext);
        assert.equal(detail.data.bill.received, 1990);
        assert.equal(detail.data.bill.statusText, '已结算');

        const history = capturePage('../miniprogram/pages/admin-history/admin-history');
        await history.onLoad();
        assert.equal(history.data.rows.find((item) => item._id === id).receivedText, '¥19.90');
        await history.exportBills();
        assert.equal(shared.length, 1);
        const backup = JSON.parse(files.get(shared[0].filePath));
        assert.equal(backup.currency, 'CNY-fen');
        assert.equal(backup.bills[0]._id, id);
        assert.equal(backup.bills[0].batches[0].items[0].name, pot.name);
        assert.ok(backup.bills[0].events.some((event) => event.kind === 'settled' && event.actor === '店主甲'));
        if (useHttps) assert.equal(loginCount, 3);
    } finally {
        dashboards.forEach((dashboard) => dashboard.onUnload());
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
