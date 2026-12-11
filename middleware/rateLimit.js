/**
 * In-memory throttle for the login endpoint (no extra dependency).
 *
 * Keyed by IP + submitted username to slow down brute force and credential
 * stuffing. NOTE: this is per-process only. For a multi-instance deployment
 * swap it for express-rate-limit backed by Redis, otherwise each instance keeps
 * its own counter and the effective limit multiplies by the instance count.
 */
const loginAttempts = new Map();

const WINDOW_MS = 15 * 60 * 1000;   // 15 minutes
const MAX_ATTEMPTS = 10;
const MAX_TRACKED_KEYS = 5000;      // bound the map, cleared wholesale when exceeded

function loginAttemptKey(req) {
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    return `${req.ip}:${username}`;
}

function loginRateLimiter(req, res, next) {
    const key = loginAttemptKey(req);
    const now = Date.now();
    const entry = loginAttempts.get(key);

    if (entry && now - entry.firstAt < WINDOW_MS && entry.count >= MAX_ATTEMPTS) {
        const retryInMinutes = Math.ceil((WINDOW_MS - (now - entry.firstAt)) / 60000);
        return res.status(429).json({
            message: `Too many failed sign-in attempts. Try again in ${retryInMinutes} minute(s).`
        });
    }

    if (!entry || now - entry.firstAt >= WINDOW_MS) {
        loginAttempts.set(key, { count: 0, firstAt: now });
    }

    loginAttempts.get(key).count += 1;

    if (loginAttempts.size > MAX_TRACKED_KEYS) loginAttempts.clear();

    return next();
}

/** Clears the throttle after a successful sign-in so honest users are never locked out. */
function clearLoginAttempts(req) {
    loginAttempts.delete(loginAttemptKey(req));
}

module.exports = { loginRateLimiter, clearLoginAttempts };