/* ==========================================================================
 * ARSAL ERP SYSTEM - auth.js (SESSION, TOKENS & EXECUTION-LEVEL RBAC)
 * --------------------------------------------------------------------------
 * Owns:
 *   1. Login / logout / session restoration (the server verifies credentials).
 *   2. The cached current user and its right checks (hasRight / isStoreAdmin).
 *   3. The RBAC execution guards every state-changing controller action must
 *      call BEFORE building a payload or firing an apiCall().
 *
 * applyPermissionsUI() only HIDES elements (display:none). That is a usability
 * feature, not a security control - anyone can re-enable a hidden node from
 * DevTools, or call a global function straight from the console.
 *
 * Every state-changing function therefore starts with one of the guards below.
 * They return false BEFORE any payload is built and BEFORE any apiCall() runs,
 * so an unauthorised user can never trigger a database write from the UI.
 *
 * !! IMPORTANT !!
 * This is defence-in-depth on the CLIENT only. A determined attacker can still
 * replay the HTTP request with curl or from the console. The SAME checks (plus
 * company/tenant scoping) MUST be enforced again on the server. Treat these
 * guards as UX protection, never as the authorisation boundary itself.
 * ========================================================================== */

import { API_ENDPOINTS, apiCall, ApiError, getApiToken, setApiToken, clearApiToken, notifyApiFailure } from './api.js';
import * as store from './store.js';
import { events, EVENTS } from './events.js';

// --------------------------------------------------------------------------
// 1. SESSION STATE
// --------------------------------------------------------------------------

let currentUser = null;
const USER_CACHE_KEY = 'arsal_logged_user';

export function getCurrentUser() {
    return currentUser;
}

/** True for SUPERADMIN, or for any authenticated user holding the given right. */
export function hasRight(right) {
    return !!currentUser && (
        currentUser.role === 'SUPERADMIN' ||
        (Array.isArray(currentUser.rights) && currentUser.rights.includes(right))
    );
}

/**
 * GRANULAR RBAC: true only for FULL (edit/manage) access to a module.
 * View-only users hold "<module>_view" keys, which never satisfy this check -
 * a store_view user can see stock but can never add/deduct it.
 */
export function hasEditRight(moduleKey) {
    if (!currentUser) return false;
    if (currentUser.role === 'SUPERADMIN') return true;
    if (Array.isArray(currentUser.editRights)) return currentUser.editRights.includes(moduleKey);
    // Legacy fallback: sessions that only carry the union rights array.
    return Array.isArray(currentUser.rights) && currentUser.rights.includes(moduleKey);
}

/** True when the user can at least SEE the module (view-only or better). */
export function hasViewRight(moduleKey) {
    return hasEditRight(moduleKey) || hasRight(`${moduleKey}_view`);
}

/** Guard for state-changing actions: SUPERADMIN or full module access only. */
export function requireEditRight(moduleKey, actionLabel, alertMessage) {
    if (!hasEditRight(moduleKey)) {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires full (${moduleKey}) access (current: ${role}).`);
        alert(alertMessage || `SECURITY ALERT: You only have VIEW-ONLY access. Full "${moduleKey}" access is required to make changes.`);
        return false;
    }
    return true;
}

/* Lab department portal flags (granular RBAC demo). */
export function isLabAssistant() {
    return hasEditRight('lab_requisition');
}

export function isLabHead() {
    return hasEditRight('lab_head');
}

/** Navigation guard for the Lab portal: assistants, heads, or view-only staff. */
export function canOpenLabView() {
    if (!currentUser) {
        console.warn('[Arsal ERP][SECURITY] BLOCKED navigation to "lab" - no authenticated session.');
        return false;
    }
    const allowed = currentUser.role === 'SUPERADMIN'
        || isLabAssistant()
        || isLabHead()
        || hasRight('inventory_view')
        || hasRight('production_view');
    if (!allowed) {
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "lab" - requires lab rights (current role: ${currentUser.role}).`);
        alert('SECURITY ALERT: You do not have Lab Department access.');
        return false;
    }
    return true;
}

/** Convenience flag used by every Store/Inventory view and action. */
export function isStoreAdmin() {
    return hasRight('inventory');
}

/**
 * STORE ISOLATION - mirrors the backend's requireStoreAccess guard. The
 * Store/Inventory, Requisition and Department Reports datasets are visible
 * only to stakeholders holding at least ONE store-relevant right. A portal
 * user whose only right is outside this set (e.g. sampleman, 'corn_sample')
 * gets NO store nav, NO dept sidebar entry and a blocked view switch.
 */
const STORE_RELEVANT_RIGHTS = [
    'inventory', 'inventory_view',
    'gate', 'gate_view',
    'warehouse',
    'lab_requisition', 'lab_head',
    'accounts', 'crm', 'hr', 'sales', 'procurement',
    'production', 'production_view'
];

/** Silent predicate: may this session see ANY store/requisition/report data? */
export function hasStoreAccess() {
    if (!currentUser) return false;
    if (currentUser.role === 'SUPERADMIN') return true;
    return (currentUser.rights || []).some((right) => STORE_RELEVANT_RIGHTS.includes(right));
}

/** Navigation guard for the Inventory & Store module (alerts when blocked). */
export function canOpenStoreView() {
    if (hasStoreAccess()) return true;
    const role = currentUser ? currentUser.role : 'anonymous';
    console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "inventory" - requires a store-relevant right (current role: ${role}).`);
    alert('SECURITY ALERT: Unauthorized Access! Your role has no Inventory & Store access.');
    return false;
}

/** Navigation guard for the Department Reports module (alerts when blocked). */
export function canOpenReportsView() {
    if (hasStoreAccess()) return true;
    const role = currentUser ? currentUser.role : 'anonymous';
    console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "reports" - requires a store-relevant right (current role: ${role}).`);
    alert('SECURITY ALERT: Unauthorized Access! Your role has no Department Reports access.');
    return false;
}

/** Predicate: true when the current session is a SUPERADMIN (no alert side-effect). */
export function isSuperAdmin() {
    return !!currentUser && currentUser.role === 'SUPERADMIN';
}

// --------------------------------------------------------------------------
// 2. EXECUTION-LEVEL RBAC GUARDS
// --------------------------------------------------------------------------

/**
 * Gate for SUPERADMIN-only operations (companies, departments, user accounts).
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
export function requireSuperAdmin(actionLabel) {
    if (!currentUser || currentUser.role !== 'SUPERADMIN') {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires SUPERADMIN (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! Only Super Admins can perform this action.');
        return false;
    }
    return true;
}

/**
 * Gate for store/inventory operations: SUPERADMIN, or any account holding the
 * 'inventory' right. Null-safe - an anonymous visitor is denied, not crashed.
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
export function requireStoreAdmin(actionLabel, alertMessage) {
    if (!isStoreAdmin()) {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires store management rights (current role: ${role}).`);
        alert(alertMessage || 'SECURITY ALERT: You do not have Store Management rights.');
        return false;
    }
    return true;
}

/**
 * Gate for gatekeeper logistics (inward passes, outward passes, acknowledgments):
 * SUPERADMIN, or any account holding the 'gate' right.
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
export function requireGateAccess(actionLabel) {
    if (!hasRight('gate')) {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires gatekeeper logistics rights (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized! You do not have Gatekeeper Logistics rights.');
        return false;
    }
    return true;
}

/**
 * Lightest guard: any authenticated user. Used by department acknowledgments,
 * which have no dedicated right of their own - the department doing the
 * confirming is the authority. Blocks anonymous access only.
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
export function requireLoggedIn(actionLabel) {
    if (!currentUser) {
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - no authenticated session.`);
        alert('SECURITY ALERT: You must be logged in to perform this action.');
        return false;
    }
    return true;
}

/**
 * Navigation guard used by the app shell's switchTab(). The Super Admin panel
 * is hidden via CSS for normal users, but the view can still be activated by
 * calling switchTab('superadmin') directly from the console.
 * @returns {boolean} true = allowed, false = blocked (alerts internally).
 */
export function canOpenSuperAdminView() {
    if (!currentUser || currentUser.role !== 'SUPERADMIN') {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "superadmin" - requires SUPERADMIN (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! Only Super Admins can perform this action.');
        return false;
    }
    return true;
}

/**
 * Navigation guard for the Procurement module. Mirrors the backend's
 * requireRight('procurement') on /api/v1/procurement: SUPERADMIN implicitly
 * holds every right; a holder of the 'procurement' / 'procurement_view'
 * right passes, and members of the procurement department are let through
 * for the portal view (writes stay right-guarded server-side anyway).
 * @returns {boolean} true = allowed, false = blocked (alerts internally).
 */
export function canOpenProcurementView() {
    if (!currentUser) return false;
    if (currentUser.role === 'SUPERADMIN') return true;
    const rights = currentUser.rights || [];
    const editRights = currentUser.editRights || [];
    const viewRights = currentUser.viewRights || [];
    const granted = rights.includes('procurement') || rights.includes('procurement_view')
        || editRights.includes('procurement') || viewRights.includes('procurement_view')
        || String(currentUser.dept || '').toLowerCase() === 'procurement';
    if (!granted) {
        const role = currentUser.role || 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "procurement" - requires 'procurement' right or procurement department (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! Only procurement staff can access the Procurement module.');
        return false;
    }
    return true;
}

/**
 * Navigation guard for the Quality Control module. Mirrors the backend's
 * requireAnyRight('qc', 'qc_view') on /api/v1/qc: SUPERADMIN, or any holder
 * of the 'qc' / 'qc_view' right (e.g. the Lab Head, nadeem.tahir).
 * @returns {boolean} true = allowed, false = blocked (alerts internally).
 */
export function canOpenQCView() {
    if (!currentUser) return false;
    if (currentUser.role === 'SUPERADMIN') return true;
    const granted = (currentUser.rights || []).some((right) => right === 'qc' || right === 'qc_view');
    if (!granted) {
        const role = currentUser.role || 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "qc" - requires the 'qc' right (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! You do not have Quality Control access.');
        return false;
    }
    return true;
}

/**
 * Navigation guard for the BI Dashboard (SUPERADMIN-only executive view).
 * @returns {boolean} true = allowed, false = blocked (alerts internally).
 */
export function canOpenBIView() {
    if (!currentUser || currentUser.role !== 'SUPERADMIN') {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "bi" - requires SUPERADMIN (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! Only Super Admins can access the BI Dashboard.');
        return false;
    }
    return true;
}

/**
 * Generic right gate for modules without a dedicated helper (HR, CRM, ...):
 * SUPERADMIN passes automatically, everyone else must hold the named right.
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
export function requireRight(right, actionLabel, alertMessage) {
    if (!hasRight(right)) {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires "${right}" rights (current role: ${role}).`);
        alert(alertMessage || 'SECURITY ALERT: Unauthorized! You do not have the required module rights.');
        return false;
    }
    return true;
}

// --------------------------------------------------------------------------
// 3. LOGIN SCREEN / DASHBOARD VISIBILITY
// --------------------------------------------------------------------------

/** Shows the login screen and makes sure no stale session survives. */
export function showLoginScreen() {
    sessionStorage.removeItem(USER_CACHE_KEY);
    clearApiToken();
    currentUser = null;

    let loginModal = document.getElementById('loginModal');
    let mainApp = document.getElementById('mainApp');
    if (loginModal) loginModal.style.display = 'flex';
    if (mainApp) mainApp.style.display = 'none';
}

// --------------------------------------------------------------------------
// 4. LOGIN
// --------------------------------------------------------------------------

/**
 * Login - credentials are verified by the BACKEND, never in the browser.
 *
 * POST /api/v1/auth/login { username, password }
 *   -> 200 { token, expiresIn, user: { id, username, company, dept, role, rights } }
 *
 * The plaintext comparison that used to live here is gone: the browser now only
 * ever holds a signed JWT, and role/rights for the RBAC guards come from the
 * server's copy of the user, never from anything the client can type.
 *
 * On success the module emits AUTH_SIGNED_IN; the app shell (app.js) then
 * launches the dashboard - auth.js contains no rendering logic.
 */
export async function handleLogin(e) {
    e.preventDefault();
    const usernameInput = document.getElementById('loginUsername');
    const passwordInput = document.getElementById('loginPassword');
    const loginErrorEl = document.getElementById('loginError');

    const username = usernameInput.value.trim();
    const password = passwordInput.value;

    if (!username || !password) {
        if (loginErrorEl) loginErrorEl.style.display = 'block';
        return;
    }

    try {
        // Sign in FIRST. Every collection route requires a Bearer token, so
        // fetching data before authenticating would 401 on all endpoints and
        // leave the cache holding nothing useful.
        const response = await apiCall(
            API_ENDPOINTS.login,
            'POST',
            { username, password }
        );

        if (!response || !response.token || !response.user) {
            throw new ApiError('The server did not return a valid authentication response.', {
                code: 'AUTH_MALFORMED', endpoint: API_ENDPOINTS.login, method: 'POST'
            });
        }

        // Persist the token + the server-authoritative profile.
        setApiToken(response.token);
        currentUser = response.user;
        sessionStorage.setItem(USER_CACHE_KEY, JSON.stringify(currentUser));

        // Never keep the password in the DOM once we are authenticated.
        passwordInput.value = '';

        // Now that we hold a token, pull the real data. The store is invalidated
        // first so an earlier (unauthenticated) attempt can never be reused.
        store.invalidate();
        try {
            await store.ensureLoaded();
        } catch (loadError) {
            // A data problem must not prevent the user from signing in.
            console.error('[Arsal ERP] Data could not be loaded after sign-in.', loadError);
        }

        if (loginErrorEl) loginErrorEl.style.display = 'none';
        document.getElementById('loginModal').style.display = 'none';
        events.emit(EVENTS.AUTH_SIGNED_IN);

        console.info(`[Arsal ERP][AUTH] Signed in as "${currentUser.username}" (${currentUser.role}).`);

    } catch (error) {
        console.error('[Arsal ERP][AUTH] Login failed.', error);

        // Make sure a failed attempt never leaves a stale token behind.
        clearApiToken();

        if (loginErrorEl) {
            loginErrorEl.style.display = 'block';
            // Distinguish "wrong password" from "server is down".
            loginErrorEl.textContent = (error && error.code === 'UNAUTHORIZED')
                ? 'Invalid username or password.'
                : 'Cannot reach the ERP server. Make sure the backend is running (node server.js).';
        }

        if (!error || error.code !== 'UNAUTHORIZED') {
            notifyApiFailure('Sign-in', error);
        }
    }
}

// --------------------------------------------------------------------------
// 5. LOGOUT
// --------------------------------------------------------------------------

/**
 * Logout. Drops the cached profile AND the JWT, then reloads so that no
 * rendered view can keep showing data fetched under the old session.
 *
 * The token is stateless: the server does not need to be told. It simply stops
 * being sent, and it expires on its own (JWT_EXPIRES_IN).
 */
export function handleLogout() {
    sessionStorage.removeItem(USER_CACHE_KEY);
    clearApiToken();
    currentUser = null;
    store.invalidate();        // force a clean re-fetch on the next page load
    events.emit(EVENTS.AUTH_LOGGED_OUT);   // interrupts notification polling etc.
    location.reload();
}

// --------------------------------------------------------------------------
// 6. SESSION RESTORATION
// --------------------------------------------------------------------------

/**
 * Restores a session on page load - but only after the BACKEND has confirmed the
 * stored JWT is still valid (GET /api/v1/auth/me).
 *
 * A cached profile alone is NOT trusted: it could have expired, been revoked, or
 * been edited since it was written to sessionStorage. The server's copy of the
 * user also replaces the cached one, so a rights change takes effect on reload.
 *
 * Note the order: the token is validated BEFORE any business data is fetched, so
 * an anonymous visitor never downloads the inventory, gate logs or payroll.
 */
export async function checkSession() {
    const token = getApiToken();
    let savedUser = null;

    try {
        savedUser = JSON.parse(sessionStorage.getItem(USER_CACHE_KEY));
    } catch (error) {
        console.warn('[Arsal ERP][AUTH] Corrupt session found - starting a fresh login.', error);
        savedUser = null;
    }

    // Nothing cached, or no token (e.g. right after logout) -> straight to login.
    if (!savedUser || !token) {
        showLoginScreen();
        return;
    }

    let verifiedUser = null;

    try {
        const response = await apiCall(API_ENDPOINTS.session, 'GET');

        if (!response || !response.user) throw new ApiError('Empty session response.', { code: 'AUTH_MALFORMED' });

        // The server is the source of truth for identity and permissions.
        verifiedUser = Object.assign({}, response.user, { id: response.user.id || response.user.sub });

    } catch (error) {
        if (error && (error.code === 'UNAUTHORIZED' || error.status === 401)) {
            // Expired, tampered or revoked token - drop it and ask for a new sign-in.
            console.warn('[Arsal ERP][AUTH] Stored token rejected by the server - signing out.');
            showLoginScreen();
            return;
        }

        // The backend is unreachable. We cannot verify the token, so we do NOT
        // trust the cached profile: sign out and say why.
        console.error('[Arsal ERP][AUTH] Could not validate the session.', error);
        showLoginScreen();
        notifyApiFailure('Session validation', error);
        return;
    }

    // Only an authenticated caller pays for the bulk data load.
    currentUser = verifiedUser;
    sessionStorage.setItem(USER_CACHE_KEY, JSON.stringify(currentUser));

    try {
        await store.ensureLoaded();
    } catch (error) {
        console.error('[Arsal ERP] Could not load data for the restored session.', error);
    }

    events.emit(EVENTS.AUTH_SESSION_READY);

    console.info(`[Arsal ERP][AUTH] Session restored for "${currentUser.username}".`);
}
