const merchant = require('../../utils/merchant-ui');
const seed = require('../../utils/seed');
const fmt = require('../../utils/format');

const SORT_MODES = ['manual', 'priceAsc', 'priceDesc'];
const SORT_NAMES = ['手动排序', '价格从低到高', '价格从高到低'];
const PAGE_SIZE = 30;

function emptyGroup() {
    return { name: '', multi: false, required: true, min: '1', max: '1', options: [{ label: '', deltaYuan: '0' }] };
}

function editableGroup(group) {
    return {
        name: group.name, multi: group.multi === true, required: group.required !== false && group.min !== 0,
        min: String(group.min === undefined ? 1 : group.min),
        max: String(group.max === undefined ? (group.multi ? group.options.length : 1) : group.max),
        options: group.options.map((option) => ({ label: option.label, deltaYuan: fmt.plainYuan(option.delta) })),
    };
}

function saveGroup(group) {
    return {
        name: group.name.trim(), multi: group.multi, required: group.required,
        min: group.required ? group.multi ? Number(group.min) : 1 : 0,
        max: group.multi ? Number(group.max) : 1,
        options: group.options.map((option) => ({
            label: option.label.trim(), delta: merchant.cents(option.deltaYuan, '规格加价'),
        })),
    };
}

function readBase64(filePath) {
    return new Promise((resolve, reject) => wx.getFileSystemManager().readFile({
        filePath, encoding: 'base64', success: (response) => resolve(response.data), fail: reject,
    }));
}

function compress(src) {
    return new Promise((resolve, reject) => wx.compressImage({
        src, quality: 55, compressedWidth: 900,
        success: (response) => resolve(response.tempFilePath), fail: reject,
    }));
}

async function imageContent(file) {
    let encoded = await readBase64(file.tempFilePath);
    if (encoded.length > 870000) encoded = await readBase64(await compress(file.tempFilePath));
    return encoded;
}

Page({
    data: {
        activeTab: 'dish', viewState: 'loading', errorText: '',
        categories: [], dishes: [], displayList: [], hasMore: false, matchCount: 0,
        categoryNames: [], categoryIndex: 0, sortNames: SORT_NAMES, sortIndex: 0,
        search: '', filterCategory: 0, filterNames: [],
        showEditor: false, editingId: '', form: {}, formError: '', saving: false, uploading: false, actionId: '',
    },

    onShow() {
        this.loadData();
    },

    async loadData() {
        if (this.loadingCatalog) return;
        this.loadingCatalog = true;
        this.setData({ viewState: 'loading', errorText: '' });
        try {
            await getApp().ready();
            const result = await merchant.call('merchant.catalog');
            const categories = result.categories || [];
            this.setData({
                categories, dishes: result.dishes || [], viewState: 'ready',
                categoryNames: categories.map((row) => row.name),
                filterNames: ['全部分类', ...categories.map((row) => row.name)],
                filterCategory: Math.min(this.data.filterCategory, categories.length),
            }, () => this.buildDisplay());
        } catch (error) {
            this.setData({ viewState: 'error', errorText: error.message });
        } finally {
            this.loadingCatalog = false;
        }
    },

    buildDisplay(end = PAGE_SIZE) {
        const { activeTab, search, filterCategory, categories, dishes } = this.data;
        const query = search.trim().toLowerCase();
        if (activeTab === 'category') {
            const counts = new Map();
            dishes.forEach((dish) => counts.set(dish.categoryId, (counts.get(dish.categoryId) || 0) + 1));
            this.setData({ hasMore: false, matchCount: categories.length, displayList: categories.map((row) => ({
                ...row,
                dishCount: counts.get(row._id) || 0,
                sortText: SORT_NAMES[SORT_MODES.indexOf(row.sortMode)] || SORT_NAMES[0],
            })) });
            return;
        }
        const filter = categories[filterCategory - 1];
        const categoryLabels = new Map(categories.map((row) => [row._id, row.name]));
        this.matches = dishes.filter((dish) => (!filter || dish.categoryId === filter._id)
                && (!query || [dish.name, dish.desc, ...(dish.tags || [])].join(' ').toLowerCase().includes(query)));
        this.categoryLabels = categoryLabels;
        this.showDisplay(end);
    },

    showDisplay(end) {
        const list = this.matches || [];
        this.setData({
            hasMore: list.length > end,
            matchCount: list.length,
            displayList: list.slice(0, end).map((dish) => {
                const categoryName = this.categoryLabels.get(dish.categoryId) || '未分类';
                const labels = new Set([categoryName, ...(dish.isPot ? ['锅底'] : []), ...(dish.tags || [])]);
                return {
                    _id: dish._id, name: dish.name, image: fmt.dishPhoto(dish),
                    soldOut: dish.soldOut, enabled: dish.enabled,
                    priceText: fmt.yuan(dish.price),
                    labelText: [...labels].join(' · '),
                    stateText: dish.enabled === false ? '已隐藏' : dish.soldOut ? '暂时售罄' : '在售',
                };
            }),
        });
    },

    showMore() { this.showDisplay(this.data.displayList.length + PAGE_SIZE); },

    switchTab(event) {
        if (this.data.activeTab === event.currentTarget.dataset.tab || this.data.actionId) return;
        this.setData({ activeTab: event.currentTarget.dataset.tab }, () => this.buildDisplay());
    },

    onSearch(event) {
        this.setData({ search: event.detail.value }, () => this.buildDisplay());
    },

    clearSearch() {
        this.setData({ search: '', filterCategory: 0 }, () => this.buildDisplay());
    },

    onFilter(event) {
        this.setData({ filterCategory: Number(event.detail.value) }, () => this.buildDisplay());
    },

    editRecord(record) {
        const categoryId = record.categoryId || (this.data.categories[0] || {})._id || '';
        this.setData({
            showEditor: true, editingId: record._id || '', formError: '',
            categoryIndex: Math.max(0, this.data.categories.findIndex((row) => row._id === categoryId)),
            sortIndex: Math.max(0, SORT_MODES.indexOf(record.sortMode)),
            form: {
                name: record.name || '', categoryId,
                priceYuan: record.price === undefined ? '' : fmt.plainYuan(record.price),
                image: record.image || '', imageUrl: record.imageUrl || '', desc: record.desc || '',
                tags: (record.tags || (record.tag ? [record.tag] : [])).join('、'),
                specs: (record.specs || []).map(editableGroup),
                enabled: record.enabled !== false, soldOut: record.soldOut === true,
                isPot: record.isPot === undefined ? categoryId === 'cat_pot' : record.isPot,
                sort: String(record.sort === undefined ? 99 : record.sort), sortMode: record.sortMode || 'manual',
            },
        });
    },

    openCreate() {
        if (this.data.activeTab === 'dish' && !this.data.categories.length) {
            this.setData({ activeTab: 'category' }, () => {
                this.buildDisplay();
                this.editRecord({});
            });
            return;
        }
        this.editRecord({});
    },

    openEdit(event) {
        const list = this.data.activeTab === 'dish' ? this.data.dishes : this.data.categories;
        const record = list.find((row) => row._id === event.currentTarget.dataset.id);
        if (record) this.editRecord(record);
    },

    closeEditor() {
        if (!this.data.saving && !this.data.uploading) this.setData({ showEditor: false });
    },
    stopScroll() {},

    onField(event) {
        const { field } = event.currentTarget.dataset;
        this.setData({ ['form.' + field]: event.detail.value, formError: '' });
    },

    onCategory(event) {
        const index = Number(event.detail.value);
        const category = this.data.categories[index];
        if (category) this.setData({ categoryIndex: index, 'form.categoryId': category._id });
    },

    onSort(event) {
        const index = Number(event.detail.value);
        this.setData({ sortIndex: index, 'form.sortMode': SORT_MODES[index] });
    },

    addGroup() {
        this.setData({ 'form.specs': this.data.form.specs.concat(emptyGroup()) });
    },

    removeGroup(event) {
        const index = event.currentTarget.dataset.group;
        this.setData({ 'form.specs': this.data.form.specs.filter((group, i) => i !== index) });
    },

    updateGroup(event) {
        const { group, field } = event.currentTarget.dataset;
        const path = 'form.specs[' + group + '].';
        this.setData({ [path + field]: event.detail.value, formError: '' });
    },

    addOption(event) {
        const index = event.currentTarget.dataset.group;
        const options = this.data.form.specs[index].options.concat({ label: '', deltaYuan: '0' });
        this.setData({ ['form.specs[' + index + '].options']: options });
    },

    removeOption(event) {
        const { group, option } = event.currentTarget.dataset;
        const options = this.data.form.specs[group].options.filter((row, i) => i !== option);
        this.setData({ ['form.specs[' + group + '].options']: options });
    },

    updateOption(event) {
        const { group, option, field } = event.currentTarget.dataset;
        this.setData({ ['form.specs[' + group + '].options[' + option + '].' + field]: event.detail.value });
    },

    chooseImage() {
        if (this.data.uploading || this.data.saving) return;
        wx.chooseMedia({
            count: 1, mediaType: ['image'], sizeType: ['compressed'],
            success: (result) => this.uploadImage(result.tempFiles[0]),
        });
    },

    async uploadImage(file) {
        this.setData({ uploading: true, formError: '' });
        try {
            const base64 = await imageContent(file);
            const result = await merchant.call('merchant.uploadImage', { base64 });
            this.setData({ 'form.image': result.fileID, 'form.imageUrl': file.tempFilePath });
        } catch (error) {
            this.setData({ formError: error.message || '图片上传失败，请重试' });
        } finally {
            this.setData({ uploading: false });
        }
    },

    removeImage() {
        this.setData({ 'form.image': '', 'form.imageUrl': '' });
    },

    async saveItem() {
        if (this.data.saving || this.data.uploading) return;
        this.setData({ saving: true, formError: '' });
        try {
            const { form, editingId, activeTab } = this.data;
            const base = { name: form.name.trim(), sort: Number(form.sort), enabled: form.enabled };
            if (editingId) base._id = editingId;
            if (activeTab === 'dish') {
                const dish = {
                    ...base, categoryId: form.categoryId,
                    price: merchant.cents(form.priceYuan, '菜品价格'), desc: form.desc,
                    image: form.image || seed.IMAGE[form.categoryId] || '',
                    tags: form.tags.split(/[,，、\n]/).map((tag) => tag.trim()).filter(Boolean),
                    specs: form.specs.map(saveGroup), isPot: form.isPot, soldOut: form.soldOut,
                };
                await merchant.call('merchant.saveDish', { dish });
            } else {
                await merchant.call('merchant.saveCategory', { category: { ...base, sortMode: form.sortMode } });
            }
            this.setData({ showEditor: false });
            this.loadData();
        } catch (error) {
            this.setData({ formError: error.message });
        } finally {
            this.setData({ saving: false });
        }
    },

    async toggleSoldOut(event) {
        const dish = this.data.dishes.find((row) => row._id === event.currentTarget.dataset.id);
        if (!dish || this.data.actionId) return;
        this.setData({ actionId: dish._id });
        try {
            const soldOut = !dish.soldOut;
            await merchant.call('merchant.selloutDish', { id: dish._id, soldOut });
            const index = this.data.dishes.findIndex((row) => row._id === dish._id);
            if (index >= 0) {
                const shown = this.data.displayList.length;
                this.setData({ ['dishes[' + index + '].soldOut']: soldOut }, () => this.buildDisplay(Math.max(shown, PAGE_SIZE)));
            }
            merchant.toast(soldOut ? '已标记售罄' : '已恢复销售');
        } catch (error) {
            merchant.toast(error.message);
        } finally {
            this.setData({ actionId: '' });
        }
    },

    async removeItem(event) {
        if (this.data.actionId) return;
        const isDish = this.data.activeTab === 'dish';
        const id = event.currentTarget.dataset.id;
        const content = isDish ? '菜品将从菜单中移除，旧账单中的菜品信息仍可查看。' : '请先移走或移除分类中的菜品。';
        this.setData({ actionId: id });
        try {
            if (!await merchant.confirm(isDish ? '移除菜品' : '移除分类', content)) return;
            await merchant.call(isDish ? 'merchant.removeDish' : 'merchant.removeCategory', { id });
            this.loadData();
        } catch (error) {
            merchant.toast(error.message);
        } finally {
            this.setData({ actionId: '' });
        }
    },
});
