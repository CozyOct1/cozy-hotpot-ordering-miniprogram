/**
 * Windows / 任意平台一键启动本地交互预览：
 *   1. 启动本机内存预览服务（127.0.0.1，默认 3210，被占用时顺延）
 *   2. 生成隔离的预览工程 .local/preview（不修改正式 miniprogram/）
 *   3. 调用 wechatide open_project_window 打开微信开发者工具（失败时给出导入指引）
 *   4. 常驻运行，Ctrl+C 结束
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createPreviewServer } = require('./server');
const { buildPreview } = require('./build-preview');

function findWechatideCmd() {
    const candidates = [
        process.env.WECHATIDE_CMD,
        path.join(process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)', 'Tencent', '微信web开发者工具', 'wechatide.cmd'),
        path.join(process.env.ProgramFiles || 'C:/Program Files', 'Tencent', '微信web开发者工具', 'wechatide.cmd'),
    ].filter(Boolean);
    return candidates.find((file) => fs.existsSync(file)) || '';
}

function quoteArg(value) {
    return /\s/.test(value) && value.indexOf('"') < 0 ? '"' + value + '"' : value;
}

function runWechatide(args) {
    if (process.platform !== 'win32') {
        return spawnSync('wechatide', args, { encoding: 'utf8', timeout: 120000 });
    }
    const cmd = findWechatideCmd();
    if (!cmd) return { error: new Error('未找到微信开发者工具 wechatide.cmd'), status: null };
    const inner = ['"' + cmd.replace(/\//g, '\\') + '"'].concat(args.map(quoteArg)).join(' ');
    return spawnSync('cmd.exe', ['/d', '/s', '/c', '"' + inner + '"'], {
        windowsVerbatimArguments: true,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true,
    });
}

function openDevTools(previewDir) {
    const client = process.env.WECHATIDE_CLIENT || 'Claude';
    const args = ['-c', client, 'open_project_window', '--project', previewDir, '--window-mode', 'liteMode'];
    console.log('[preview] 尝试用 wechatide 打开微信开发者工具（首次会弹授权窗，需在工具内点「允许」）…');
    const result = runWechatide(args);
    const output = ((result.stdout || '') + (result.stderr || '')).trim();
    if (result.error || result.status !== 0 || /"ok":\s*false|"success":\s*false/.test(output)) {
        console.log('[preview] 未能自动打开微信开发者工具：' + (result.error ? result.error.message : '退出码 ' + result.status));
        if (output) console.log(output.split('\n').slice(0, 8).join('\n'));
        console.log('[preview] 请手动打开微信开发者工具 → 导入项目 → 选择目录：' + previewDir);
        console.log('[preview] 若工具尚未登录，请先在工具内扫码登录；未授权 wechatide 时需先在工具内点「允许」。');
        return false;
    }
    console.log('[preview] 已打开项目窗口：' + previewDir);
    return true;
}

async function main() {
    const noOpen = process.argv.includes('--no-open') || process.env.HOTPOT_PREVIEW_NO_OPEN === '1';
    const preview = await createPreviewServer({ port: 3210 });
    const { outDir } = buildPreview({ port: preview.state.port });
    const base = preview.url;
    console.log('');
    console.log('=== 小牛火锅点餐 · 本地交互预览（内存模拟，已与正式环境隔离） ===');
    console.log('预览服务：' + base);
    console.log('预览工程：' + outDir + path.sep);
    console.log('测试身份：顾客 / 店员 / 店主（在「我的」页底部测试面板切换）');
    console.log('模拟扫码：在「点餐 → 扫桌码」选择 1003 空桌、1001 用餐中、1002 已结算、9999 无效桌码');
    console.log('重置数据：「我的」页测试面板 → 重置测试数据');
    console.log('按 Ctrl+C 结束本地预览服务');
    console.log('');
    if (!noOpen) openDevTools(outDir);

    let closing = false;
    const shutdown = async () => {
        if (closing) return;
        closing = true;
        console.log('\n[preview] 正在关闭本地预览服务…');
        await preview.close();
        process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
}

main().catch((error) => {
    console.error('[preview] 启动失败：' + (error && error.message || error));
    process.exit(1);
});
