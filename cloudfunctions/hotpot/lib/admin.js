/**
 * 管理端业务：口令校验、基础数据初始化、导出备份、菜品/分类/桌管理、桌码生成。
 * 所有入口都先过 checkPin，口令只在云函数环境变量，前端不保存。
 */
const core = require('./core');
const store = require('./db');

function guard(ctx) {
    return store.checkPin(ctx.pin);
}

/** 旧版客户端导入分类、菜品和桌台的入口。 */
async function bootstrap(p, ctx) {
    const check = guard(ctx);
    if (!check.ok) return core.failure(check.message);
    await Promise.all(['categories', 'dishes', 'tables', 'orders', 'sessions'].map(store.ensureCollection));
    const groups = [
        ['categories', p.categories],
        ['dishes', p.dishes],
        ['tables', p.tables],
    ];
    const tasks = [];
    for (let g = 0; g < groups.length; g++) {
        const name = groups[g][0];
        const rows = groups[g][1] || [];
        for (let i = 0; i < rows.length; i++) {
            const record = Object.assign({}, rows[i]);
            const id = record._id;
            delete record._id;
            tasks.push({ name: name, id: id, record: record });
        }
    }
    const BATCH = 10;
    for (let i = 0; i < tasks.length; i += BATCH) {
        await Promise.all(tasks.slice(i, i + BATCH).map((t) =>
            store.db().collection(t.name).doc(t.id).set({ data: t.record })
        ));
    }
    return core.success({ initialized: true, written: tasks.length });
}

async function exportData(p, ctx) {
    const check = guard(ctx);
    if (!check.ok) return core.failure(check.message);
    const data = {
        exportedAt: new Date().toISOString(),
        categories: await store.fetchAll('categories'),
        dishes: await store.fetchAll('dishes'),
        tables: await store.fetchAll('tables'),
        orders: await store.fetchAll('orders'),
    };
    return core.success(data);
}

const manageCollection = {
    'category.save': 'categories',
    'category.remove': 'categories',
    'dish.save': 'dishes',
    'dish.remove': 'dishes',
    'table.save': 'tables',
    'table.remove': 'tables',
};

async function manage(action, p, ctx) {
    const check = guard(ctx);
    if (!check.ok) return core.failure(check.message);
    const name = manageCollection[action];

    if (action === 'category.save') {
        if (!p.name) return core.failure('请填写分类名称');
        return core.success(await store.upsert(name, p, { sort: 99, enabled: true }));
    }
    if (action === 'dish.save') {
        if (!p.name) return core.failure('请填写菜品名称');
        if (!p.categoryId) return core.failure('请选择菜品分类');
        if (Number(p.price) < 0 || p.price === '') return core.failure('请填写正确的价格');
        const next = Object.assign({}, p, { price: Math.round(Number(p.price)) });
        return core.success(await store.upsert(name, next, { image: '', desc: '', tag: '', specs: [], sort: 99, enabled: true }));
    }
    if (action === 'table.save') {
        const code = core.cleanText(p.code, 20);
        if (!core.isTableCodeValid(code)) return core.failure('桌号只能用字母、数字、- 或 _，且不超过 20 位');
        const dup = await store.db().collection(name).where({ code: code }).get();
        if ((dup.data || []).some((t) => t._id !== p._id)) return core.failure('该桌号已存在');
        const next = Object.assign({}, p, { code: code });
        return core.success(await store.upsert(name, next, { name: code + ' 桌', seats: 4, sort: 99, enabled: true }));
    }
    if (action === 'category.remove') {
        const dishes = await store.db().collection('dishes').where({ categoryId: p.id }).limit(1).get();
        if ((dishes.data || []).length) return core.failure('该分类下还有菜品，请先移走或删除菜品');
    }
    if (!p.id) return core.failure('缺少记录编号');
    await store.db().collection(name).doc(p.id).remove();
    return core.success({ _id: p.id });
}

async function qrcode(p, ctx, cloud) {
    const check = guard(ctx);
    if (!check.ok) return core.failure(check.message);
    let table;
    try {
        table = (await store.db().collection('tables').doc(p.id).get()).data;
    } catch (err) {
        return core.failure('餐桌不存在');
    }
    if (!table) return core.failure('餐桌不存在');
    const scene = 'table=' + table.code;
    if (!core.isTableCodeValid(table.code) || scene.length > 32) {
        return core.failure('桌号不符合小程序码要求，请修改桌号后重试');
    }
    try {
        const res = await cloud.openapi.wxacode.getUnlimited({
            scene: scene,
            page: 'pages/index/index',
            width: 280,
            checkPath: false,
            // 官方默认正式版：未发布时生成的桌码扫码打不开。
            // 联调期设 QR_ENV_VERSION=trial，正式发布后改为 release 或删除。
            envVersion: process.env.QR_ENV_VERSION || 'release',
        });
        const uploaded = await cloud.uploadFile({
            // 固定文件名覆盖，避免在云存储里堆积历史二维码。
            cloudPath: 'qrcodes/table_' + table.code + '.png',
            fileContent: res.buffer,
        });
        return core.success({ fileID: uploaded.fileID, code: table.code });
    } catch (err) {
        return core.failure('小程序码生成失败：' + ((err && err.message) || '请检查 openapi 权限与小程序发布状态'));
    }
}

module.exports = {
    'admin.bootstrap': bootstrap,
    'admin.export': exportData,
    'table.qrcode': qrcode,
    manageCollection,
    manage,
};
