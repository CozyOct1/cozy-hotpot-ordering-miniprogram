/**
 * 本地交互预览运行时 —— 由 tools/preview/build-preview.js 写入 .local/preview 副本。
 * 仅用于本机内存模拟服务，禁止复制进正式 miniprogram/ 源码或发布包。
 */
const BASE = '__PREVIEW_BASE__';
const IDENTITY_KEY = 'hotpot_preview_identity';
const IDENTITY_LABELS = { customer: '顾客', staff: '店员', owner: '店主' };

function currentIdentity() {
    try {
        const saved = wx.getStorageSync(IDENTITY_KEY);
        return IDENTITY_LABELS[saved] ? saved : 'customer';
    } catch (error) {
        return 'customer';
    }
}

function previewRequest(pathname, data, done) {
    wx.request({
        url: BASE + pathname,
        method: 'POST',
        timeout: 10000,
        data: data || {},
        header: { 'Content-Type': 'application/json' },
        success(res) { done(null, res && res.data); },
        fail(err) { done(err || { errMsg: 'preview request failed' }); },
    });
}

function resetClientState(identity) {
    try { wx.removeStorageSync('hotpot_active_bill'); } catch (error) { /* ignore */ }
    try { wx.removeStorageSync('hp_table_code'); } catch (error) { /* ignore */ }
    const state = require('./state');
    state.setTableCode('');
    state.clearCart();
    state.setPersons(1);
    state.setSessionOrdered(false);
    state.setAdminPin('');
    state.setExtraContext(null);
    const customer = require('./customer-bill');
    if (typeof customer.__previewResetContext === 'function') customer.__previewResetContext();
    try { wx.setStorageSync(IDENTITY_KEY, identity); } catch (error) { /* ignore */ }
}

function restartToProfile() {
    wx.reLaunch({ url: '/pages/profile/profile' });
}

function switchIdentity(identity) {
    if (!IDENTITY_LABELS[identity]) return;
    previewRequest('/__preview/identity', { identity }, (error) => {
        if (error) { wx.showToast({ title: '预览服务未启动', icon: 'none' }); return; }
        resetClientState(identity);
        wx.showToast({ title: '已切换为' + IDENTITY_LABELS[identity], icon: 'none' });
        restartToProfile();
    });
}

function resetData() {
    previewRequest('/__preview/reset', {}, (error) => {
        if (error) { wx.showToast({ title: '预览服务未启动', icon: 'none' }); return; }
        resetClientState(currentIdentity());
        wx.showToast({ title: '测试数据已重置', icon: 'none' });
        restartToProfile();
    });
}

// 用本地预览服务下发的一次性登录凭证替换真实 wx.login。
wx.login = function previewLogin(options) {
    const opts = options || {};
    previewRequest('/__preview/login-code', { identity: currentIdentity() }, (error, data) => {
        if (error || !data || !data.code) {
            if (typeof opts.fail === 'function') opts.fail({ errMsg: 'preview login:fail' });
            return;
        }
        if (typeof opts.success === 'function') opts.success({ code: data.code, errMsg: 'login:ok' });
    });
};

// 扫码改为打开预览副本里的「模拟扫码」页面，避免模拟器调用真实相机。
let pendingScan = null;

function finishScan(code) {
    const options = pendingScan || {};
    pendingScan = null;
    wx.navigateBack({
        complete() {
            setTimeout(() => {
                if (typeof options.success === 'function') {
                    options.success({ result: 'table=' + code, scanType: 'QR_CODE', charSet: 'utf-8', path: '' });
                }
            }, 80);
        },
    });
}

function cancelScan() {
    const options = pendingScan || {};
    pendingScan = null;
    wx.navigateBack({
        complete() {
            if (typeof options.fail === 'function') options.fail({ errMsg: 'scanCode:fail cancel' });
        },
    });
}

wx.scanCode = function previewScanCode(options) {
    pendingScan = options || {};
    wx.navigateTo({
        url: '/pages/preview-scan/preview-scan',
        fail() {
            cancelScan();
        },
    });
};

module.exports = { BASE, IDENTITY_LABELS, currentIdentity, switchIdentity, resetData, finishScan, cancelScan };
