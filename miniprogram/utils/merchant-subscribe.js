/** 商家订阅消息（顾客点餐/加菜的微信服务通知）。 */
const NOTIFY_TEMPLATE_ID = 'YEmH0AGlwVVpFWF8hfLBxQAtFWWAWMnHqpi02D4WJL0';

/**
 * 请求一次订阅授权并通知服务端记录。
 * 微信规定一次授权只够推送一条，所以每次进入工作台都可以再请求一次。
 */
async function requestNotifySubscription(store) {
    if (typeof wx.requestSubscribeMessage !== 'function') return { supported: false, accepted: false };
    const result = await new Promise((resolve) => {
        wx.requestSubscribeMessage({
            tmplIds: [NOTIFY_TEMPLATE_ID],
            success: resolve,
            fail: () => resolve(null),
        });
    });
    if (!result || result[NOTIFY_TEMPLATE_ID] !== 'accept') return { supported: true, accepted: false };
    const saved = store ? await store.service('merchant.subscribe', { keys: ['accept'] }) : null;
    return { supported: true, accepted: !saved || !saved.error };
}

module.exports = { NOTIFY_TEMPLATE_ID, requestNotifySubscription };
