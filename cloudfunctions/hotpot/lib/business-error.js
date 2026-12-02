/** 错误消息由业务规则明确生成，可以向小程序展示。 */
module.exports = class BusinessError extends Error {
    constructor(message, code) {
        super(message);
        if (code) this.code = code;
    }
};
