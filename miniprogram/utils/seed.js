/** 虚构示例数据，用于本地演示与自动化测试。金额单位为分。 */
const CATEGORIES = [
    { _id: 'cat_pot', name: '锅底' },
    { _id: 'cat_drink', name: '饮品' },
    { _id: 'cat_3', name: '蔬菜' },
    { _id: 'cat_6', name: '荤菜' },
    { _id: 'cat_9', name: '主食' },
].map((category, index) => ({ ...category, sort: index + 1, enabled: true }));

const IMAGE = {
    cat_pot: '/images/cat-pot.png',
    cat_drink: '/images/cat-drink.png',
    cat_3: '/images/cat-veg.png',
    cat_6: '/images/cat-meat.png',
    cat_9: '/images/cat-staple.png',
    cat_extra: '/images/cat-staple.png',
};

const POT_SIZE = [{ name: '锅型', options: [{ label: '小锅', delta: 0 }, { label: '大锅', delta: 600 }] }];

const DISHES = [
    { _id: 'dish_pot_002', name: '菌汤示例锅', categoryId: 'cat_pot', price: 1200, isPot: true, specs: POT_SIZE },
    { _id: 'dish_pot_004', name: '椒香示例锅', categoryId: 'cat_pot', price: 1500, isPot: true, specs: POT_SIZE },
    { _id: 'dish_drink_001', name: '示例柠檬饮', categoryId: 'cat_drink', price: 800 },
    { _id: 'dish_3_001', name: '示例鲜菇', categoryId: 'cat_3', price: 300 },
    { _id: 'dish_6_001', name: '示例牛肉片', categoryId: 'cat_6', price: 700 },
    { _id: 'dish_9_001', name: '示例米饭', categoryId: 'cat_9', price: 400 },
].map((dish, index) => ({
    desc: '',
    tag: '',
    specs: [],
    ...dish,
    image: IMAGE[dish.categoryId],
    enabled: true,
    sort: index + 1,
}));

const TABLES = Array.from({ length: 11 }, (_, index) => {
    const code = String(1001 + index);
    return {
        _id: 'table_' + code,
        code,
        displayCode: code,
        name: code + ' 桌',
        seats: 4,
        enabled: true,
        sort: index + 1,
    };
});

module.exports = { CATEGORIES, DISHES, TABLES, IMAGE };
