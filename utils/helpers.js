/**
 * Small request/response helpers shared by the route modules.
 */

/**
 * Copies ONLY the listed keys out of a request body.
 *
 * Every write route funnels client input through this so a caller can never set
 * `_id`, `__v`, `createdAt` or any other field the route did not intend to
 * expose - this is mass-assignment protection.
 */
function pick(source, keys) {
    const out = {};
    if (!source) return out;
    keys.forEach((key) => {
        if (source[key] !== undefined) out[key] = source[key];
    });
    return out;
}

/**
 * Wraps an async route handler so a rejected promise reaches the Express error
 * handler instead of becoming an unhandled rejection.
 */
function asyncHandler(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

/** Generates a prefixed reference number, e.g. genRef('GIN') -> 'GIN-493847'. */
function genRef(prefix) {
    return `${prefix}-${Date.now().toString().slice(-6)}`;
}

/** Guards routes that address a document by Mongo _id rather than a business key. */
function isValidObjectId(value) {
    return typeof value === 'string' && /^[a-fA-F0-9]{24}$/.test(value);
}

/**
 * An error carrying an HTTP status, thrown inside a controller or a
 * transaction callback and rendered by middleware/errorHandler.js.
 */
function httpError(status, message) {
    const error = new Error(message);
    error.status = status;
    return error;
}

/**
 * MongoDB only supports multi-document transactions on a replica set (or via
 * mongos). A standalone mongod refuses them with code 20. Detecting that lets
 * us return an actionable message instead of a generic 500.
 */
function isTransactionUnsupported(error) {
    if (!error) return false;
    const message = String(error.message || '');
    return error.code === 20
        || message.includes('Transaction numbers are only allowed')
        || message.includes('does not support transactions');
}

module.exports = { pick, asyncHandler, genRef, isValidObjectId, httpError, isTransactionUnsupported };