const preview = require('../../utils/preview-runtime');

const TABLES = [
    { code: '1003', title: '1003 桌 · 空桌', desc: '可以开桌点餐' },
    { code: '1001', title: '1001 桌 · 用餐中', desc: '已有锅底和一批待接单菜品' },
    { code: '1002', title: '1002 桌 · 已结算', desc: '上一轮已结账，可重新开桌' },
    { code: '9999', title: '9999 · 无效桌码', desc: '验证无效桌码提示' },
];

Page({
    data: { tables: TABLES },
    choose(event) {
        preview.finishScan(event.currentTarget.dataset.code);
    },
    cancel() {
        preview.cancelScan();
    },
});
