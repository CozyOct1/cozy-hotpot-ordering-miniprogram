const merchant = require('../../utils/merchant-ui');
const seed = require('../../utils/seed');
const fmt = require('../../utils/format');

const SORT_MODES = ['manual', 'priceAsc', 'priceDesc'];
const SORT_NAMES = ['手动排序', '价格从低到高', '价格从高到低'];
const PAGE_SIZE = 30;
const MAX_BATCH_PHOTOS = 9;
const MAX_IMAGE_BYTES = 640 * 1024;
const MAX_IMAGE_BASE64 = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
// 优先压到 68 KiB 内，使 JSON 请求体低于网关 100 KiB 文本上限；压不到时仍可用二进制正文上传到 640 KiB。
const COMPACT_IMAGE_BYTES = 68 * 1024;
const COMPACT_IMAGE_BASE64 = Math.ceil(COMPACT_IMAGE_BYTES / 3) * 4;
const COMPRESS_STEPS = [
    { quality: 55, compressedWidth: 900 },
    { quality: 42, compressedWidth: 760 },
    { quality: 32, compressedWidth: 640 },
    { quality: 24, compressedWidth: 520 },
    { quality: 16, compressedWidth: 420 },
];

function splitTerms(value) {
    return (value || '').split(/[,，、\n]/).map((term) => term.trim()).filter(Boolean);
}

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

function compress(src, step) {
    return new Promise((resolve, reject) => wx.compressImage({
        src, quality: step.quality, compressedWidth: step.compressedWidth,
        success: (response) => resolve(response.tempFilePath || src), fail: reject,
    }));
}

async function imageContent(file) {
    let uploadPath = file.uploadPath || file.tempFilePath;
    if (file.uploadPath) {
        const base64 = await readBase64(uploadPath);
        if (base64.length <= MAX_IMAGE_BASE64) return { base64, uploadPath };
    }
    const knownSize = Number(file.size) || 0;
    let best = null;
    let compressionError = null;
    if (!file.uploadPath && knownSize > 0 && knownSize <= COMPACT_IMAGE_BYTES) {
        const base64 = await readBase64(uploadPath);
        if (base64.length <= COMPACT_IMAGE_BASE64) return { base64, uploadPath };
        if (base64.length <= MAX_IMAGE_BASE64) best = { base64, uploadPath };
    }
    let sourcePath = uploadPath;
    for (const step of COMPRESS_STEPS) {
        let compressedPath;
        try {
            compressedPath = await compress(sourcePath, step);
        } catch (error) {
            compressionError = error;
            break;
        }
        let base64;
        try {
            base64 = await readBase64(compressedPath);
        } catch (error) {
            compressionError = error;
            break;
        }
        sourcePath = compressedPath;
        if (base64.length <= MAX_IMAGE_BASE64) best = { base64, uploadPath: compressedPath };
        if (base64.length <= COMPACT_IMAGE_BASE64) return { base64, uploadPath: compressedPath };
    }
    if (best) return best;
    if (!file.uploadPath && (knownSize === 0 || knownSize <= MAX_IMAGE_BYTES)) {
        try {
            const base64 = await readBase64(uploadPath);
            if (base64.length <= MAX_IMAGE_BASE64) return { base64, uploadPath };
        } catch (error) { /* 保留压缩错误以便提示 */ }
    }
    if (compressionError) throw new Error('照片处理失败，请重新选择照片后重试');
    throw new Error('照片仍无法处理，请换一张照片后重试');
}

Page({
    data: {
        activeTab: 'dish', viewState: 'loading', errorText: '',
        categories: [], dishes: [], displayList: [], hasMore: false, matchCount: 0,
        categoryNames: [], categoryIndex: 0, sortNames: SORT_NAMES, sortIndex: 0,
        search: '', filterCategory: 0, filterNames: [],
        showEditor: false, editingId: '', form: {}, formError: '', saving: false, uploading: false, actionId: '',
        showDetails: false, showSpecs: false,
        showBatch: false, batchRows: [], batchChoosing: false, batchBusy: false, batchError: '',
        batchPickingId: '', batchPickingPath: '', batchQuery: '', batchChoices: [], batchHasMore: false,
        batchUnmapped: 0, batchPending: 0, batchFailed: 0, batchSaved: 0,
    },

    onShow() {
        this.loadData();
    },

    onUnload() {
        this.unloaded = true;
    },

    async loadData() {
        if (this.loadingCatalog) return;
        this.loadingCatalog = true;
        this.setData({ viewState: 'loading', errorText: '' });
        try {
            await getApp().ready();
            const result = await merchant.call('merchant.catalog');
            if (this.unloaded) return;
            const categories = result.categories || [];
            const selectedCategory = this.data.categories[this.data.filterCategory - 1];
            const visibleCount = Math.max(PAGE_SIZE, this.data.displayList.length);
            this.setData({
                categories, dishes: result.dishes || [], viewState: 'ready',
                categoryNames: categories.map((row) => row.name),
                filterNames: ['全部分类', ...categories.map((row) => row.name)],
                filterCategory: selectedCategory ? categories.findIndex((row) => row._id === selectedCategory._id) + 1 : 0,
            }, () => {
                this.buildDisplay(visibleCount);
                if (this.data.batchPickingId) this.filterBatchDishes(this.data.batchQuery);
            });
        } catch (error) {
            if (!this.unloaded) this.setData({ viewState: 'error', errorText: error.message });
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
                && (!query || [dish.name, dish.desc, ...(dish.tags || []), ...(dish.aliases || [])].join(' ').toLowerCase().includes(query)));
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

    clearKeyword() {
        this.setData({ search: '' }, () => this.buildDisplay());
    },

    onFilter(event) {
        this.setData({ filterCategory: Number(event.detail.value) }, () => this.buildDisplay());
    },

    editRecord(record) {
        const categoryId = record.categoryId || (this.data.categories[0] || {})._id || '';
        this.editingImage = record.image || '';
        const form = {
            name: record.name || '', categoryId,
            priceYuan: record.price === undefined ? '' : fmt.plainYuan(record.price),
            image: record.image || '', imageUrl: record.imageUrl || '', desc: record.desc || '',
            tags: (record.tags || (record.tag ? [record.tag] : [])).join('、'),
            aliases: (record.aliases || []).join('、'),
            specs: (record.specs || []).map(editableGroup),
            enabled: record.enabled !== false, soldOut: record.soldOut === true,
            isPot: record.isPot === undefined ? categoryId === 'cat_pot' : record.isPot,
            sort: String(record.sort === undefined ? 99 : record.sort), sortMode: record.sortMode || 'manual',
        };
        this.initialForm = JSON.stringify(form);
        this.setData({
            showEditor: true, editingId: record._id || '', formError: '', showDetails: false, showSpecs: false,
            categoryIndex: Math.max(0, this.data.categories.findIndex((row) => row._id === categoryId)),
            sortIndex: Math.max(0, SORT_MODES.indexOf(record.sortMode)),
            form,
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

    async closeEditor() {
        if (!this.data.showEditor || this.data.saving || this.data.uploading || this.closingEditor) return;
        if (JSON.stringify(this.data.form) === this.initialForm) {
            this.setData({ showEditor: false });
            return;
        }
        this.closingEditor = true;
        try {
            if (await merchant.confirm('放弃未保存的修改？', '返回后，这次编辑的内容会丢失。') && !this.unloaded) {
                this.setData({ showEditor: false });
            }
        } finally {
            this.closingEditor = false;
        }
    },
    toggleDetails() { this.setData({ showDetails: !this.data.showDetails }); },
    toggleSpecs() { this.setData({ showSpecs: !this.data.showSpecs }); },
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
            success: (result) => {
                if (result.tempFiles && result.tempFiles[0]) this.uploadImage(result.tempFiles[0]);
            },
        });
    },

    async uploadImage(file) {
        this.setData({ uploading: true, formError: '' });
        try {
            const { base64 } = await imageContent(file);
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

    openBatch() {
        if (this.data.actionId || !this.data.dishes.length) return;
        if (this.data.batchSaved && this.data.batchSaved === this.data.batchRows.length) this.setBatchRows([]);
        this.setData({ showBatch: true, batchPickingId: '', batchError: '' });
    },

    closeBatch() {
        if (this.data.batchBusy || this.data.batchChoosing) return;
        if (this.data.batchPickingId) {
            this.setData({ batchPickingId: '', batchChoices: [], batchHasMore: false });
            return;
        }
        this.setData({ showBatch: false });
    },

    setBatchRows(rows) {
        const counts = { unmapped: 0, ready: 0, error: 0, saved: 0 };
        rows.forEach((row) => {
            if (row.status !== 'uploading') counts[row.status] += 1;
        });
        this.setData({
            batchRows: rows, batchUnmapped: counts.unmapped, batchPending: counts.ready + counts.error,
            batchFailed: counts.error, batchSaved: counts.saved,
        });
    },

    updateBatchRow(id, changes) {
        this.setBatchRows(this.data.batchRows.map((row) => row.id === id ? { ...row, ...changes } : row));
    },

    chooseBatchPhotos() {
        const slots = MAX_BATCH_PHOTOS - this.data.batchRows.length;
        if (slots <= 0 || this.data.batchBusy || this.data.batchChoosing) return;
        this.setData({ batchChoosing: true, batchError: '' });
        wx.chooseMedia({
            count: slots, mediaType: ['image'], sourceType: ['album'], sizeType: ['compressed'],
            success: (result) => {
                if (this.unloaded) return;
                const photos = (result.tempFiles || []).filter((file) => file.tempFilePath).slice(0, slots);
                const rows = photos.map((file) => {
                    this.nextBatchId = (this.nextBatchId || 0) + 1;
                    return {
                        id: String(this.nextBatchId), tempFilePath: file.tempFilePath, size: file.size || 0,
                        uploadPath: '', status: 'unmapped',
                        dishId: '', dishName: '', expectedImage: '', replacesImage: false, error: '',
                    };
                });
                this.setBatchRows(this.data.batchRows.concat(rows));
            },
            fail: (error) => {
                if (!this.unloaded && !/cancel/i.test(error?.errMsg || '')) {
                    this.setData({ batchError: '无法打开相册，请重新选择照片' });
                }
            },
            complete: () => {
                if (!this.unloaded) this.setData({ batchChoosing: false });
            },
        });
    },

    openBatchDishPicker(event) {
        const row = this.data.batchRows.find((item) => item.id === event.currentTarget.dataset.id);
        if (!row || row.status === 'saved' || this.data.batchBusy || this.data.batchChoosing) return;
        if (this.data.viewState === 'error') this.loadData();
        this.setData({ batchPickingId: row.id, batchPickingPath: row.tempFilePath, batchError: '' });
        this.filterBatchDishes('');
    },

    onBatchDishSearch(event) {
        this.filterBatchDishes(event.detail.value);
    },

    showMoreBatchDishes() {
        this.filterBatchDishes(this.data.batchQuery, this.data.batchChoices.length + PAGE_SIZE);
    },

    filterBatchDishes(value, end = PAGE_SIZE) {
        const { batchRows, batchPickingId, categories, dishes } = this.data;
        const query = value.trim().toLowerCase();
        const assigned = new Set(batchRows.filter((row) => row.id !== batchPickingId).map((row) => row.dishId));
        const labels = new Map(categories.map((category) => [category._id, category.name]));
        const matches = dishes.filter((dish) => !assigned.has(dish._id) &&
            (!query || [dish.name, ...(dish.aliases || []), labels.get(dish.categoryId)].join(' ').toLowerCase().includes(query)));
        const batchChoices = matches.slice(0, end).map((dish) => ({
            _id: dish._id, name: dish.name, categoryName: labels.get(dish.categoryId) || '未分类',
        }));
        this.setData({ batchQuery: value, batchChoices, batchHasMore: matches.length > end });
    },

    assignBatchDish(event) {
        const { batchRows, batchPickingId, dishes } = this.data;
        const dish = dishes.find((item) => item._id === event.currentTarget.dataset.id);
        const row = batchRows.find((item) => item.id === batchPickingId);
        if (!dish || !row || row.status === 'saved' || this.data.batchBusy) return;
        if (batchRows.some((item) => item.id !== row.id && item.dishId === dish._id)) return;
        this.updateBatchRow(row.id, {
            status: 'ready', dishId: dish._id, dishName: dish.name, expectedImage: dish.image || '',
            replacesImage: !!dish.image && !/^\/images\/cat-/.test(dish.image), error: '',
        });
        this.closeBatch();
    },

    removeBatchPhoto(event) {
        if (this.data.batchBusy || this.data.batchChoosing) return;
        const { id } = event.currentTarget.dataset;
        this.setBatchRows(this.data.batchRows.filter((row) => row.id !== id || row.status === 'saved'));
    },

    async uploadBatch() {
        const { batchBusy, batchChoosing, batchPending, batchUnmapped, batchRows } = this.data;
        if (batchBusy || batchChoosing || batchUnmapped || !batchPending) return;
        this.setData({ batchBusy: true, batchError: '' });
        try {
            for (const row of batchRows) {
                if (this.unloaded) break;
                if (row.status === 'saved') continue;
                this.updateBatchRow(row.id, { status: 'uploading', error: '' });
                try {
                    const { base64, uploadPath } = await imageContent(row);
                    if (this.unloaded) break;
                    if (uploadPath !== row.tempFilePath && uploadPath !== row.uploadPath) {
                        this.updateBatchRow(row.id, { uploadPath });
                    }
                    const result = await merchant.call('merchant.setDishPhoto', {
                        id: row.dishId, expectedImage: row.expectedImage, base64,
                    });
                    if (this.unloaded) break;
                    this.updateBatchRow(row.id, { status: 'saved' });
                    this.setData({
                        dishes: this.data.dishes.map((dish) => (
                            dish._id === row.dishId ? { ...dish, image: result.image, imageUrl: row.tempFilePath } : dish
                        )),
                    });
                } catch (error) {
                    if (!this.unloaded) this.updateBatchRow(row.id, {
                        status: 'error', error: error.message || '照片处理失败，请重试或重新选择照片',
                    });
                }
            }
            if (this.unloaded) return;
            if (this.data.batchFailed) await this.loadData();
            else this.buildDisplay(Math.max(this.data.displayList.length, PAGE_SIZE));
        } finally {
            if (!this.unloaded) this.setData({ batchBusy: false });
        }
    },

    async saveItem() {
        if (this.data.saving || this.data.uploading || this.closingEditor) return;
        this.setData({ saving: true, formError: '' });
        try {
            const { form, editingId, activeTab } = this.data;
            const base = { name: form.name.trim(), sort: Number(form.sort), enabled: form.enabled };
            if (editingId) base._id = editingId;
            if (activeTab === 'dish') {
                const dish = {
                    ...base, categoryId: form.categoryId,
                    price: merchant.cents(form.priceYuan, '菜品价格'), desc: form.desc,
                    image: editingId && !form.image && !this.editingImage ? '' : form.image || seed.IMAGE[form.categoryId] || '',
                    tags: splitTerms(form.tags), aliases: splitTerms(form.aliases),
                    specs: form.specs.map(saveGroup), isPot: form.isPot, soldOut: form.soldOut,
                };
                await merchant.call('merchant.saveDish', editingId ? { dish, expectedImage: this.editingImage } : { dish });
            } else {
                await merchant.call('merchant.saveCategory', { category: { ...base, sortMode: form.sortMode } });
            }
            this.setData({ showEditor: false });
            this.loadData();
        } catch (error) {
            const formError = error.message || '保存失败，请重试';
            this.setData({
                formError,
                showDetails: this.data.showDetails || /描述|标签|别名|图片/.test(formError),
                showSpecs: this.data.showSpecs || /规格|选项|顺序/.test(formError),
            });
        } finally {
            this.setData({ saving: false });
        }
    },

    openDishActions(event) {
        const { id } = event.currentTarget.dataset;
        const dish = this.data.dishes.find((row) => row._id === id);
        if (!dish || this.data.actionId) return;
        const soldOut = !dish.soldOut;
        wx.showActionSheet({
            itemList: [soldOut ? '标记售罄' : '恢复销售', '移除菜品'],
            success: ({ tapIndex }) => {
                if (this.unloaded || this.data.activeTab !== 'dish') return;
                if (tapIndex === 0) return this.setSoldOut(id, soldOut);
                if (tapIndex === 1) return this.removeItem(id);
            },
        });
    },

    async setSoldOut(id, soldOut) {
        if (this.data.actionId || !this.data.dishes.some((row) => row._id === id)) return;
        this.setData({ actionId: id });
        try {
            await merchant.call('merchant.selloutDish', { id, soldOut });
            const index = this.data.dishes.findIndex((row) => row._id === id);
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

    removeCategory(event) {
        return this.removeItem(event.currentTarget.dataset.id);
    },

    async removeItem(id) {
        if (this.data.actionId) return;
        const isDish = this.data.activeTab === 'dish';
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
