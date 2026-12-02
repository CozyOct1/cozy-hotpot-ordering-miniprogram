/** In-memory subset of the CloudBase document API with optimistic transaction conflicts. */
const copy = (item) => structuredClone(item);

const command = {
    eq: (value) => (entry) => entry === value,
    neq: (value) => (entry) => entry !== value,
    gt: (value) => (entry) => entry > value,
    gte: (value) => (entry) => entry >= value,
    lt: (value) => (entry) => entry < value,
    lte: (value) => (entry) => entry <= value,
    in: (values) => (entry) => values.includes(entry),
    and: (conditions) => (entry) => conditions.every((check) => check(entry)),
    or: (conditions) => (entry) => conditions.some((check) => check(entry)),
};

function matches(record, filter) {
    if (typeof filter === 'function') return filter(record);
    return Object.entries(filter).every(([name, condition]) => typeof condition === 'function'
        ? condition(record[name])
        : record[name] === condition);
}

function compare(a, b) {
    if (a < b) return -1;
    return a > b ? 1 : 0;
}

function memoryDb(initial = {}, options = {}) {
    let version = 0;
    let id = 0;
    const collections = new Map();
    const versions = new Map();
    function records(name) {
        if (!collections.has(name)) collections.set(name, new Map());
        return collections.get(name);
    }
    function keyFor(name, id) {
        return JSON.stringify([name, id]);
    }
    function commit({ name, id, data }) {
        if (data) records(name).set(id, data);
        else records(name).delete(id);
        versions.set(keyFor(name, id), ++version);
    }
    for (const [name, rows] of Object.entries(initial)) {
        for (const row of rows) commit({ name, id: row._id, data: copy(row) });
    }

    function source(tx) {
        function documentOperation(work) {
            if (!tx || !options.rejectParallelTransactionOperations) return work();
            if (tx.operationInFlight) {
                const error = new Error('[ResourceUnavailable.TransactionBusy] Another operation is using this transaction');
                error.code = 'DATABASE_TRANSACTION_FAIL';
                return Promise.reject(error);
            }
            tx.operationInFlight = true;
            return Promise.resolve().then(work).finally(() => { tx.operationInFlight = false; });
        }

        return {
            command,
            collection(name) {
                function doc(id) {
                    if (!id) throw new Error('Document ID required');
                    const key = keyFor(name, id);
                    function find() {
                        if (tx && !tx.reads.has(key)) tx.reads.set(key, versions.get(key));
                        return tx && tx.writes.has(key) ? tx.writes.get(key).data : records(name).get(id);
                    }
                    function set(row) {
                        if (tx && !tx.reads.has(key)) tx.reads.set(key, versions.get(key));
                        const change = { name, id, data: row == null ? null : { ...copy(row), _id: id } };
                        if (tx) tx.writes.set(key, change);
                        else commit(change);
                    }
                    return {
                        get: () => documentOperation(async () => {
                            const data = find();
                            await Promise.resolve();
                            if (!data && options.throwOnNotFound) throw new Error('document with _id ' + id + ' does not exist');
                            return { data: data ? copy(data) : null };
                        }),
                        set: ({ data }) => documentOperation(async () => {
                            set(data);
                            return { _id: id };
                        }),
                        update: ({ data }) => documentOperation(async () => {
                            const old = find();
                            if (!old) throw new Error('document with _id ' + id + ' does not exist');
                            set({ ...old, ...data });
                            return { stats: { updated: 1 } };
                        }),
                        remove: () => documentOperation(async () => {
                            set(null);
                            return { stats: { removed: 1 } };
                        }),
                    };
                }
                function query(filters = [], order = [], offset = 0, count = Infinity) {
                    return {
                        where(filter) { return query(filters.concat(filter), order, offset, count); },
                        orderBy(field, direction) { return query(filters, order.concat([[field, direction]]), offset, count); },
                        skip(number) { return query(filters, order, number, count); },
                        limit(number) { return query(filters, order, offset, number); },
                        async get() {
                            if (tx) throw new Error('CloudBase transactions require single-document access');
                            const selected = Array.from(records(name).values()).filter((row) => filters.every((filter) => matches(row, filter)));
                            selected.sort((a, b) => {
                                for (const [field, direction] of order) {
                                    const dif = compare(a[field], b[field]);
                                    if (dif) return direction === 'desc' ? -dif : dif;
                                }
                                return 0;
                            });
                            return { data: copy(selected.slice(offset, offset + count)) };
                        },
                    };
                }
                return {
                    ...query(),
                    doc,
                    async add({ data }) {
                        const key = data._id || 'mock_' + ++id;
                        if (records(name).has(key)) throw new Error('Duplicate document');
                        await doc(key).set({ data });
                        return { _id: key };
                    },
                };
            },
        };
    }

    return {
        ...source(),
        async createCollection(name) { records(name); },
        async runTransaction(work) {
            for (let attempt = 0; attempt < 12; attempt += 1) {
                const tx = { reads: new Map(), writes: new Map() };
                const result = await work(source(tx));
                if (options.beforeCommit) await options.beforeCommit(tx, attempt);
                const conflicts = Array.from(tx.reads).some(([key, readVersion]) => (
                    (!options.writeConflictsOnly || tx.writes.has(key)) && versions.get(key) !== readVersion
                ));
                if (conflicts) continue;
                for (const change of tx.writes.values()) commit(change);
                return options.wrapTransaction ? { result } : result;
            }
            throw new Error('Too many concurrent writes');
        },
    };
}

module.exports = { memoryDb };
