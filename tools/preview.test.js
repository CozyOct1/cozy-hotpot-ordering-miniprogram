const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createPreviewServer } = require('./preview/server');
const { buildPreview } = require('./preview/build-preview');

const ROOT = path.resolve(__dirname, '..');

async function post(base, pathname, body, headers = {}) {
    const response = await fetch(base + pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body || {}),
    });
    return { status: response.status, data: await response.json() };
}

async function login(base, identity) {
    const codeResult = await post(base, '/__preview/login-code', { identity });
    assert.equal(codeResult.data.ok, true);
    const result = await post(base, '/hotpot', { action: 'auth.login', payload: { code: codeResult.data.code } });
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, true, result.data.message);
    return result.data.data.token;
}

test('preview server serves seeded scene, identity switching, workflow and reset', async (t) => {
    const preview = await createPreviewServer({ port: 0 });
    t.after(() => preview.close());
    const base = preview.url;

    const state = await (await fetch(base + '/__preview/state')).json();
    assert.equal(state.ok, true);
    assert.equal(state.activeIdentity, 'customer');
    assert.deepEqual(state.identities.map((row) => row.id), ['customer', 'staff', 'owner']);
    assert.deepEqual(state.tables.map((row) => row.code), ['1001', '1002', '1003', '9999']);

    const customerToken = await login(base, 'customer');
    const call = (token, action, payload) => post(base, '/hotpot', { action, payload }, { 'X-Hotpot-Session': token });

    const view1001 = await call(customerToken, 'bill.view', { tableCode: '1001' });
    assert.equal(view1001.data.ok, true, view1001.data.message);
    const bill1001 = view1001.data.data.bill;
    assert.ok(bill1001);
    assert.equal(bill1001.tableCode, '1001');
    const pending = bill1001.batches.filter((batch) => batch.status === 'pending');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'customer');

    const view1002 = await call(customerToken, 'bill.view', { tableCode: '1002' });
    assert.equal(view1002.data.ok, true);
    assert.equal(view1002.data.data.bill, null);
    const view1003 = await call(customerToken, 'bill.view', { tableCode: '1003' });
    assert.equal(view1003.data.ok, true);
    assert.equal(view1003.data.data.bill, null);
    const invalid = await call(customerToken, 'bill.view', { tableCode: '9999' });
    assert.equal(invalid.data.ok, false);

    // 切换店员后，旧顾客令牌被拒绝并触发重新登录。
    const switched = await post(base, '/__preview/identity', { identity: 'staff' });
    assert.equal(switched.data.activeIdentity, 'staff');
    const stale = await call(customerToken, 'merchant.status', {});
    assert.equal(stale.status, 401);
    assert.equal(stale.data.code, 'AUTH_REQUIRED');

    const staffToken = await login(base, 'staff');
    const staffStatus = await call(staffToken, 'merchant.status', {});
    assert.equal(staffStatus.data.ok, true);
    assert.equal(staffStatus.data.data.role, 'staff');

    const detail = await call(staffToken, 'bill.detail', { billId: bill1001._id });
    assert.equal(detail.data.ok, true, detail.data.message);
    const accepted = await call(staffToken, 'bill.accept', {
        billId: bill1001._id, revision: detail.data.data.bill.revision,
        batchId: pending[0]._id, requestId: 'preview-test-accept',
    });
    assert.equal(accepted.data.ok, true, accepted.data.message);
    assert.equal(accepted.data.data.bill.pendingCount, 0);

    // 店主身份可读取桌台与菜单管理数据。
    const ownerToken = await login(base, 'owner');
    const ownerStatus = await call(ownerToken, 'merchant.status', {});
    assert.equal(ownerStatus.data.data.role, 'owner');
    const tables = await call(ownerToken, 'merchant.tables', {});
    assert.equal(tables.data.data.length, 11);
    const catalog = await call(ownerToken, 'merchant.catalog', {});
    assert.equal(catalog.data.ok, true, catalog.data.message);

    // 重置后回到初始演示场景与默认顾客身份。
    const reset = await post(base, '/__preview/reset', {});
    assert.equal(reset.data.ok, true);
    assert.equal(reset.data.activeIdentity, 'customer');
    const customerAgain = await login(base, 'customer');
    const viewAgain = await post(base, '/hotpot', { action: 'bill.view', payload: { tableCode: '1001' } }, { 'X-Hotpot-Session': customerAgain });
    assert.equal(viewAgain.data.data.bill.batches.filter((batch) => batch.status === 'pending').length, 1);
});

test('preview build stays inside .local and never leaks into the release miniprogram', (t) => {
    const outDir = path.join(ROOT, '.local', 'preview-test-' + process.pid);
    t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

    const built = buildPreview({ port: 45678, outDir });
    assert.equal(built.outDir, outDir);
    const appRoot = path.join(outDir, 'miniprogram');

    const project = JSON.parse(fs.readFileSync(path.join(outDir, 'project.config.json'), 'utf8'));
    let expectedAppId = 'touristappid';
    try {
        const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'project.config.json'), 'utf8'));
        if (local.appid) expectedAppId = local.appid;
    } catch (error) { /* 没有本机配置时使用回退值 */ }
    assert.equal(project.appid, expectedAppId);
    assert.equal(project.miniprogramRoot, 'miniprogram/');
    assert.equal(project.cloudfunctionRoot, undefined);
    assert.equal(project.setting.urlCheck, false);

    const localConfig = fs.readFileSync(path.join(appRoot, 'utils', 'config.local.js'), 'utf8');
    assert.match(localConfig, /HTTP_API_URL: 'http:\/\/127\.0\.0\.1:45678\/hotpot'/);
    assert.match(localConfig, /ENV_ID: ''/);

    assert.match(fs.readFileSync(path.join(appRoot, 'app.js'), 'utf8'), /require\('\.\/utils\/preview-runtime'\)/);
    assert.match(fs.readFileSync(path.join(appRoot, 'pages', 'profile', 'profile.wxml'), 'utf8'), /preview-panel/);
    assert.match(fs.readFileSync(path.join(appRoot, 'pages', 'profile', 'profile.js'), 'utf8'), /previewSwitchIdentity/);
    assert.match(fs.readFileSync(path.join(appRoot, 'utils', 'customer-bill.js'), 'utf8'), /__previewResetContext/);
    assert.match(fs.readFileSync(path.join(appRoot, 'utils', 'preview-runtime.js'), 'utf8'), /http:\/\/127\.0\.0\.1:45678/);
    const previewAppJson = JSON.parse(fs.readFileSync(path.join(appRoot, 'app.json'), 'utf8'));
    assert.ok(previewAppJson.pages.includes('pages/preview-scan/preview-scan'));
    assert.ok(fs.existsSync(path.join(appRoot, 'pages', 'preview-scan', 'preview-scan.wxml')));

    // 正式源码中不得出现任何预览注入内容。
    assert.equal(fs.existsSync(path.join(ROOT, 'miniprogram', 'utils', 'preview-runtime.js')), false);
    assert.equal(fs.existsSync(path.join(ROOT, 'miniprogram', 'pages', 'preview-scan')), false);
    const releaseAppJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'miniprogram', 'app.json'), 'utf8'));
    assert.ok(!releaseAppJson.pages.includes('pages/preview-scan/preview-scan'));
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'miniprogram', 'app.js'), 'utf8'), /preview-runtime/);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'miniprogram', 'pages', 'profile', 'profile.wxml'), 'utf8'), /preview-panel/);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'miniprogram', 'utils', 'customer-bill.js'), 'utf8'), /__previewResetContext/);

    // 输出目录必须限制在 .local/ 下。
    assert.throws(() => buildPreview({ port: 45678, outDir: path.join(ROOT, 'miniprogram', 'preview') }), /\.local/);
});
