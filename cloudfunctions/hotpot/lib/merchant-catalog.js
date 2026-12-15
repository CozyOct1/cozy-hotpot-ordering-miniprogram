const BusinessError = require('./business-error');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const core = require('./core');
const store = require('./db');
const data = require('./merchant-db');

const SORT_MODES = ['manual', 'priceAsc', 'priceDesc'];
const CATEGORY_FEE = 'cat_extra';
const MAX_IMAGE_BYTES = 640 * 1024;
const MAX_ALIASES = 10;
const MAX_ALIAS_LENGTH = 24;
const DISPLAY_CODES = 'table_display_codes';
const SLOTS = 'dining_slots';
const FIRST_INITIAL_TABLE = 1001;
const INITIAL_TABLE_COUNT = 11;
const PUBLIC_UPLOAD = /^cloud:\/\/[^/]+\/(?:menu\/[a-f0-9]{28}\.(?:png|jpg|webp)|qrcodes\/table_[A-Za-z0-9_-]{1,20}\.png)$/;

function idOf(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new BusinessError('记录编号不正确');
    return value;
}

function sortOrder(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 && n <= 1000000 ? n : 99;
}

function ordered(rows) {
    return rows.slice().sort((a, b) => sortOrder(a.sort) - sortOrder(b.sort) || a._id.localeCompare(b._id));
}

function textOf(value, max, message) {
    const result = core.cleanText(typeof value === 'string' ? value : '', max);
    if (!result && message) throw new BusinessError(message);
    return result;
}

function money(value, label) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 10000000) {
        throw new BusinessError('请填写正确的' + label);
    }
    return value;
}

function specBounds(group, count) {
    const multi = group.multi === true;
    const optional = group.required === false || (group.required !== true && group.min === 0);
    const min = optional ? 0 : multi ? (group.min === undefined ? 1 : group.min) : 1;
    const max = multi ? (group.max === undefined ? count : group.max) : 1;
    if (!Number.isInteger(min) || !Number.isInteger(max) || min < (optional ? 0 : 1) || max < Math.max(1, min) || max > count) {
        throw new BusinessError('规格选择数量超出可选项范围');
    }
    return { multi, required: !optional, min, max };
}

function specsOf(groups) {
    if (!Array.isArray(groups)) return [];
    if (groups.length > 12) throw new BusinessError('每道菜最多设置 12 组规格');
    const groupNames = new Set();
    return groups.map((group) => {
        const name = textOf(group.name, 40, '请填写规格组名称');
        if (groupNames.has(name)) throw new BusinessError('规格组名称不能重复');
        groupNames.add(name);
        if (!Array.isArray(group.options) || group.options.length === 0 || group.options.length > 40) {
            throw new BusinessError('每组需要 1 到 40 个规格选项');
        }
        const labels = new Set();
        const options = group.options.map((item) => {
            const label = textOf(item.label, 40, '请填写规格选项');
            if (labels.has(label)) throw new BusinessError('同组规格选项不能重复');
            labels.add(label);
            return { label, delta: money(item.delta === undefined ? 0 : item.delta, '规格加价') };
        });
        return { name, ...specBounds(group, options.length), options };
    });
}

function tagList(dish) {
    const values = Array.isArray(dish.tags) ? dish.tags : [dish.tag];
    return Array.from(new Set(values.slice(0, 20).map((tag) => textOf(tag, 24)).filter(Boolean)));
}

function aliasList(values) {
    if (!Array.isArray(values)) return [];
    const aliases = new Map();
    for (const raw of values.slice(0, MAX_ALIASES * 2)) {
        const alias = textOf(raw, MAX_ALIAS_LENGTH);
        if (alias && !aliases.has(alias.toLowerCase())) aliases.set(alias.toLowerCase(), alias);
        if (aliases.size === MAX_ALIASES) break;
    }
    return [...aliases.values()];
}

function imageOf(value) {
    const image = textOf(value, 512);
    if (image && !/^(?:\/images\/[A-Za-z0-9_.-]+|(?:https|cloud):\/\/[^\s]+)$/.test(image)) {
        throw new BusinessError('请上传图片或填写可用的图片地址');
    }
    return image;
}

function categoryRecord(input) {
    return {
        name: textOf(input.name, 40, '请填写分类名称'),
        enabled: input.enabled !== false,
        sort: sortOrder(input.sort),
        sortMode: SORT_MODES.includes(input.sortMode) ? input.sortMode : 'manual',
    };
}

function dishRecord(input) {
    const tags = tagList(input);
    if (input.aliases !== undefined && (!Array.isArray(input.aliases) ||
        input.aliases.length > MAX_ALIASES || input.aliases.some((value) => typeof value !== 'string' || value.trim().length > MAX_ALIAS_LENGTH))) {
        throw new BusinessError('每道菜最多设置 10 个别名，每个别名最多 24 个字');
    }
    return {
        name: textOf(input.name, 60, '请填写菜品名称'),
        categoryId: idOf(input.categoryId),
        price: money(input.price, '菜品单价'),
        image: imageOf(input.image),
        desc: textOf(input.desc, 400),
        tags,
        aliases: aliasList(input.aliases),
        tag: tags[0] || '',
        specs: specsOf(input.specs),
        sort: sortOrder(input.sort),
        enabled: input.enabled !== false,
        soldOut: input.soldOut === true,
        isPot: input.isPot === undefined ? input.categoryId === core.POT_CATEGORY : input.isPot === true,
    };
}

function visibleCategory(category) {
    return category._id !== CATEGORY_FEE && category.enabled !== false && !category.archived;
}

function selectCategory(category) {
    return {
        _id: category._id, name: category.name, sort: sortOrder(category.sort),
        sortMode: category.sortMode || 'manual', enabled: category.enabled !== false,
    };
}

function selectDish(dish) {
    return {
        _id: dish._id, name: dish.name, categoryId: dish.categoryId, price: dish.price,
        image: dish.image || '', desc: dish.desc || '', tags: tagList(dish), tag: dish.tag || '', aliases: aliasList(dish.aliases),
        specs: dish.specs || [], sort: sortOrder(dish.sort), soldOut: dish.soldOut === true,
        enabled: dish.enabled !== false,
        isPot: dish.isPot === undefined ? dish.categoryId === core.POT_CATEGORY : dish.isPot === true,
    };
}

async function withImageUrls(dishes, cloud, replaceImage) {
    const files = [...new Set(dishes.map((dish) => dish.image).filter((image) => PUBLIC_UPLOAD.test(image)))];
    if (!files.length || !cloud || typeof cloud.getTempFileURL !== 'function') return dishes;
    const urls = new Map();
    for (let start = 0; start < files.length; start += 50) {
        try {
            const response = await cloud.getTempFileURL({ fileList: files.slice(start, start + 50) });
            for (const file of response.fileList || []) {
                if (file.tempFileURL) urls.set(file.fileID, file.tempFileURL);
            }
        } catch (error) {
            console.warn('[hotpot] 菜单图片地址解析失败', error.code || error.errCode || 'UNKNOWN');
        }
    }
    return dishes.map((dish) => {
        const url = urls.get(dish.image);
        return url ? { ...dish, [replaceImage ? 'image' : 'imageUrl']: url } : dish;
    });
}

function selectTable(table) {
    return {
        _id: table._id, code: table.code, displayCode: table.displayCode || table.code, name: table.name,
        seats: table.seats || 4, sort: sortOrder(table.sort), enabled: table.enabled !== false,
        isTest: table.isTest === true,
    };
}

async function catalog(p, ctx) {
    await ctx.requireRole('owner');
    const [categories, dishes] = await Promise.all([data.list('categories'), data.list('dishes')]);
    return core.success({
        categories: ordered(categories.filter((row) => row._id !== CATEGORY_FEE && !row.archived)).map(selectCategory),
        dishes: await withImageUrls(ordered(dishes.filter((row) => !row.perPerson && row.categoryId !== CATEGORY_FEE && !row.archived)).map(selectDish), ctx.cloud, false),
    });
}

async function publicCategories() {
    return core.success(ordered((await data.list('categories')).filter(visibleCategory)).map(selectCategory));
}

async function publicDishes(p, ctx) {
    const requested = p.categoryId ? idOf(p.categoryId) : '';
    const [categories, dishes] = await Promise.all([
        data.list('categories'),
        data.list('dishes', requested ? { categoryId: requested } : null),
    ]);
    const visible = new Set(categories.filter(visibleCategory).map((row) => row._id));
    const available = dishes.filter((row) => visible.has(row.categoryId) && row.enabled !== false && !row.archived && !row.perPerson);
    return core.success(await withImageUrls(ordered(available).map(selectDish), ctx.cloud, true));
}

async function saveCategory(p, ctx) {
    await ctx.requireRole('owner');
    const input = p.category || {};
    const id = input._id ? idOf(input._id) : 'cat_' + crypto.randomBytes(9).toString('hex');
    if (id === CATEGORY_FEE) throw new BusinessError('小料和餐具费用请在门店设置里修改');
    const fields = categoryRecord(input);
    await data.transaction(async (tx) => {
        const prior = await data.read(tx, 'categories', id);
        if (input._id && (!prior || prior.archived)) throw new BusinessError('该分类已移除');
        await data.write(tx, 'categories', id, { ...prior, ...fields, updatedAt: Date.now() });
    });
    return core.success({ _id: id, ...fields });
}

async function removeCategory(p, ctx) {
    await ctx.requireRole('owner');
    const id = idOf(p.id);
    if (id === CATEGORY_FEE) throw new BusinessError('小料和餐具费用请在门店设置里修改');
    const prior = await data.read(store.db(), 'categories', id);
    if (!prior || prior.archived) return core.success({ _id: id });
    const dishes = await data.list('dishes', { categoryId: id });
    if (dishes.some((dish) => !dish.archived)) throw new BusinessError('请先把分类中的菜品移到其他分类');
    await data.transaction(async (tx) => {
        const current = await data.read(tx, 'categories', id);
        if (!current || current.archived) return;
        if ((current.menuRevision || 0) !== (prior.menuRevision || 0)) throw new BusinessError('该分类刚有变更，请重试');
        await data.write(tx, 'categories', id, { ...current, enabled: false, archived: true, updatedAt: Date.now() });
    });
    return core.success({ _id: id });
}

async function saveDish(p, ctx) {
    await ctx.requireRole('owner');
    const input = p.dish || {};
    const id = input._id ? idOf(input._id) : 'dish_' + crypto.randomBytes(9).toString('hex');
    const fields = dishRecord(input);
    if (p.expectedImage !== undefined && (typeof p.expectedImage !== 'string' || p.expectedImage.length > 512)) {
        throw new BusinessError('请重新打开菜品编辑');
    }
    if (fields.categoryId === CATEGORY_FEE) throw new BusinessError('小料和餐具费用请在门店设置里修改');
    const saved = await data.transaction(async (tx) => {
        const prior = await data.read(tx, 'dishes', id);
        const category = await data.read(tx, 'categories', fields.categoryId);
        if (input._id && (!prior || prior.archived || prior.perPerson)) throw new BusinessError('该菜品已移除');
        if (!category || category.archived) throw new BusinessError('请选择一个现有分类');
        // Older clients omit aliases when saving unrelated fields.
        const next = { ...fields, aliases: input.aliases === undefined ? aliasList(prior && prior.aliases) : fields.aliases };
        if (prior && p.expectedImage !== undefined && (prior.image || '') !== p.expectedImage) {
            if (fields.image !== p.expectedImage && fields.image !== prior.image) {
                throw new BusinessError('菜图已被修改，请重新打开菜品编辑', 'PHOTO_CONFLICT');
            }
            next.image = prior.image || '';
        }
        await data.write(tx, 'dishes', id, { ...prior, ...next, updatedAt: Date.now() });
        await data.write(tx, 'categories', fields.categoryId, { ...category, menuRevision: (category.menuRevision || 0) + 1 });
        return next;
    });
    return core.success({ _id: id, ...saved });
}

async function updateDishState(p, ctx, archive) {
    await ctx.requireRole('owner');
    const id = idOf(p.id);
    await data.transaction(async (tx) => {
        const prior = await data.read(tx, 'dishes', id);
        if (!prior || prior.archived || prior.perPerson) throw new BusinessError('该菜品已移除');
        const fields = archive ? { enabled: false, archived: true } : { soldOut: p.soldOut === true };
        await data.write(tx, 'dishes', id, { ...prior, ...fields, updatedAt: Date.now() });
    });
    return core.success({ _id: id });
}

async function tables(p, ctx) {
    await ctx.requireRole('owner');
    return core.success(ordered(await data.list('tables')).map(selectTable));
}

async function activeTables(p, ctx) {
    await ctx.requireRole('staff');
    return core.success(ordered((await data.list('tables')).filter((row) => row.enabled !== false && !row.isTest)).map(selectTable));
}

async function vacantSlot(reader, code) {
    const slot = await data.read(reader, SLOTS, code);
    if (slot && slot.billId) throw new BusinessError('请先结算或作废当前桌账');
    return { billId: '', generation: ((slot && slot.generation) || 0) + 1 };
}

function displayKey(displayCode) {
    return store.sha256(displayCode.toUpperCase()).slice(0, 32);
}

async function saveTable(p, ctx) {
    await ctx.requireRole('owner');
    const input = p.table || {};
    const displayCode = textOf(input.displayCode, 20, '请填写显示桌号');
    const qrCode = 't_' + crypto.randomBytes(9).toString('hex');
    const id = input._id ? idOf(input._id) : 'table_' + qrCode;
    const displayId = displayKey(displayCode);
    const known = await data.list('tables');
    if (known.some((table) => table._id !== id && displayKey(table.displayCode || table.code) === displayId)) {
        throw new BusinessError('显示桌号已存在');
    }
    const seats = Number(input.seats);
    if (!Number.isInteger(seats) || seats < 1 || seats > 99) throw new BusinessError('座位数请填写 1 到 99');
    const fields = {
        displayCode, name: textOf(input.name, 40) || displayCode + ' 桌',
        seats, sort: sortOrder(input.sort), enabled: input.enabled !== false,
    };
    const record = await data.transaction(async (tx) => {
        const prior = await data.read(tx, 'tables', id);
        if (input._id && !prior) throw new BusinessError('餐桌不存在');
        const code = prior ? prior.code : qrCode;
        const claim = await data.read(tx, DISPLAY_CODES, displayId);
        if (claim && claim.tableId && claim.tableId !== id) throw new BusinessError('显示桌号已存在');
        const oldKey = prior ? displayKey(prior.displayCode || prior.code) : displayId;
        const oldClaim = oldKey === displayId ? null : await data.read(tx, DISPLAY_CODES, oldKey);
        const slot = prior && !fields.enabled ? await vacantSlot(tx, code) : null;
        const next = { ...prior, ...fields, code, updatedAt: Date.now() };
        await data.write(tx, DISPLAY_CODES, displayId, { tableId: id });
        if (oldClaim && oldClaim.tableId === id) await data.write(tx, DISPLAY_CODES, oldKey, { tableId: '' });
        await data.write(tx, 'tables', id, next);
        if (slot && prior.enabled !== false) await data.write(tx, SLOTS, code, slot);
        return { _id: id, ...next };
    });
    return core.success(selectTable(record));
}

async function disableTable(p, ctx) {
    await ctx.requireRole('owner');
    const id = idOf(p.id);
    await data.transaction(async (tx) => {
        const table = await data.read(tx, 'tables', id);
        if (!table) throw new BusinessError('餐桌不存在');
        const slot = await vacantSlot(tx, table.code);
        if (table.enabled === false) return;
        // 与开桌写同一张指针，停用和新开桌只能有一方提交。
        await data.write(tx, SLOTS, table.code, slot);
        await data.write(tx, 'tables', id, { ...table, enabled: false, updatedAt: Date.now() });
    });
    return core.success({ _id: id });
}

function fileType(bytes) {
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
    if (bytes.length >= 3 && bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'jpg';
    if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    throw new BusinessError('请选择 JPG、PNG 或 WebP 图片');
}

function decodeImage(base64) {
    if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4) {
        throw new BusinessError('图片过大，请换一张图片后重试');
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new BusinessError('图片内容无效');
    const content = Buffer.from(base64, 'base64');
    if (content.length > MAX_IMAGE_BYTES) throw new BusinessError('图片过大，请换一张图片后重试');
    return { content, extension: fileType(content) };
}

async function uploadImage(p, ctx) {
    await ctx.requireRole('owner');
    const { content, extension } = decodeImage(p.base64);
    const path = 'menu/' + crypto.randomBytes(14).toString('hex') + '.' + extension;
    const upload = await ctx.cloud.uploadFile({ cloudPath: path, fileContent: content });
    return core.success({ fileID: upload.fileID });
}

function checkDishPhoto(dish, expectedImage, cloudPath) {
    if (!dish || dish.archived || dish.perPerson || dish.categoryId === CATEGORY_FEE) throw new BusinessError('该菜品已移除');
    const image = dish.image || '';
    if (PUBLIC_UPLOAD.test(image) && image.endsWith('/' + cloudPath)) return image;
    if (image !== expectedImage) throw new BusinessError('菜图已被修改，请重新为这张照片选择菜品', 'PHOTO_CONFLICT');
    return '';
}

async function setDishPhoto(p, ctx) {
    await ctx.requireRole('owner');
    const id = idOf(p.id);
    if (typeof p.expectedImage !== 'string' || p.expectedImage.length > 512) throw new BusinessError('请重新为这张照片选择菜品');
    const { content, extension } = decodeImage(p.base64);
    // Identical retries share one storage object, even when a response was lost.
    const hash = crypto.createHash('sha256').update(id + '\0').update(content).digest('hex').slice(0, 28);
    const cloudPath = 'menu/' + hash + '.' + extension;
    const previous = await data.read(store.db(), 'dishes', id);
    const currentImage = checkDishPhoto(previous, p.expectedImage, cloudPath);
    if (currentImage) return core.success({ _id: id, image: currentImage });

    const { fileID } = await ctx.cloud.uploadFile({ cloudPath, fileContent: content });
    if (typeof fileID !== 'string' || !PUBLIC_UPLOAD.test(fileID) || !fileID.endsWith('/' + cloudPath)) {
        throw new BusinessError('图片上传未完成，请重试');
    }
    const image = await data.transaction(async (tx) => {
        const current = await data.read(tx, 'dishes', id);
        const savedImage = checkDishPhoto(current, p.expectedImage, cloudPath);
        if (savedImage) return savedImage;
        await tx.collection('dishes').doc(id).update({ data: { image: fileID, updatedAt: Date.now() } });
        return fileID;
    });
    return core.success({ _id: id, image });
}

async function qrcode(p, ctx) {
    await ctx.requireRole('owner');
    const table = await data.read(store.db(), 'tables', idOf(p.id));
    if (!table || !core.isTableCodeValid(table.code)) throw new BusinessError('餐桌不存在或桌码无效');
    const response = await ctx.cloud.openapi.wxacode.getUnlimited({
        scene: 'table=' + table.code,
        page: 'pages/index/index',
        width: 640,
        checkPath: false,
        envVersion: process.env.QR_ENV_VERSION || 'release',
    });
    if (!response.buffer) throw new BusinessError('小程序码生成失败，请检查小程序发布状态');
    const upload = await ctx.cloud.uploadFile({
        cloudPath: 'qrcodes/table_' + table.code + '.png', fileContent: response.buffer,
    });
    const images = await withImageUrls([{ image: upload.fileID }], ctx.cloud, false);
    return core.success({ fileID: upload.fileID, imageUrl: images[0].imageUrl || '', code: table.code });
}

async function addSeed(collection, row) {
    try {
        await store.db().collection(collection).add({ data: row });
        return 1;
    } catch (error) {
        const persisted = await data.read(store.db(), collection, row._id);
        if (persisted) return 0;
        throw error;
    }
}

async function insertSeed(collection, records) {
    let added = 0;
    for (let start = 0; start < records.length; start += 10) {
        const results = await Promise.all(records.slice(start, start + 10).map((row) => addSeed(collection, row)));
        added += results.reduce((sum, count) => sum + count, 0);
    }
    return added;
}

function deploymentCatalog() {
    const file = path.join(__dirname, '..', 'initial-catalog.local.json');
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw new BusinessError('无法读取云端初始菜单配置');
    }
    const tables = Array.from({ length: INITIAL_TABLE_COUNT }, (_, index) => {
        const code = String(FIRST_INITIAL_TABLE + index);
        return { _id: 'table_' + code, code, seats: index < 8 ? 4 : 6 };
    });
    return { categories: [], dishes: [], tables };
}

async function initialize(p, ctx) {
    await ctx.requireRole('owner');
    // 保留旧版客户端提交的初始数据格式，兼容前端和云函数分批更新。
    const hasLegacyPayload = [p.categories, p.dishes, p.tables].some((value) => value !== undefined);
    const source = hasLegacyPayload ? p : deploymentCatalog();
    if (!source || !Array.isArray(source.categories) || !Array.isArray(source.dishes) || !Array.isArray(source.tables)
        || source.categories.length > 50 || source.dishes.length > 300 || source.tables.length !== INITIAL_TABLE_COUNT) {
        throw new BusinessError('初始菜单和桌台数据不完整');
    }
    const categories = source.categories.filter((row) => row._id !== CATEGORY_FEE)
        .map((row) => ({ _id: idOf(row._id), ...categoryRecord(row), seed: true }));
    const categoryIds = new Set(categories.map((row) => row._id));
    const dishes = source.dishes.filter((row) => !row.perPerson && row.categoryId !== CATEGORY_FEE)
        .map((row) => ({ _id: idOf(row._id), ...dishRecord(row), seed: true }));
    if (dishes.some((row) => !categoryIds.has(row.categoryId))) throw new BusinessError('初始菜品分类不完整');
    const tables = source.tables.map((row, index) => {
        const code = String(FIRST_INITIAL_TABLE + index);
        if (row.code !== code || row._id !== 'table_' + code || row.isTest) throw new BusinessError('初始桌号不正确');
        return { _id: row._id, code, displayCode: code, name: code + ' 桌', seats: row.seats || 4, sort: index + 1, enabled: true, seed: true };
    });
    await Promise.all(['categories', 'dishes', 'tables'].map(store.ensureCollection));
    const [existingCategories, existingDishes, existingTables] = await Promise.all([
        data.list('categories'), data.list('dishes'), data.list('tables'),
    ]);
    const mayImportMenu = existingCategories.every((row) => row.seed) && existingDishes.every((row) => row.seed);
    const businessTables = existingTables.filter((table) => !table.isTest);
    const canonicalTables = new Set(tables.slice(0, 10).map((table) => table.code));
    const mayImportTables = businessTables.every((row) => row.seed);
    const canAddEleventh = businessTables.length === 10 && businessTables.every((row) => canonicalTables.has(row.code))
        && !existingTables.some((row) => (row.displayCode || row.code) === '1011');
    const importedCategories = mayImportMenu ? await insertSeed('categories', categories) : 0;
    const importedDishes = mayImportMenu ? await insertSeed('dishes', dishes) : 0;
    const importedTables = await insertSeed('tables', mayImportTables ? tables : canAddEleventh ? tables.slice(10) : []);
    return core.success({ importedCategories, importedDishes, importedTables });
}

const routes = {
    'merchant.catalog': catalog,
    'merchant.publicCategories': publicCategories,
    'merchant.publicDishes': publicDishes,
    'merchant.activeTables': activeTables,
    'merchant.saveCategory': saveCategory,
    'merchant.removeCategory': removeCategory,
    'merchant.saveDish': saveDish,
    'merchant.removeDish': (p, ctx) => updateDishState(p, ctx, true),
    'merchant.selloutDish': (p, ctx) => updateDishState(p, ctx, false),
    'merchant.tables': tables,
    'merchant.saveTable': saveTable,
    'merchant.disableTable': disableTable,
    'merchant.qrcode': qrcode,
    'merchant.uploadImage': uploadImage,
    'merchant.setDishPhoto': setDishPhoto,
    'merchant.initialize': initialize,
};

module.exports = { money, routes };
