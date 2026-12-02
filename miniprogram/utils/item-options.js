const fmt = require('./format');

function buildGroups(dish) {
    return (dish.specs || []).filter((group) => (group.options || []).length > 0).map((group) => {
        const multi = group.multi === true;
        const optional = group.required === false || group.min === 0;
        const min = optional ? 0 : multi ? Math.max(1, Number(group.min) || 1) : 1;
        const max = multi ? Math.max(min, Math.min(group.options.length, Number(group.max) || group.options.length)) : 1;
        const range = min === max ? `选 ${min} 项` : `选 ${min}–${max} 项`;
        const options = group.options.map((option, index) => {
            const delta = Number(option.delta) || 0;
            return {
                label: option.label,
                delta,
                deltaText: delta ? `${delta > 0 ? '+' : '−'}${fmt.yuan(Math.abs(delta))}` : '',
                selected: !multi && !optional && index === 0,
            };
        });
        return { name: group.name, multi, min, max, range, options };
    });
}

function choose(groups, groupIndex, optionIndex) {
    const group = groups[groupIndex];
    const option = group && group.options[optionIndex];
    if (!option) return groups;
    if (group.multi && !option.selected && group.options.filter((entry) => entry.selected).length >= group.max) {
        return groups;
    }
    const options = group.options.map((entry, index) => ({
        ...entry,
        selected: index === optionIndex
            ? (!entry.selected || (!group.multi && group.min > 0))
            : (group.multi && entry.selected),
    }));
    return groups.map((entry, index) => index === groupIndex ? { ...entry, options } : entry);
}

function invalidGroup(groups) {
    return groups.find((group) => {
        const selected = group.options.filter((option) => option.selected).length;
        return selected < group.min || selected > group.max;
    });
}

function selection(dish, groups, qty) {
    let price = Number(dish.price) || 0;
    const specOptions = [];
    groups.forEach((group) => group.options.forEach((option) => {
        if (!option.selected) return;
        specOptions.push({ group: group.name, label: option.label });
        price += option.delta;
    }));
    return {
        key: JSON.stringify([dish._id, specOptions]),
        dishId: dish._id,
        name: dish.name,
        specLabel: specOptions.map((option) => option.label).join(' / '),
        specOptions,
        price,
        qty,
        subtotal: price * qty,
    };
}

module.exports = { buildGroups, choose, invalidGroup, selection };
