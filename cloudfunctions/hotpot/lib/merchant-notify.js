const BusinessError = require('./business-error');
const store = require('./db');
const data = require('./merchant-db');
const wechat = require('./wechat-http');

const SUBSCRIPTIONS = 'merchant_subscriptions';
const MEMBER_ID_MAX = 24;

/** 微信「新订单通知」订阅模板（已在公众平台添加，字段顺序见 gettemplate）。 */
const TEMPLATE_FIELDS = {
    templateId: process.env.HOTPOT_NOTIFY_TEMPLATE_ID || 'YEmH0AGlwVVpFWF8hfLBxQAtFWWAWMnHqpi02D4WJL0',
    dateKey: 'date4',
    thingOrderKey: 'thing7',
    shopKey: 'thing11',
    fromKey: 'thing9',
};

function docIdOf(memberId) {
    return String(memberId || '').slice(0, MEMBER_ID_MAX) || 'unknown';
}

function nowText(now) {
    const date = new Date(now + 8 * 60 * 60 * 1000);
    const pad = (value) => String(value).padStart(2, '0');
    return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate())
        + ' ' + pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes());
}

function orderText(bill, batch) {
    const items = (batch && Array.isArray(batch.items) ? batch.items : []).slice(0, 6);
    const text = items.map((item) => (item && item.name ? item.name + (item.qty > 1 ? 'x' + item.qty : '') : '')).filter(Boolean).join('、');
    return text || '查看小程序';
}

function fromText(bill, batch) {
    return (batch && batch.actor) || '顾客';
}

async function subscriptionsFor(memberIds, reader) {
    const ids = [...new Set((memberIds || []).map((id) => docIdOf(id)).filter((id) => id && id !== 'unknown'))];
    if (!ids.length) return new Map();
    const rows = [];
    const collected = await Promise.all(ids.map((id) => data.read(reader, SUBSCRIPTIONS, id)));
    for (const row of collected) {
        if (row && Array.isArray(row.keys) && row.keys.length) rows.push(row);
    }
    return new Map(rows.map((row) => [row._id, row]));
}

/**
 * 顾客点餐/加菜后给所有商家成员推送订阅消息。
 * 每条消息消耗一个授权额度，额度耗尽的成员自动跳过；失败不影响点餐主流程。
 */
async function notifyNewOrder(bill, batch, now) {
    const templateId = TEMPLATE_FIELDS.templateId;
    if (!templateId || !batch || batch.kind !== 'customer' || batch.status !== 'pending') return;
    try {
        const team = await data.read(store.db(), 'merchant_access', 'team');
        if (!team) return;
        const members = [team.owner, ...(team.staff || [])].filter(Boolean);
        const subscriptions = await subscriptionsFor(members.map((member) => member.memberId), store.db());
        if (!subscriptions.size) return;
        const appId = process.env.WECHAT_APP_ID;
        const secret = process.env.WECHAT_APP_SECRET;
        if (!appId || !secret) return;
        const accessToken = await wechat.stableToken(appId, secret);
        const message = {
            template_id: templateId,
            page: 'pages/admin/admin',
            data: {
                [TEMPLATE_FIELDS.dateKey]: { value: nowText(now) },
                [TEMPLATE_FIELDS.thingOrderKey]: { value: orderText(bill, batch) },
                [TEMPLATE_FIELDS.shopKey]: { value: String(bill.table || '').slice(0, 20) || bill.tableCode },
                [TEMPLATE_FIELDS.fromKey]: { value: fromText(bill, batch).slice(0, 20) },
            },
        };
        await Promise.all([...subscriptions.values()].map(async (row) => {
            const key = row.keys[row.keys.length - 1];
            try {
                await wechat.subscribeSend(accessToken, { ...message, to_user: row.openid });
                const rest = row.keys.slice(0, -1);
                if (!rest.length) await store.db().collection(SUBSCRIPTIONS).doc(row._id).remove();
                else await store.db().collection(SUBSCRIPTIONS).doc(row._id).update({ data: { keys: rest, updatedAt: now } });
            } catch (error) {
                // 额度耗尽或用户拒收时清理对应 key，避免反复失败。
                if (/43101/.test(JSON.stringify(error && (error.errMsg || error.message)) || '')) {
                    const rest = row.keys.filter((item) => item !== key);
                    if (!rest.length) await store.db().collection(SUBSCRIPTIONS).doc(row._id).remove();
                    else await store.db().collection(SUBSCRIPTIONS).doc(row._id).update({ data: { keys: rest, updatedAt: now } });
                }
            }
        }));
    } catch (error) {
        // 推送是尽力而为：任何失败都不影响顾客点餐事务。
    }
}

/** 商家在小程序里请求订阅后，把微信返回的一次性授权 key 存档。 */
async function saveSubscription(p, ctx) {
    const member = await requireMember(ctx);
    const keys = Array.isArray(p.keys) ? p.keys.filter((key) => /^[A-Za-z0-9_-]{1,128}$/.test(String(key))) : [];
    if (!keys.length) throw new BusinessError('未获取到订阅授权，请在弹窗中允许接收', 'SUBSCRIPTION_REQUIRED');
    if (keys.length > 3) throw new BusinessError('订阅授权数量过多', 'SUBSCRIPTION_LIMIT');
    const docId = docIdOf(member.memberId);
    const existing = await data.read(store.db(), SUBSCRIPTIONS, docId);
    const merged = [...(existing && Array.isArray(existing.keys) ? existing.keys : []), ...keys].slice(-10);
    await data.write(store.db(), SUBSCRIPTIONS, docId, {
        openid: ctx.openid,
        memberId: member.memberId,
        role: member.role,
        keys: merged,
        updatedAt: Date.now(),
    });
    return { accepted: merged.length };
}

async function requireMember(ctx) {
    const team = await data.read(store.db(), 'merchant_access', 'team');
    if (!team) throw new BusinessError('请先绑定商家账号', 'FORBIDDEN');
    const openid = ctx.openid;
    const member = team.owner && team.owner.openid === openid ? team.owner
        : (team.staff || []).find((person) => person.openid === openid);
    if (!member) throw new BusinessError('请先绑定商家账号', 'FORBIDDEN');
    return member;
}

module.exports = { notifyNewOrder, saveSubscription, TEMPLATE_FIELDS, docIdOf };
