/**
 * Terminal error handling.
 *
 * The error handler MUST be registered last, after every route. It never leaks
 * stack traces or driver internals to the browser in production, and it always
 * answers with JSON so a client never receives an HTML error page from an API
 * route it expected JSON from.
 */
const CONFIG = require('../config');

/** Catch-all for unmatched /api paths. */
function notFoundHandler(req, res) {
    res.status(404).json({
        message: `No API route matches ${req.method} ${req.originalUrl}`,
        path: req.originalUrl
    });
}

/**
 * Maps a thrown value onto an HTTP status + a safe message.
 * Kept separate so it can be unit-tested and reused.
 */
function classify(error) {
    // Malformed JSON body produced by express.json()
    if (error.type === 'entity.parse.failed') {
        return { status: 400, message: 'Malformed JSON in request body.' };
    }
    // Body larger than express.json({ limit })
    if (error.type === 'entity.too.large') {
        return { status: 413, message: 'Request body is too large.' };
    }
    // Duplicate key (two users registering the same username, etc.)
    if (error.code === 11000) {
        return { status: 409, message: 'That record already exists.' };
    }
    // Mongoose schema validation
    if (error.name === 'ValidationError') {
        return { status: 400, message: error.message };
    }
    // Mongoose bad ObjectId / cast failure
    if (error.name === 'CastError') {
        return { status: 400, message: 'Malformed identifier in the request.' };
    }
    // JWT problems reaching a route that expects a token
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
        return { status: 401, message: 'Invalid or expired authentication token.' };
    }
    // Explicit httpError(status, message) thrown inside a controller/transaction
    if (error.status && Number.isInteger(error.status) && error.status >= 400 && error.status < 600) {
        return { status: error.status, message: error.message };
    }

    return { status: error.status || 500, message: error.message };
}

// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
    // If the connection is already gone there is nothing useful to send.
    if (res.headersSent) return next(error);

    const { status, message } = classify(error);

    // 5xx is our fault and must be logged loudly; 4xx is the caller's problem.
    if (status >= 500) {
        console.error(`[ERROR] ${req.method} ${req.originalUrl} -> ${status}`, error.stack || error.message);
    } else {
        console.warn(`[WARN] ${req.method} ${req.originalUrl} -> ${status}: ${message}`);
    }

    const body = {
        message: status >= 500 && CONFIG.IS_PRODUCTION ? 'An unexpected server error occurred.' : message
    };

    // Stack traces are a development aid only.
    if (!CONFIG.IS_PRODUCTION && status >= 500) body.stack = error.stack;

    return res.status(status).json(body);
}

/**
 * Last line of defence for failures that happen OUTSIDE a request (a rejected
 * promise nobody awaited, an uncaught exception). Logs with full context so the
 * process supervisor can decide whether to restart.
 */
function registerProcessGuards() {
    process.on('unhandledRejection', (reason) => {
        console.error('[FATAL] Unhandled promise rejection:', reason);
    });

    process.on('uncaughtException', (error) => {
        console.error('[FATAL] Uncaught exception:', error);
        // The process state is unknown after an uncaught exception; exit and let
        // the supervisor (pm2 / Docker / k8s) restart us cleanly.
        process.exit(1);
    });
}

module.exports = { notFoundHandler, errorHandler, classify, registerProcessGuards };