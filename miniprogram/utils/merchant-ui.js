const store = require('./store');

async function call(action, payload) {
    const result = await store.service(action, payload || {});
    if (result.error) throw new Error(result.error.message);
    return result.data;
}

function cents(value, label) {
    const text = String(value).trim();
    if (!/^\d{1,6}(?:\.\d{0,2})?$/.test(text)) throw new Error('请填写正确的' + label);
    const [yuans, decimals = ''] = text.split('.');
    return Number(yuans) * 100 + Number(decimals.padEnd(2, '0'));
}

function confirm(title, content) {
    return new Promise((resolve) => wx.showModal({ title, content, success: (result) => resolve(result.confirm), fail: () => resolve(false) }));
}

function toast(title) {
    wx.showToast({ title, icon: 'none', duration: 2000 });
}

module.exports = { call, cents, confirm, toast };
