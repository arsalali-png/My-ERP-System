/**
 * Request validation and NoSQL-injection defence.
 *
 * Two layers:
 *   1. rejectNoSqlInjection() - a global guard that refuses any request body
 *      containing MongoDB operators ({"$ne": null}) or dotted/prototype keys.
 *      Without it, a body such as {"username": {"$ne": null}} can reach a query
 *      and change its meaning.
 *   2. validate(schema) - a small declarative validator applied per route, so
 *      required fields, types and ranges are checked before any controller runs.
 *
 * Deliberately dependency-free: the rules are plain objects, easy to read and
 * to audit next to the route they protect.
 */

/** Keys MongoDB treats specially, plus prototype-pollution vectors. */
const FORBIDDEN_KEY = /^\$|\./;
const FORBIDDEN_EXACT = new Set(['__proto__', 'constructor', 'prototype']);

/** Depth limit so a deeply nested body cannot cause a stack overflow. */
const MAX_DEPTH = 8;

/**
 * Returns the first offending key found in `value`, or null.
 * Scalars are always safe; only object KEYS are inspected.
 */
function findUnsafeKey(value, depth = 0) {
    if (depth > MAX_DEPTH) return 'depth';
    if (value === null || typeof value !== 'object') return null;

    if (Array.isArray(value)) {
        for (const entry of value) {
            const found = findUnsafeKey(entry, depth + 1);
            if (found) return found;
        }
        return null;
    }

    for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEY.test(key) || FORBIDDEN_EXACT.has(key)) return key;
        const found = findUnsafeKey(value[key], depth + 1);
        if (found) return found;
    }
    return null;
}

/**
 * Global middleware. Mount once, before the routers.
 * A rejected request never reaches a controller or a Mongoose query.
 */
function rejectNoSqlInjection(req, res, next) {
    const offending = findUnsafeKey(req.body) || findUnsafeKey(req.query) || findUnsafeKey(req.params);
    if (offending) {
        return res.status(400).json({
            message: `Invalid field name "${offending}" in the request. Query operators are not accepted.`
        });
    }
    return next();
}

/**
 * Coerces a value to a finite number. Accepts numeric strings because several
 * legacy forms post amounts as text; rejects anything that is not a number once
 * trimmed (including objects such as {"$gt": 0} and arrays).
 * @returns {number|null} null when the value cannot be read as a number.
 */
function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/** True when a value is a plain scalar the schema can reason about. */
function isScalar(value) {
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Builds a validation middleware from a schema object.
 *
 *   validate({ qty: { type: 'number', min: 0 } })                 // defaults to req.body
 *   validate({ page: { type: 'number', min: 1 } }, 'query')       // GET query strings
 *
 * Supported per field:
 *   required, type ('string'|'number'|'boolean'|'array'), min, max, minLength,
 *   maxLength, enum, pattern, default
 *
 * Numeric fields are coerced in place on the validated source, so controllers
 * always receive real numbers regardless of what the client sent. Because
 * req.query can be re-parsed by Express 5, the coerced values are ALSO exposed
 * on req.validated, which is the safe place to read them from.
 *
 * Unknown fields are left alone (routes whitelist what they persist via pick()).
 */
function validate(schema, source = 'body') {
    return (req, res, next) => {
        const target = req[source] || {};
        const errors = [];
        const validated = {};

        for (const [field, rule] of Object.entries(schema)) {
            const raw = target[field];
            const missing = raw === undefined || raw === null || raw === '';

            if (missing) {
                if (rule.default !== undefined) {
                    target[field] = rule.default;
                    validated[field] = rule.default;
                } else if (rule.required) errors.push(`${field} is required.`);
                continue;
            }

            switch (rule.type) {
                case 'number': {
                    const parsed = toNumber(raw);
                    if (parsed === null) { errors.push(`${field} must be a number.`); break; }
                    if (rule.min !== undefined && parsed < rule.min) errors.push(`${field} must be >= ${rule.min}.`);
                    if (rule.max !== undefined && parsed > rule.max) errors.push(`${field} must be <= ${rule.max}.`);
                    target[field] = parsed;
                    validated[field] = parsed;
                    break;
                }
                case 'string': {
                    if (typeof raw !== 'string') { errors.push(`${field} must be a string.`); break; }
                    const value = raw.trim();
                    if (rule.minLength !== undefined && value.length < rule.minLength) {
                        errors.push(`${field} must be at least ${rule.minLength} character(s).`);
                    }
                    if (rule.maxLength !== undefined && value.length > rule.maxLength) {
                        errors.push(`${field} must be at most ${rule.maxLength} character(s).`);
                    }
                    if (rule.enum && !rule.enum.includes(value)) {
                        errors.push(`${field} must be one of: ${rule.enum.join(', ')}.`);
                    }
                    if (rule.pattern && !rule.pattern.test(value)) {
                        errors.push(`${field} has an invalid format.`);
                    }
                    target[field] = value;
                    validated[field] = value;
                    break;
                }
                case 'boolean': {
                    if (typeof raw !== 'boolean') {
                        if (raw === 'true') target[field] = true;
                        else if (raw === 'false') target[field] = false;
                        else errors.push(`${field} must be true or false.`);
                    }
                    validated[field] = target[field];
                    break;
                }
                case 'array': {
                    if (!Array.isArray(raw)) { errors.push(`${field} must be an array.`); break; }
                    if (rule.of === 'string' && !raw.every(isScalar)) errors.push(`${field} must contain simple values.`);
                    if (rule.enum && !raw.every((v) => rule.enum.includes(v))) {
                        errors.push(`${field} must only contain: ${rule.enum.join(', ')}.`);
                    }
                    validated[field] = target[field];
                    break;
                }
                default: {
                    if (!isScalar(raw)) errors.push(`${field} must be a simple value.`);
                    validated[field] = raw;
                }
            }
        }

        if (errors.length) {
            return res.status(400).json({ message: 'Validation failed.', errors });
        }

        req.validated = Object.assign(req.validated || {}, validated);
        return next();
    };
}

module.exports = { validate, rejectNoSqlInjection, toNumber };