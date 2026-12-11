/**
 * Authentication routes.
 *   POST /api/v1/auth/login  - verify credentials, issue a JWT
 *   GET  /api/v1/auth/me     - resolve the profile behind the current token
 */
const express = require('express');
const bcrypt = require('bcryptjs');

const CONFIG = require('../config');
const { User, toPublicUser } = require('../models/User');
const AuditLog = require('../models/AuditLog');
const { authenticate, signToken } = require('../middleware/auth');
const { loginRateLimiter, clearLoginAttempts } = require('../middleware/rateLimit');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

/** Login payload rules. Rejects operators and oversized values before bcrypt runs. */
const loginRules = {
    username: {
        required: true, type: 'string', minLength: 1, maxLength: 64,
        pattern: /^[A-Za-z0-9._-]+$/
    },
    password: { required: true, type: 'string', minLength: 1, maxLength: 128 }
};

/**
 * A valid bcrypt hash of a throw-away string. Comparing against it when the
 * requested user does not exist keeps the response time of "unknown user" and
 * "wrong password" indistinguishable, so the endpoint cannot be used to
 * enumerate valid usernames.
 */
const DUMMY_HASH = '$2b$12$s6quZHu8G7BE.FpcmyX3H.IPa4GOh.mWZ1If26m/.CRlhNrWQPK3C';

/** Best-effort auth audit entry - logging must never break a login response. */
const auditAuth = ({ actor, action, ip }) => AuditLog.create({
    actor,
    actorRole: 'UNKNOWN',
    resource: 'auth',
    action,
    detail: { ip },
    ip: ip || null
}).catch(() => {});

/**
 * POST /api/v1/auth/login
 * Body: { username: string, password: string }
 * 200:  { token, expiresIn, user: { id, username, company, dept, role, rights } }
 * 400:  { message }  - missing credentials
 * 401:  { message }  - invalid credentials (deliberately vague)
 * 429:  { message }  - throttled
 */
router.post('/login', loginRateLimiter, validate(loginRules), asyncHandler(async (req, res) => {
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');

    if (!username || !password) {
        return res.status(400).json({ message: 'Both username and password are required.' });
    }

    // +password: the field is select:false, so it must be requested explicitly.
    const user = await User.findOne({ username }).select('+password');

    // Unknown user: burn the same amount of CPU as a real comparison, then fail
    // with the identical message used for a wrong password.
    if (!user) {
        await bcrypt.compare(password, DUMMY_HASH);
        return res.status(401).json({ message: 'Invalid username or password.' });
    }

    const passwordMatches = await user.verifyPassword(password);
    if (!passwordMatches) {
        console.warn(`[AUTH] Failed sign-in attempt for "${username}" from ${req.ip}`);
        // Repeated failures are exactly what an administrator needs to see.
        await auditAuth({ actor: username, action: 'LOGIN_FAILED', ip: req.ip });
        return res.status(401).json({ message: 'Invalid username or password.' });
    }

    const token = signToken(user);

    // Correct credentials: forgive the earlier failed attempts for this account.
    clearLoginAttempts(req);

    await AuditLog.create({
        actor: user.username, actorRole: user.role, actorCompany: user.company || null,
        action: 'LOGIN', resource: 'auth', detail: { ip: req.ip }, ip: req.ip || null
    }).catch(() => { /* never block the response on logging */ });

    console.log(`[AUTH] Sign-in OK for "${username}" (${user.role})`);

    return res.json({
        token,
        expiresIn: CONFIG.JWT_EXPIRES_IN,
        user: toPublicUser(user)
    });
}));

/**
 * GET /api/v1/auth/me
 * The client calls this on page load to restore a session instead of trusting
 * sessionStorage.
 */
router.get('/me', authenticate, (req, res) => {
    res.json({ user: req.user });
});

module.exports = router;