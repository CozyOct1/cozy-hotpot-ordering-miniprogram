/** 金额一律以「分」存储，避免浮点误差；展示时再格式化。 */
function yuan(fen) {
    const value = Number(fen) || 0;
    return '¥' + (value / 100).toFixed(2);
}

function plainYuan(fen) {
    const value = Number(fen) || 0;
    return (value / 100).toFixed(2);
}

function pad(n) {
    return n < 10 ? '0' + n : '' + n;
}

function timeText(input) {
    const raw = input || Date.now();
    const d = new Date(raw);
    if (isNaN(d.getTime())) return '';
    return (
        d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    );
}

function shortTime(input) {
    const raw = input || Date.now();
    const d = new Date(raw);
    if (isNaN(d.getTime())) return '';
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function makeOrderNo() {
    const d = new Date();
    const stamp =
        '' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
        pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    const rand = Math.floor(Math.random() * 9000) + 1000;
    return stamp + rand;
}

/**
 * 桌号既是数据库里的记录，也是小程序码 scene 的一部分。
 * 统一走「安全解码 → 去控制字符 → 白名单校验」，避免坏参数、超长串或整段 URL 被当成桌号。
 */
const TABLE_CODE_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;

function safeDecode(value) {
    const text = String(value === undefined || value === null ? '' : value);
    try {
        return decodeURIComponent(text);
    } catch (err) {
        return text;
    }
}

function cleanCode(value) {
    return safeDecode(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function isValidTableCode(code) {
    return TABLE_CODE_PATTERN.test(String(code || ''));
}

/** 从 "table=A01"、"pages/index/index?table=A01"、"scene=table%3DA01" 中提取桌号。 */
function tableFromQuery(text) {
    const raw = safeDecode(text);
    const queryIndex = raw.indexOf('?');
    const query = queryIndex >= 0 ? raw.slice(queryIndex + 1) : raw;
    if (!query) return '';
    const parts = query.split('&');
    for (let i = 0; i < parts.length; i++) {
        const eq = parts[i].indexOf('=');
        const key = eq >= 0 ? parts[i].slice(0, eq).trim() : '';
        const value = eq >= 0 ? parts[i].slice(eq + 1) : parts[i];
        if (key === 'table' || key === 'tableNumber') {
            const code = cleanCode(value);
            return isValidTableCode(code) ? code : '';
        }
        if (key === 'scene') {
            const inner = tableFromQuery(cleanCode(value));
            if (inner) return inner;
            const code = cleanCode(value);
            if (isValidTableCode(code)) return code;
        }
    }
    return '';
}

/** 兼容普通链接 ?table=A01、小程序码 scene=table=A01 以及纯桌号 scene。 */
function parseTableFromOptions(options) {
    if (!options) return '';
    const direct = cleanCode(options.table || options.tableNumber || '');
    if (isValidTableCode(direct)) return direct;
    if (options.scene) {
        const scene = safeDecode(options.scene);
        const fromQuery = tableFromQuery(scene);
        if (fromQuery) return fromQuery;
        const code = cleanCode(scene);
        if (isValidTableCode(code)) return code;
    }
    if (options.q) {
        const fromQ = tableFromQuery(options.q);
        if (fromQ) return fromQ;
    }
    return '';
}

function hasTableOptions(options) {
    return Boolean(options && ['table', 'tableNumber', 'scene', 'q'].some(key => Object.prototype.hasOwnProperty.call(options, key)));
}

/** wx.scanCode 的结果：优先取小程序码返回的 path，其次取普通二维码的 result。 */
function parseTableFromScanResult(res) {
    if (!res) return '';
    const fromPath = tableFromQuery(res.path || '');
    if (fromPath) return fromPath;
    const result = safeDecode(res.result || '');
    const fromResult = tableFromQuery(result);
    if (fromResult) return fromResult;
    const plain = cleanCode(result);
    if (/^https?:\/\//i.test(plain) || plain.indexOf('?') >= 0 || plain.indexOf('/') >= 0) return '';
    return isValidTableCode(plain) ? plain : '';
}

function isScanCancelled(err) {
    const message = String((err && (err.errMsg || err.message)) || '');
    return message.indexOf('cancel') >= 0 || message.indexOf('取消') >= 0;
}

function makeError(err, fallback) {
    if (!err) return { message: fallback || '操作失败，请重试' };
    if (typeof err === 'string') return { message: err };
    return { message: err.message || err.errMsg || fallback || '操作失败，请重试' };
}

function dishPhoto(item) {
    const src = item.imageUrl || item.image || '';
    return /^\/?images\/cat-[a-z]+\.png$/.test(src) ? '' : src;
}

function menuSearchText(value) {
    return String(value || '').normalize('NFKC').toLowerCase().trim();
}

function matchesDishName(dish, words) {
    const names = [dish.name, ...(Array.isArray(dish.aliases) ? dish.aliases : [])].map(menuSearchText);
    return words.every((word) => names.some((name) => name.includes(word)));
}

module.exports = {
    yuan,
    plainYuan,
    timeText,
    shortTime,
    makeOrderNo,
    isValidTableCode,
    parseTableFromOptions,
    hasTableOptions,
    parseTableFromScanResult,
    isScanCancelled,
    makeError,
    dishPhoto,
    menuSearchText,
    matchesDishName,
};
