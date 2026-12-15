/**
 * 本地交互预览的演示场景与测试身份。
 *
 * 所有演示数据都通过真实的云函数 HTTP 入口（内存数据库 + 模拟微信接口）写入，
 * 与正式云环境完全隔离：不读取 .env，不连接任何外部地址。
 */
const { createMemoryApp } = require('../hotpot-memory-app');
const seed = require('../../miniprogram/utils/seed');

const IDENTITIES = {
    customer: { id: 'customer', label: '顾客', openid: 'preview-customer' },
    staff: { id: 'staff', label: '店员', openid: 'preview-staff' },
    owner: { id: 'owner', label: '店主', openid: 'preview-owner' },
};
const DEFAULT_IDENTITY = 'customer';
const SEED_OWNER_PIN = 'preview-seed-pin';
const DINER_B = 'preview-diner-b';

const SCENE_TABLES = [
    { code: '1001', label: '1001 桌 · 用餐中（有待接单批次）', state: 'dining' },
    { code: '1002', label: '1002 桌 · 已结算（可重新开桌）', state: 'settled' },
    { code: '1003', label: '1003 桌 · 空桌（可开桌）', state: 'empty' },
    { code: '9999', label: '9999 · 无效桌码', state: 'invalid' },
];

/** 给 createMemoryApp({ httpTest }) 用的最小 node:test 兼容垫片。 */
function createStandaloneContext() {
    const cleanups = [];
    return {
        after(fn) { cleanups.push(fn); },
        mock: {
            method(target, name, implementation) {
                const original = target[name];
                target[name] = implementation;
                return { mock: { restore() { target[name] = original; } } };
            },
        },
        cleanup() { while (cleanups.length) cleanups.pop()(); },
    };
}

function pot(dishId) {
    return { dishId, qty: 1, specOptions: [{ group: '锅型', label: '小锅' }] };
}

async function seedDemoScene(app) {
    process.env.ADMIN_PIN = SEED_OWNER_PIN;
    const pass = async (openid, action, payload) => {
        const result = await app.call(openid, action, payload || {});
        if (!result.ok) throw new Error('预览数据初始化失败 ' + action + '：' + result.message);
        return result.data;
    };
    const owner = IDENTITIES.owner.openid;
    const staff = IDENTITIES.staff.openid;
    const customer = IDENTITIES.customer.openid;

    await pass(owner, 'merchant.claim', { pin: SEED_OWNER_PIN, name: '预览店主' });
    const invite = await pass(owner, 'merchant.invite', {});
    await pass(staff, 'merchant.join', { code: invite.code, name: '预览店员' });
    await pass(owner, 'merchant.initialize', { categories: seed.CATEGORIES, dishes: seed.DISHES, tables: seed.TABLES });
    await pass(owner, 'merchant.saveSettings', { condiments: 300, tableware: 100 });

    // 1001 桌：用餐中。锅底已接单，顾客随后发的一批菜保持「待接单」。
    const view1001 = await pass(customer, 'bill.view', { tableCode: '1001' });
    const opened1001 = await pass(customer, 'bill.open', {
        tableCode: '1001', persons: 2, pots: [pot('dish_pot_002')],
        openToken: view1001.openToken, requestId: 'seed-open-1001',
    });
    let bill1001 = (await pass(staff, 'bill.accept', {
        billId: opened1001.bill._id, revision: opened1001.bill.revision,
        batchId: opened1001.bill.batches[0]._id, requestId: 'seed-accept-open-1001',
    })).bill;
    bill1001 = (await pass(customer, 'bill.cart', {
        tableCode: '1001', billId: bill1001._id, item: { dishId: 'dish_6_001', qty: 1, specOptions: [] },
        delta: 1, requestId: 'seed-cart-1001-a',
    })).bill;
    bill1001 = (await pass(customer, 'bill.cart', {
        tableCode: '1001', billId: bill1001._id, item: { dishId: 'dish_3_001', qty: 1, specOptions: [] },
        delta: 1, requestId: 'seed-cart-1001-b',
    })).bill;
    await pass(customer, 'bill.send', {
        tableCode: '1001', billId: bill1001._id, cartRevision: bill1001.cartRevision, requestId: 'seed-send-1001',
    });

    // 1002 桌：上一轮已结算，桌台可重新开桌。
    const view1002 = await pass(DINER_B, 'bill.view', { tableCode: '1002' });
    const opened1002 = await pass(DINER_B, 'bill.open', {
        tableCode: '1002', persons: 2, pots: [pot('dish_pot_004')],
        openToken: view1002.openToken, requestId: 'seed-open-1002',
    });
    const accepted1002 = (await pass(staff, 'bill.accept', {
        billId: opened1002.bill._id, revision: opened1002.bill.revision,
        batchId: opened1002.bill.batches[0]._id, requestId: 'seed-accept-1002',
    })).bill;
    await pass(staff, 'bill.settle', {
        billId: accepted1002._id, revision: accepted1002.revision,
        received: accepted1002.total, requestId: 'seed-settle-1002',
    });

    // 1003 桌保持空桌。
}

function createPreviewApp() {
    const context = createStandaloneContext();
    const app = createMemoryApp({}, { httpTest: context, rejectParallelTransactionOperations: true });
    return { app, context };
}

module.exports = {
    IDENTITIES, DEFAULT_IDENTITY, SCENE_TABLES,
    createPreviewApp, seedDemoScene,
};
