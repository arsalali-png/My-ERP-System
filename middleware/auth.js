/**
 * Authentication and role-based authorization.
 *
 * The role and rights used here come from the SIGNED JWT payload, never from
 * the request body or query string. That is what makes the server-side RBAC
 * trustworthy - a client cannot ask for permissions it does not hold.
 */
const jwt = require('jsonwebtoken');
const CONFIG = require('../config');
const { User } = require('../models/User');

/**
 * Authenticates a request from the "Authorization: Bearer <token>" header and
 * attaches the decoded payload to req.user.
 */
async function authenticate(req, res, next) {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');

    if (!token || scheme !== 'Bearer') {
        return res.status(401).json({ message: 'Authentication required. Provide a Bearer token.' });
    }

    try {
        req.user = jwt.verify(token, CONFIG.JWT_SECRET);
        // Exit Clearance finalize bridge: a deactivated employee must be
        // blocked from logging into the ERP immediately.
        const dbUser = await User.findById(req.user.sub).lean();
        if (dbUser && dbUser.isActive === false) {
            return res.status(401).json({ message: 'Your ERP access has been deactivated. Contact HR.' });
        }
        return next();
    } catch (error) {
        const message = error.name === 'TokenExpiredError'
            ? 'Your session has expired. Please sign in again.'
            : 'Invalid authentication token.';
        return res.status(401).json({ message });
    }
}

/** SUPERADMIN only: companies, departments, user accounts, the audit log. */
function requireSuperAdmin(req, res, next) {
    if (!req.user || req.user.role !== 'SUPERADMIN') {
        return res.status(403).json({ message: 'Forbidden: Super Admin rights are required.' });
    }
    return next();
}

/**
 * Route-guard factory. Requires the SUPERADMIN role or ALL of the listed rights.
 *   router.post('/', authenticate, requireRight('gate'), handler)
 *
 * Mirrors requireStoreAdmin() / requireGateAccess() in the front-end.
 */
function requireRight(...required) {
    return (req, res, next) => {
        const granted = req.user && (
            req.user.role === 'SUPERADMIN' ||
            required.every((right) => Array.isArray(req.user.rights) && req.user.rights.includes(right))
        );
        if (!granted) {
            return res.status(403).json({
                message: `Forbidden: ${required.join(' and ')} rights are required.`
            });
        }
        return next();
    };
}

/**
 * Same contract, but grants when the caller holds ANY ONE of the listed rights
 * (e.g. payroll reads are open to 'hr' OR 'accounts' holders).
 */
function requireAnyRight(...alternatives) {
    return (req, res, next) => {
        const granted = req.user && (
            req.user.role === 'SUPERADMIN' ||
            (Array.isArray(req.user.rights) &&
                alternatives.some((right) => req.user.rights.includes(right)))
        );
        if (!granted) {
            return res.status(403).json({
                message: `Forbidden: one of the following rights is required: ${alternatives.join(', ')}.`
            });
        }
        return next();
    };
}

/**
 * EDIT-level guard factory. Requires the SUPERADMIN role or ALL of the listed
 * full-access (edit) rights. View-only users hold "<module>_view" keys, which
 * never satisfy this guard - that is the granular RBAC boundary:
 *   GET  routes -> requireRight / requireAnyRight  (view OR edit)
 *   POST/PUT/DELETE -> requireEditRight            (edit only)
 *
 * Legacy tokens that predate the granular model carry only the union `rights`
 * array; for those, the union is consulted as a fallback so old sessions keep
 * working until they re-login.
 */
function hasEditRight(user, right) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    if (Array.isArray(user.editRights)) return user.editRights.includes(right);
    // Legacy fallback: pre-granular tokens only carry the union.
    return Array.isArray(user.rights) && user.rights.includes(right);
}

function requireEditRight(...required) {
    return (req, res, next) => {
        const granted = required.every((right) => hasEditRight(req.user, right));
        if (!granted) {
            return res.status(403).json({
                message: `Forbidden: full (${required.join(' and ')}) access is required - your account has view-only permission.`
            });
        }
        return next();
    };
}

function requireAnyEditRight(...alternatives) {
    return (req, res, next) => {
        const granted = alternatives.some((right) => hasEditRight(req.user, right));
        if (!granted) {
            return res.status(403).json({
                message: `Forbidden: one of the following full-access rights is required: ${alternatives.join(', ')}.`
            });
        }
        return next();
    };
}

/** Predicate form, for checks that depend on the request body (e.g. status transitions). */
function hasRight(user, right) {
    if (!user) return false;
    return user.role === 'SUPERADMIN' || (Array.isArray(user.rights) && user.rights.includes(right));
}

/**
 * STORE ISOLATION. The Store/Inventory, Requisition and Department Reports
 * datasets are restricted to stakeholders holding at least ONE store-relevant
 * right. A portal user whose ONLY right lives outside this set - e.g. the
 * Sample Man ('corn_sample') - is denied every store read with 403, exactly
 * mirroring the frontend's hasStoreAccess() sidebar lockdown.
 */
const STORE_RELEVANT_RIGHTS = [
    'inventory', 'inventory_view',
    'gate', 'gate_view',
    'warehouse',
    'lab_requisition', 'lab_head',
    'accounts', 'crm', 'hr', 'sales', 'procurement',
    'production', 'production_view',
    'maintenance', 'maintenance_view',
    'fleet', 'fleet_view',
    'ehs', 'ehs_view'
];

function hasStoreAccess(user) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    return Array.isArray(user.rights) && user.rights.some((right) => STORE_RELEVANT_RIGHTS.includes(right));
}

function requireStoreAccess(req, res, next) {
    if (hasStoreAccess(req.user)) return next();
    return res.status(403).json({
        message: 'Forbidden: your role has no Store, Requisition or Department Reports access.'
    });
}

/** Builds the JWT payload: identity plus the permissions the client will render. */
function buildTokenPayload(user) {
    // Granular arrays travel with the token; `rights` stays as the union for
    // every legacy hasRight() reader.
    const rights = user.rights && Array.isArray(user.rights) && user.rights.length
        ? user.rights
        : [...new Set([...(user.viewRights || []), ...(user.editRights || [])])];
    return {
        sub: user._id.toString(),   // subject - the canonical user id
        username: user.username,
        role: user.role,
        viewRights: user.viewRights || [],
        editRights: user.editRights || [],
        rights,
        company: user.company,
        dept: user.dept,
        jobTitle: user.jobTitle || ''
    };
}

function signToken(user) {
    return jwt.sign(buildTokenPayload(user), CONFIG.JWT_SECRET, { expiresIn: CONFIG.JWT_EXPIRES_IN });
}

module.exports = { authenticate, requireSuperAdmin, requireRight, requireAnyRight, requireEditRight, requireAnyEditRight, hasRight, hasEditRight, hasStoreAccess, requireStoreAccess, buildTokenPayload, signToken };