/**
 * 生成独立的本地预览工程：.local/preview/
 *
 * 只复制 miniprogram/ 到 .local/preview/miniprogram 并在副本里注入预览运行时、
 * 「我的」页测试面板和纯本机配置。正式 miniprogram/、project.config.json 不受影响，
 * 预览副本位于 .gitignore 已忽略的 .local/ 目录，不会进入发布包。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const LOCAL_ROOT = path.join(ROOT, '.local');
const PREVIEW_ROOT = path.join(LOCAL_ROOT, 'preview');
const RUNTIME_TEMPLATE = path.join(__dirname, 'preview-runtime.template.js');
const SCAN_PAGE_DIR = path.join(__dirname, 'scan-page');
const PROJECT_TEMPLATE = path.join(ROOT, 'config', 'project.config.example.json');

const PANEL_WXML = `
    <view class="card preview-panel">
        <view class="preview-panel-title">本地预览测试面板</view>
        <view class="preview-panel-tip">仅存在于 .local/preview 副本。切换身份会清空本机桌台绑定。</view>
        <view class="preview-panel-actions">
            <button class="preview-panel-btn {{previewIdentity === 'customer' ? 'preview-panel-btn--active' : ''}}" size="mini" data-id="customer" bindtap="previewSwitchIdentity">顾客</button>
            <button class="preview-panel-btn {{previewIdentity === 'staff' ? 'preview-panel-btn--active' : ''}}" size="mini" data-id="staff" bindtap="previewSwitchIdentity">店员</button>
            <button class="preview-panel-btn {{previewIdentity === 'owner' ? 'preview-panel-btn--active' : ''}}" size="mini" data-id="owner" bindtap="previewSwitchIdentity">店主</button>
        </view>
        <button class="preview-panel-reset" size="mini" bindtap="previewResetData">重置测试数据</button>
        <view class="preview-panel-tip">模拟扫码：点「点餐 → 扫桌码」后选择 1003 空桌 / 1001 用餐中 / 1002 已结算 / 9999 无效桌码。</view>
    </view>
`;

const PANEL_METHODS = `
    previewSwitchIdentity(event) {
        require('../../utils/preview-runtime').switchIdentity(event.currentTarget.dataset.id);
    },
    previewResetData() {
        require('../../utils/preview-runtime').resetData();
    },
`;

const PANEL_WXSS = `
/* 本地预览测试面板（仅存在于 .local/preview 副本） */
.preview-panel { margin-top: 24rpx; padding: 28rpx; }
.preview-panel-title { font-size: 30rpx; font-weight: 600; color: #2a221e; }
.preview-panel-tip { margin-top: 12rpx; font-size: 24rpx; line-height: 1.6; color: #6f5d54; }
.preview-panel-actions { display: flex; gap: 16rpx; margin-top: 20rpx; }
.preview-panel-btn { flex: 1; margin: 0; padding: 0 12rpx; line-height: 64rpx; font-size: 26rpx; color: #2a221e; background: #fffcf7; border: 1rpx solid #e6dacd; border-radius: 16rpx; }
.preview-panel-btn--active { color: #fffcf7; background: #a83328; border-color: #a83328; }
.preview-panel-reset { margin-top: 20rpx; width: 100%; padding: 0 12rpx; line-height: 64rpx; font-size: 26rpx; color: #a83328; background: #fffcf7; border: 1rpx solid #a83328; border-radius: 16rpx; }
`;

function readText(file) {
    return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function replaceOnce(source, search, replacement, label) {
    const index = source.indexOf(search);
    if (index < 0) throw new Error('预览注入失败，未找到锚点：' + label);
    if (source.indexOf(search, index + 1) >= 0) throw new Error('预览注入失败，锚点不唯一：' + label);
    return source.slice(0, index) + replacement + source.slice(index + search.length);
}

function assertSafeOutput(outDir) {
    const relative = path.relative(LOCAL_ROOT, path.resolve(outDir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('预览输出目录必须位于 .local/ 下：' + outDir);
    }
}

/** 新版开发者工具不接受 touristappid；复用本机已配置的 AppID，缺失时回退。 */
function readLocalAppId() {
    try {
        const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'project.config.json'), 'utf8'));
        if (typeof local.appid === 'string' && local.appid) return local.appid;
    } catch (error) { /* 使用模板默认值 */ }
    return 'touristappid';
}

function patchAppJs(file) {
    const source = readText(file);
    if (source.includes("require('./utils/preview-runtime')")) return;
    fs.writeFileSync(file, "require('./utils/preview-runtime');\n" + source);
}

function patchProfileWxml(file) {
    const source = readText(file);
    const closing = source.lastIndexOf('</view>');
    if (closing < 0) throw new Error('预览注入失败：profile.wxml 结构不符合预期');
    fs.writeFileSync(file, source.slice(0, closing) + PANEL_WXML + source.slice(closing));
}

function patchProfileJs(file) {
    let source = readText(file);
    source = replaceOnce(
        source,
        '    onShow() {\n        const app = getApp();',
        "    onShow() {\n        this.setData({ previewIdentity: require('../../utils/preview-runtime').currentIdentity() });\n        const app = getApp();",
        'profile.js onShow',
    );
    const closing = source.lastIndexOf('});');
    if (closing < 0) throw new Error('预览注入失败：profile.js 结构不符合预期');
    source = source.slice(0, closing) + PANEL_METHODS + source.slice(closing);
    fs.writeFileSync(file, source);
}

function patchProfileWxss(file) {
    fs.appendFileSync(file, PANEL_WXSS);
}

function patchCustomerBillJs(file) {
    const source = readText(file);
    if (!source.includes('let savedContext;') || !source.includes('const billWrites = new Map();')) {
        throw new Error('预览注入失败：customer-bill.js 结构不符合预期');
    }
    const hook = [
        '',
        '// __PREVIEW_ONLY__ 仅存在于 .local/preview 副本，用于切换身份/重置时清理内存上下文。',
        'module.exports.__previewResetContext = function () {',
        '    savedContext = undefined;',
        '    pendingOrdersContext = undefined;',
        '    pendingMenuDish = null;',
        '    billWrites.clear();',
        '};',
        '',
    ].join('\n');
    fs.writeFileSync(file, source + hook);
}

function prepareOutputDir(preferred) {
    for (let index = 0; index < 10; index += 1) {
        const candidate = index === 0 ? preferred : preferred + '-' + (index + 1);
        assertSafeOutput(candidate);
        try {
            fs.rmSync(candidate, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
            fs.mkdirSync(candidate, { recursive: true });
            return candidate;
        } catch (error) {
            if (!['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(error.code)) throw error;
        }
    }
    throw new Error('无法创建本地预览目录：' + preferred + ' 被占用，请先关闭微信开发者工具中的预览窗口');
}

function buildPreview(options = {}) {
    const port = Number.isInteger(options.port) && options.port > 0 ? options.port : Number(process.env.HOTPOT_PREVIEW_PORT || 3210);
    const outDir = prepareOutputDir(path.resolve(options.outDir || PREVIEW_ROOT));
    const appRoot = path.join(outDir, 'miniprogram');
    fs.cpSync(path.join(ROOT, 'miniprogram'), appRoot, { recursive: true });

    const base = 'http://127.0.0.1:' + port;
    fs.writeFileSync(
        path.join(appRoot, 'utils', 'config.local.js'),
        "module.exports = {\n    ENV_ID: '',\n    HTTP_API_URL: '" + base + "/hotpot',\n};\n",
    );
    const runtime = fs.readFileSync(RUNTIME_TEMPLATE, 'utf8').split('__PREVIEW_BASE__').join(base);
    fs.writeFileSync(path.join(appRoot, 'utils', 'preview-runtime.js'), runtime);

    patchAppJs(path.join(appRoot, 'app.js'));
    patchProfileWxml(path.join(appRoot, 'pages', 'profile', 'profile.wxml'));
    patchProfileJs(path.join(appRoot, 'pages', 'profile', 'profile.js'));
    patchProfileWxss(path.join(appRoot, 'pages', 'profile', 'profile.wxss'));
    patchCustomerBillJs(path.join(appRoot, 'utils', 'customer-bill.js'));

    fs.cpSync(SCAN_PAGE_DIR, path.join(appRoot, 'pages', 'preview-scan'), { recursive: true });
    const appJsonPath = path.join(appRoot, 'app.json');
    const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
    if (!appJson.pages.includes('pages/preview-scan/preview-scan')) {
        appJson.pages.push('pages/preview-scan/preview-scan');
    }
    fs.writeFileSync(appJsonPath, JSON.stringify(appJson, null, 2) + '\n');

    const project = JSON.parse(fs.readFileSync(PROJECT_TEMPLATE, 'utf8'));
    project.projectname = '小牛火锅点餐-本地预览（隔离）';
    project.appid = readLocalAppId();
    project.miniprogramRoot = 'miniprogram/';
    delete project.cloudfunctionRoot;
    project.setting = { ...(project.setting || {}), urlCheck: false };
    fs.writeFileSync(path.join(outDir, 'project.config.json'), JSON.stringify(project, null, 2) + '\n');

    fs.writeFileSync(
        path.join(outDir, 'README.txt'),
        '由 tools/preview/build-preview.js 生成的本地预览工程，仅用于本机内存模拟。\n'
        + '用于微信开发者工具导入此目录；请勿上传、发布或将其中文件复制回正式 miniprogram/。\n'
        + '启动方式：npm run preview\n',
    );

    return { outDir, appRoot, port, base };
}

if (require.main === module) {
    const result = buildPreview();
    console.log('已生成本地预览工程：' + result.outDir);
}

module.exports = { buildPreview, PREVIEW_ROOT };
