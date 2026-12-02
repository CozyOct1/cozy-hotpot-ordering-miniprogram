const fmt = require('../../utils/format');
const options = require('../../utils/item-options');

Component({
    properties: {
        dishes: { type: Array, value: [] },
        single: { type: Boolean, value: false },
        buttonText: { type: String, value: '确认' },
        busy: { type: Boolean, value: false },
    },

    data: {
        query: '',
        searchValue: '',
        scrollAnchor: 0,
        visibleDishes: [],
        dish: null,
        groups: [],
        quantity: 1,
        totalText: '¥0.00',
        canConfirm: false,
        optionError: '',
    },

    observers: {
        dishes(dishes) { this.filterDishes(dishes, this.data.query); },
    },

    methods: {
        filterDishes(dishes, query) {
            const visibleDishes = (dishes || [])
                .filter((item) => !query || (item.name || '').toLowerCase().includes(query))
                .map(({ _id, name, price }) => ({ _id, name, priceText: fmt.yuan(price) }));
            this.setData({ visibleDishes, scrollAnchor: this.data.scrollAnchor + 1 });
        },

        search(event) {
            const searchValue = event.detail.value;
            const query = searchValue.trim().toLowerCase();
            if (query !== this.data.query) this.filterDishes(this.data.dishes, query);
            this.setData({ query, searchValue });
        },

        clearSearch() {
            this.filterDishes(this.data.dishes, '');
            this.setData({ query: '', searchValue: '' });
        },

        selectDish(event) {
            const dish = this.data.dishes.find((item) => item._id === event.currentTarget.dataset.id);
            if (!dish || this.data.busy) return;
            const groups = options.buildGroups(dish).map((group) => ({
                ...group,
                options: group.options.map((option) => ({ ...option, selected: false })),
            }));
            this.updateSelection(dish, groups, 1);
        },

        selectOption(event) {
            if (this.data.busy) return;
            const { group, option } = event.currentTarget.dataset;
            const groups = options.choose(this.data.groups, Number(group), Number(option));
            if (groups === this.data.groups) {
                this.setData({ optionError: '已达到此规格的可选上限' });
                return;
            }
            this.updateSelection(this.data.dish, groups, this.data.quantity);
        },

        adjust(event) {
            if (this.data.busy) return;
            const quantity = Math.min(99, Math.max(1, this.data.quantity + Number(event.currentTarget.dataset.delta)));
            this.updateSelection(this.data.dish, this.data.groups, quantity);
        },

        updateSelection(dish, groups, quantity) {
            const selected = options.selection(dish, groups, quantity);
            this.setData({
                dish,
                groups,
                quantity,
                totalText: fmt.yuan(selected.subtotal),
                canConfirm: !options.invalidGroup(groups),
                optionError: '',
            });
        },

        clear() {
            if (!this.data.busy) this.setData({ dish: null, groups: [], quantity: 1, canConfirm: false, optionError: '' });
        },

        confirm() {
            const { busy, dish, groups, quantity, canConfirm } = this.data;
            if (busy || !dish || !canConfirm) return;
            const { dishId, qty, specOptions } = options.selection(dish, groups, quantity);
            this.triggerEvent('pick', { item: { dishId, qty, specOptions } });
        },
    },
});
