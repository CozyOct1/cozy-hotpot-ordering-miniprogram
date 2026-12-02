const store = require('./db');

function isMissing(error) {
    const code = error && (error.code || error.errCode);
    const message = error ? [error.message, error.errMsg].filter(Boolean).join(' ') : '';
    return ['DOCUMENT_NOT_FOUND', 'DATABASE_DOCUMENT_NOT_EXIST', 'DATABASE_COLLECTION_NOT_EXIST'].includes(code)
        || /(?:document|collection)(?: with _id .+)? (?:does not exist|not exists?|not found)|(?:记录|文档|集合)不存在/i.test(message);
}

async function read(reader, collection, id) {
    try {
        const response = await reader.collection(collection).doc(id).get();
        const data = Array.isArray(response.data) ? response.data[0] : response.data;
        return data ? { _id: id, ...data } : null;
    } catch (error) {
        if (isMissing(error)) return null;
        throw error;
    }
}

async function transaction(work) {
    const result = await store.db().runTransaction(work);
    return result && Object.prototype.hasOwnProperty.call(result, 'result') ? result.result : result;
}

function write(reader, collection, id, record) {
    const { _id, ...data } = record;
    return reader.collection(collection).doc(id).set({ data });
}

async function list(collection, where) {
    const rows = [];
    const limit = 100;
    while (true) {
        let query = store.db().collection(collection);
        if (where) query = query.where(where);
        const response = await query.orderBy('_id', 'asc').skip(rows.length).limit(limit).get();
        const page = response.data || [];
        rows.push(...page);
        if (page.length < limit) return rows;
    }
}

module.exports = { isMissing, read, transaction, write, list };
