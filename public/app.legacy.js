/* ==========================================================================
 * ARSAL ERP SYSTEM - CLIENT DATA ACCESS LAYER (REST API EDITION)
 * --------------------------------------------------------------------------
 * This block is the ONLY place in the front-end that talks to the persistence
 * layer (the future database). Every other function in this file operates on
 * the in-memory state cache declared further down.
 *
 * MIGRATION NOTES (v1 localStorage  ->  v2 REST API)
 * -------------------------------------------------
 *  * Every localStorage.getItem / localStorage.setItem call has been removed.
 *  * Writes now follow a strict "server-first" strategy:
 *        1. build the payload from the form
 *        2. await the HTTP response
 *        3. commit the change into the in-memory cache
 *        4. re-render the affected views
 *    If step 2 fails the cache is never touched, so the UI can never display a
 *    change that the database rejected.
 *  * All initial data (companies, departments, users, inventory, gate logs,
 *    requisitions, invoices, CRM and HR) is fetched during bootstrap - BEFORE
 *    the dashboard is launched.
 *
 * BACKEND CONTRACT (already implemented by server.js)
 * --------------------------------------------------
 *  1. Point API_CONFIG.BASE_URL at your server (default '/api/v1', same origin).
 *  2. Routes live in API_ENDPOINTS and use standard REST verbs
 *     (GET list / GET by id / POST / PUT / DELETE).
 *  3. Collections may be returned as a bare array OR wrapped in
 *     { data: [] }, { items: [] }, { results: [] } or { records: [] } -
 *     every envelope is supported by extractCollectionPayload().
 *  4. Authentication is a bearer token issued by POST /auth/login and stored by
 *     setApiToken(); apiCall() attaches it to every request automatically.
 *  5. There is NO offline mock adapter any more. A missing route or an
 *     unreachable server surfaces as a real error instead of sample data.
 * ========================================================================== */

// --------------------------------------------------------------------------
// 1. API CONFIGURATION
// --------------------------------------------------------------------------
const API_CONFIG = {
    // Root of the REST API. Leading slash = same-origin path.
    BASE_URL: '/api/v1',

    // Abort any request that takes longer than this (milliseconds).
    TIMEOUT_MS: 15000,

    // Default headers sent with every request.
    HEADERS: { 'Accept': 'application/json' },

    // 'same-origin' | 'include' | 'omit' - use 'include' if you use cookies
    // for authentication instead of bearer tokens.
    CREDENTIALS: 'same-origin',

    // sessionStorage (NOT localStorage) keeps the auth token out of the
    // browser's persistent storage. Delete this if you use cookies only.
    TOKEN_STORAGE_KEY: 'arsal_auth_token',

    // The client never falls back to sample data: if a route is missing or the
    // server is down, the UI reports the real error rather than showing rows
    // that do not exist in the database.

    // Set to true to log every request in the browser console.
    LOG_REQUESTS: false
};

// --------------------------------------------------------------------------
// 2. ENDPOINT MAP - plug your real routes in here
// --------------------------------------------------------------------------
const API_ENDPOINTS = {
    // --- authentication (server-issued JWT; credentials never touch this file) ---
    login:        `${API_CONFIG.BASE_URL}/auth/login`,  // POST { username, password } -> { token, user }
    session:      `${API_CONFIG.BASE_URL}/auth/me`,     // GET  (Bearer token)        -> { user }

    companies:    `${API_CONFIG.BASE_URL}/companies`,      // GET, POST
    departments:  `${API_CONFIG.BASE_URL}/departments`,    // GET, POST
    users:        `${API_CONFIG.BASE_URL}/users`,          // GET, POST, DELETE /users/:username
    inventory:    `${API_CONFIG.BASE_URL}/inventory`,      // GET, POST, PUT /inventory/:id, DELETE /inventory/:id
    requisitions: `${API_CONFIG.BASE_URL}/requisitions`,   // GET, POST, PUT /requisitions/:id
    gateEntries:  `${API_CONFIG.BASE_URL}/gate-entries`,   // GET, POST, PUT /gate-entries/:id   (Inward)
    gateOutward:  `${API_CONFIG.BASE_URL}/gate-outward`,   // GET, POST, PUT /gate-outward/:id   (Outward)
    invoices:     `${API_CONFIG.BASE_URL}/invoices`,       // GET, POST
    crm:          `${API_CONFIG.BASE_URL}/crm/leads`,      // GET, POST, PUT; PUT /:id/close-won
    hr:           `${API_CONFIG.BASE_URL}/hr/employees`,   // GET, POST
    payrollList:  `${API_CONFIG.BASE_URL}/hr/payroll`,     // GET  (hr or accounts)
    payrollRun:   `${API_CONFIG.BASE_URL}/hr/payroll/process`, // POST { period } -> { run, invoice }
    notifications:`${API_CONFIG.BASE_URL}/notifications`,  // GET; PUT /:id/read; PUT /read-all
    deptLogs:     `${API_CONFIG.BASE_URL}/logs`,           // GET (department operational logs)

    // --- analytics (aggregated in MongoDB, not in the browser) ---
    storeSummary: `${API_CONFIG.BASE_URL}/analytics/store-summary`,
    reports:      `${API_CONFIG.BASE_URL}/analytics/reports`
};

// --------------------------------------------------------------------------
// 3. CENTRALISED HTTP UTILITY
//    Single entry point for every network call in the application.
//    Usage: await apiCall(API_ENDPOINTS.inventory, 'POST', payload)
// --------------------------------------------------------------------------

/** Normalised transport-level error thrown by apiCall(). */
class ApiError extends Error {
    constructor(message, meta = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = meta.status || 0;          // HTTP status (0 = no response)
        this.code = meta.code || 'API_ERROR';    // TIMEOUT | NETWORK_ERROR | NOT_FOUND | ...
        this.details = meta.details === undefined ? null : meta.details;
        this.endpoint = meta.endpoint || '';
        this.method = meta.method || 'GET';
    }
}

function buildRequestUrl(endpoint) {
    const raw = String(endpoint === undefined || endpoint === null ? '' : endpoint).trim();
    if (/^https?:\/\//i.test(raw)) return raw;                 // absolute URL wins
    if (raw.startsWith('/')) return raw;                        // already a server path
    const base = String(API_CONFIG.BASE_URL || '').replace(/\/+$/, '');
    const path = raw.replace(/^\/+/, '');
    return base ? `${base}/${path}` : `/${path}`;
}

function getApiToken() {
    try { return sessionStorage.getItem(API_CONFIG.TOKEN_STORAGE_KEY); }
    catch (error) { console.warn('[Arsal ERP][API] Token storage unavailable.', error); return null; }
}

function setApiToken(token) {
    try {
        if (token) sessionStorage.setItem(API_CONFIG.TOKEN_STORAGE_KEY, token);
        else sessionStorage.removeItem(API_CONFIG.TOKEN_STORAGE_KEY);
    } catch (error) {
        console.warn('[Arsal ERP][API] Could not persist the auth token.', error);
    }
}

/** Removes the stored JWT (sign-out, or after a rejected token). */
function clearApiToken() {
    setApiToken(null);
}

function buildRequestHeaders(extraHeaders) {
    const headers = Object.assign({}, API_CONFIG.HEADERS, extraHeaders || {});
    const token = getApiToken();
    if (token && !headers.Authorization) headers.Authorization = `Bearer ${token}`;
    headers['X-Client'] = 'arsal-erp-web';
    return headers;
}

async function readResponsePayload(response) {
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') || '';
    try {
        if (contentType.indexOf('application/json') !== -1) return await response.json();
        const text = await response.text();
        if (!text) return null;
        try { return JSON.parse(text); }
        catch (parseError) { return { message: text }; }
    } catch (readError) {
        console.warn('[Arsal ERP][API] Could not parse the response body.', readError);
        return null;
    }
}

function extractServerMessage(payload, fallbackMessage) {
    if (!payload) return fallbackMessage;
    if (typeof payload === 'string') return payload;
    return payload.message || payload.error ||
        (Array.isArray(payload.errors) ? payload.errors.join(', ') : null) ||
        fallbackMessage;
}

/**
 * Perform a single REST call.
 *
 * AUTHENTICATION: the JWT stored by setApiToken() is attached automatically as
 * "Authorization: Bearer <token>" to every outbound request (see
 * buildRequestHeaders). Callers never deal with headers.
 *
 * @param {string} endpoint  Absolute path or URL (usually from API_ENDPOINTS).
 * @param {string} [method]  HTTP verb - GET, POST, PUT, PATCH or DELETE.
 * @param {*} [data]         JSON body (ignored for GET).
 * @param {object} [options] { headers, timeout, credentials }.
 * @returns {Promise<*>}    Parsed JSON payload returned by the backend.
 * @throws  {ApiError}      Normalised error (TIMEOUT / NETWORK_ERROR / HTTP_ERROR).
 */
async function apiCall(endpoint, method = 'GET', data = null, options = {}) {
    const httpMethod = String(method || 'GET').toUpperCase();
    const url = buildRequestUrl(endpoint);
    const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : API_CONFIG.TIMEOUT_MS;

    // Timeout handling via AbortController so a hung backend can never freeze the UI.
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    let timeoutHandle = null;
    if (controller && timeout > 0) {
        timeoutHandle = setTimeout(function () { timedOut = true; controller.abort(); }, timeout);
    }

    const startedAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

    try {
        const headers = buildRequestHeaders(options.headers);
        const init = {
            method: httpMethod,
            headers: headers,
            credentials: options.credentials || API_CONFIG.CREDENTIALS
        };
        if (controller) init.signal = controller.signal;

        // Only send a body for verbs that accept one.
        if (data !== null && data !== undefined && httpMethod !== 'GET' && httpMethod !== 'HEAD') {
            init.body = JSON.stringify(data);
            const hasContentType = Object.keys(headers).some(function (key) { return key.toLowerCase() === 'content-type'; });
            if (!hasContentType) headers['Content-Type'] = 'application/json';
        }

        if (API_CONFIG.LOG_REQUESTS) console.debug(`[Arsal ERP][API] ${httpMethod} ${url}`, data || '');

        const response = await fetch(url, init);
        const payload = await readResponsePayload(response);

        if (!response.ok) {
            let code = 'HTTP_ERROR';
            if (response.status === 404) code = 'NOT_FOUND';
            else if (response.status === 401 || response.status === 403) code = 'UNAUTHORIZED';
            else if (response.status >= 500) code = 'SERVER_ERROR';
            throw new ApiError(
                extractServerMessage(payload, `The server rejected the request (HTTP ${response.status}).`),
                { status: response.status, code: code, details: payload, endpoint: url, method: httpMethod }
            );
        }

        return payload;

    } catch (error) {
        if (error instanceof ApiError) throw error;

        // Aborted because of our own timeout -> friendly message, no crash.
        if (timedOut || (error && error.name === 'AbortError')) {
            throw new ApiError('The ERP server took too long to respond. Nothing was saved - please try again.', {
                code: 'TIMEOUT', endpoint: url, method: httpMethod, details: error
            });
        }

        // DNS failure, server down, CORS, offline browser, etc.
        throw new ApiError('Could not reach the ERP server. Check your connection and try again.', {
            code: 'NETWORK_ERROR', endpoint: url, method: httpMethod, details: error
        });

    } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (API_CONFIG.LOG_REQUESTS) {
            const elapsed = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - startedAt;
            console.debug(`[Arsal ERP][API] ${httpMethod} ${url} finished in ${Math.round(elapsed)}ms`);
        }
    }
}

// --------------------------------------------------------------------------
// 4. RESPONSE HELPERS
// --------------------------------------------------------------------------

/**
 * Accepts every common REST envelope and always returns a plain array.
 * Supported shapes: [...] | { data: [...] } | { items: [...] }
 *                  | { results: [...] } | { records: [...] } | { rows: [...] }
 */
function extractCollectionPayload(payload) {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    const envelopeKeys = ['data', 'items', 'results', 'records', 'rows', 'content'];
    for (let i = 0; i < envelopeKeys.length; i++) {
        const candidate = payload[envelopeKeys[i]];
        if (Array.isArray(candidate)) return candidate;
        if (candidate && Array.isArray(candidate.data)) return candidate.data; // e.g. { data: { data: [] } }
    }
    return [];
}

/**
 * Companies / departments are plain strings in this UI, but most backends
 * return objects ({ id, name }). This normalises both shapes into a string.
 */
function normalizeNamedRecord(record) {
    if (record === null || record === undefined) return '';
    if (typeof record === 'string') return record;
    if (typeof record === 'object') return String(record.name || record.title || record.company || record.department || record.label || '');
    return String(record);
}

// --------------------------------------------------------------------------
// 5. USER-FACING NOTIFICATIONS (no new DOM - reuses the existing alert box)
// --------------------------------------------------------------------------
function notifyInfo(message) {
    console.info('[Arsal ERP] ' + message);
}

/**
 * Single place where a failed request becomes a user-visible message.
 * Every write handler funnels its catch block through this function so the app
 * never crashes and never shows unsaved data.
 */
function notifyApiFailure(actionLabel, error) {
    const reason = (error && error.message) ? error.message : 'Unexpected error.';
    // The technical code (HTTP status / TIMEOUT / NETWORK_ERROR) stays in the
    // console for developers and is not shown to the user.
    console.warn(`[Arsal ERP][API] ${actionLabel} failed.`, error || '');
    alert(`${actionLabel} failed: ${reason}\n\nNo changes were saved - please try again.`);
}

// --------------------------------------------------------------------------
// 6. RECORD IDENTITY
// --------------------------------------------------------------------------

/**
 * Identity of a record for the REST layer.
 * A natural, server-owned business key ALWAYS wins over the client-side _uid
 * helper: a strict backend (e.g. a SQL table with fixed columns) will silently
 * strip an unknown _uid field on write, and any later PUT/DELETE addressed by
 * _uid would then 404. So we always prefer a key the server already knows.
 */
function getRecordKey(collectionKey, record) {
    if (typeof record === 'string') return record;
    if (!record || typeof record !== 'object') return null;
    if (collectionKey === 'users') return String(record.username);
    if (collectionKey === 'inventory') return String(record.code || record._uid || record.id || '');
    if (collectionKey === 'companies' || collectionKey === 'departments') return normalizeNamedRecord(record);
    return String(record.id || record._uid || record.email || record.name || '');
}
/**
 * Builds the URL used for single-record operations.
 * Identity is resolved from stable business keys (username, code, pass id)
 * so that list indices - which can shift - never leak into the REST layer.
 */
function recordUrl(baseEndpoint, collectionKey, record) {
    const key = getRecordKey(collectionKey, record);
    if (!key) throw new ApiError('Cannot build a request URL for a record without an identifier.', { code: 'NO_IDENTIFIER' });
    return `${baseEndpoint}/${encodeURIComponent(key)}`;
}

// --------------------------------------------------------------------------
// 7. IN-MEMORY STATE CACHE
//    These arrays are a *mirror* of the backend, never the source of truth.
//    They start EMPTY on purpose: the UI must never show sample rows that do
//    not exist in MongoDB. Demo data is seeded by the server
//    (utils/seed.js), not by the browser.
// --------------------------------------------------------------------------
let systemCompanies = [];
let systemDepartments = [];
let systemUsers = [];
let systemInventory = [];
let systemRequisitions = [];
let systemGateEntries = [];
let systemGateOutwardEntries = [];
let systemInvoices = [];
let systemCRM = [];
let systemHR = [];
// Interconnected-module caches (deep departmental integration):
let systemNotifications = [];   // cross-department alert feed (bell icon)
let systemPayrollRuns = [];     // HR payroll runs + their finance vouchers
let systemDeptLogs = [];        // Maintenance / Production operational logs

let currentUser = null;
let currentStoreCategory = 'ALL';

let isDataLoaded = false;
let dataLoadPromise = null;

// --------------------------------------------------------------------------
// 9. BOOTSTRAP + INITIAL DATA LOADING
// --------------------------------------------------------------------------

/**
 * Loads one collection from the API and normalises it for the UI.
 *
 * Returns an EMPTY list on failure. It never substitutes sample data: a missing
 * route or an unreachable server must surface as an error, never as rows the
 * user would then transact against believing they are real.
 *
 * @param {string} endpoint
 * @param {Function} [normalizer] Optional per-record mapper.
 */
async function fetchCollection(endpoint, normalizer) {
    try {
        const payload = await apiCall(endpoint, 'GET');
        const records = extractCollectionPayload(payload).slice(); // copy, not reference
        return typeof normalizer === 'function' ? records.map(normalizer) : records;

    } catch (error) {
        console.error(`[Arsal ERP][API] Failed to load ${endpoint}:`, error.message, error.code ? `(${error.code})` : '');
        return [];
    }
}

/**
 * Fetches EVERY collection the dashboard needs and hydrates the in-memory cache.
 * Safe to call repeatedly (the "Sync & Refresh" button).
 *
 * All ten collections are requested in parallel; Promise.allSettled means one
 * failing endpoint cannot stop the others from loading.
 */
async function loadAllResources() {
    notifyInfo('Loading data from the ERP server...');

    const results = await Promise.allSettled([
        fetchCollection(API_ENDPOINTS.companies, normalizeNamedRecord),
        fetchCollection(API_ENDPOINTS.departments, normalizeNamedRecord),
        fetchCollection(API_ENDPOINTS.users, function (user) {
            // Defensive: make sure `rights` is always an array for the renderer.
            if (user && !Array.isArray(user.rights)) user.rights = user.rights ? [user.rights] : [];
            return user;
        }),
        fetchCollection(API_ENDPOINTS.inventory, function (item) {
            // `code` is the natural REST identifier for a stock item (see
            // getRecordKey) - no synthetic id is needed. Coerce the numeric
            // fields so a JSON backend returning "40" behaves like the UI.
            if (item) {
                item.qty = Number(item.qty) || 0;
                item.minQty = Number(item.minQty) || 0;
                item.price = Number(item.price) || 0;
            }
            return item;
        }),
        fetchCollection(API_ENDPOINTS.requisitions),
        fetchCollection(API_ENDPOINTS.gateEntries),
        fetchCollection(API_ENDPOINTS.gateOutward),
        fetchCollection(API_ENDPOINTS.invoices),
        fetchCollection(API_ENDPOINTS.crm, function (lead) {
            if (lead) lead.value = Number(lead.value) || 0;
            return lead;
        }),
        fetchCollection(API_ENDPOINTS.hr),
        // Interconnected department caches.
        fetchCollection(API_ENDPOINTS.notifications),
        fetchCollection(API_ENDPOINTS.payrollList),
        fetchCollection(API_ENDPOINTS.deptLogs)
    ]);

    const value = function (index) {
        const outcome = results[index];
        return outcome.status === 'fulfilled' ? outcome.value : [];
    };
    const failed = results.filter(function (outcome) { return outcome.status === 'rejected'; });

    // Commit to the cache only once every request has settled.
    systemCompanies = value(0);
    systemDepartments = value(1);
    systemUsers = value(2);
    systemInventory = value(3);
    systemRequisitions = value(4);
    systemGateEntries = value(5);
    systemGateOutwardEntries = value(6);
    systemInvoices = value(7);
    systemCRM = value(8);
    systemHR = value(9);
    systemNotifications = value(10);
    systemPayrollRuns = value(11);
    systemDeptLogs = value(12);

    isDataLoaded = true;
    if (failed.length) {
        console.warn(`[Arsal ERP][API] ${failed.length} collection(s) could not be loaded.`, failed);
    }
    return { failed: failed.length };
}

/** De-duplicates concurrent bootstrap/sync calls. */
async function ensureDataLoaded() {
    if (isDataLoaded) return;
    if (!dataLoadPromise) {
        dataLoadPromise = loadAllResources().finally(function () { dataLoadPromise = null; });
    }
    return dataLoadPromise;
}

/**
 * Application entry point.
 *
 * checkSession() owns the whole startup sequence: it validates the stored token
 * first, and only an authenticated caller triggers the bulk data load (see
 * ensureDataLoaded inside it). Loading data here instead would fire ten
 * authenticated GETs before login and get ten 401s back on every cold visit.
 */
async function bootstrapApplication() {
    await checkSession();
}

window.onload = async function () {
    await bootstrapApplication();
};

/** Shows the login screen and makes sure no stale session survives. */
function showLoginScreen() {
    sessionStorage.removeItem('arsal_logged_user');
    clearApiToken();
    currentUser = null;

    let loginModal = document.getElementById('loginModal');
    let mainApp = document.getElementById('mainApp');
    if (loginModal) loginModal.style.display = 'flex';
    if (mainApp) mainApp.style.display = 'none';
}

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
async function checkSession() {
    const token = getApiToken();
    let savedUser = null;

    try {
        savedUser = JSON.parse(sessionStorage.getItem('arsal_logged_user'));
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
    sessionStorage.setItem('arsal_logged_user', JSON.stringify(currentUser));

    try {
        await ensureDataLoaded();
    } catch (error) {
        console.error('[Arsal ERP] Could not load data for the restored session.', error);
    }

    launchDashboard();

    console.info(`[Arsal ERP][AUTH] Session restored for "${currentUser.username}".`);
}

// --------------------------------------------------------------------------
// 10. EXECUTION-LEVEL RBAC GUARDS
// --------------------------------------------------------------------------
// applyPermissionsUI() only HIDES elements (display:none). That is a usability
// feature, not a security control - anyone can re-enable a hidden node from
// DevTools, or call a global function straight from the console.
//
// Every state-changing function therefore starts with one of the guards below.
// They return false BEFORE any payload is built and BEFORE any apiCall() runs,
// so an unauthorised user can never trigger a database write from the UI.
//
// !! IMPORTANT !!
// This is defence-in-depth on the CLIENT only. A determined attacker can still
// replay the HTTP request with curl or from the console. The SAME checks (plus
// company/tenant scoping) MUST be enforced again on the server. Treat these
// guards as UX protection, never as the authorisation boundary itself.

/**
 * Gate for SUPERADMIN-only operations (companies, departments, user accounts).
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
function requireSuperAdmin(actionLabel) {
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
 * @param {string} actionLabel   Operation name used in the console audit log.
 * @param {string} [alertMessage] Optional override for the user-facing alert.
 * @returns {boolean} true = allowed to continue, false = blocked.
 */
function requireStoreAdmin(actionLabel, alertMessage) {
    let isStoreAdmin = !!currentUser && (
        currentUser.role === 'SUPERADMIN' ||
        (currentUser.rights && currentUser.rights.includes('inventory'))
    );

    if (!isStoreAdmin) {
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
function requireGateAccess(actionLabel) {
    let hasGateAccess = !!currentUser && (
        currentUser.role === 'SUPERADMIN' ||
        (currentUser.rights && currentUser.rights.includes('gate'))
    );

    if (!hasGateAccess) {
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
function requireLoggedIn(actionLabel) {
    if (!currentUser) {
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - no authenticated session.`);
        alert('SECURITY ALERT: You must be logged in to perform this action.');
        return false;
    }
    return true;
}

/**
 * Login - credentials are verified by the BACKEND, never in the browser.
 *
 * POST /api/v1/auth/login { username, password }
 *   -> 200 { token, expiresIn, user: { id, username, company, dept, role, rights } }
 *
 * The plaintext comparison that used to live here is gone: the browser now only
 * ever holds a signed JWT, and role/rights for the RBAC guards come from the
 * server's copy of the user, never from anything the client can type.
 */
async function handleLogin(e) {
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
        // fetching data before authenticating would 401 on all ten endpoints and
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
        sessionStorage.setItem('arsal_logged_user', JSON.stringify(currentUser));

        // Never keep the password in the DOM once we are authenticated.
        passwordInput.value = '';

        // Now that we hold a token, pull the real data. isDataLoaded is reset
        // so an earlier (unauthenticated) attempt can never be reused.
        isDataLoaded = false;
        try {
            await ensureDataLoaded();
        } catch (loadError) {
            // A data problem must not prevent the user from signing in.
            console.error('[Arsal ERP] Data could not be loaded after sign-in.', loadError);
        }

        if (loginErrorEl) loginErrorEl.style.display = 'none';
        document.getElementById('loginModal').style.display = 'none';
        launchDashboard();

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

/**
 * Logout. Drops the cached profile AND the JWT, then reloads so that no
 * rendered view can keep showing data fetched under the old session.
 *
 * The token is stateless: the server does not need to be told. It simply stops
 * being sent, and it expires on its own (JWT_EXPIRES_IN).
 */
function handleLogout() {
    sessionStorage.removeItem('arsal_logged_user');
    clearApiToken();
    currentUser = null;
    stopNotificationPolling();
    isDataLoaded = false;      // force a clean re-fetch on the next page load
    location.reload();
}

/**
 * "Sync & Refresh" button - re-fetches every collection from the backend and
 * re-renders the UI. This is now a true server round-trip, not a local re-read.
 */
async function handleDataSync() {
    // Force a fresh pull from the server on the next load.
    isDataLoaded = false;

    try {
        await loadAllResources();
        renderAllData();
        alert("Data synchronized successfully!");
    } catch (error) {
        console.error('[Arsal ERP] Data sync failed.', error);
        notifyApiFailure('Data synchronization', error);
    }
}

function launchDashboard() {
    // The login overlay is visible by default in the markup, so every entry
    // point into the app must hide it - not just handleLogin(). Without this a
    // restored session shows the dashboard *behind* the login box.
    let loginModal = document.getElementById('loginModal');
    if (loginModal) loginModal.style.display = 'none';

    document.getElementById('mainApp').style.display = 'flex';
    document.getElementById('displayUser').innerText = currentUser.username;
    document.getElementById('displayRole').innerText = currentUser.role + (currentUser.dept ? ` (${currentUser.dept})` : '');

    setupTenantHeader();
    applyPermissionsUI();
    renderAllData();
    switchTab('launcher');
    startNotificationPolling();
}

// Cross-department alert feed - part of the RBAC dashboard, so every signed-in
// user polls their own scope (right / dept fan-out is applied SERVER-side, the
// bell only ever renders what apiCall returned under the user's token).
let notificationPollHandle = null;

function startNotificationPolling() {
    if (notificationPollHandle) clearInterval(notificationPollHandle);
    notificationPollHandle = setInterval(refreshNotifications, 30000);
}

function stopNotificationPolling() {
    if (notificationPollHandle) clearInterval(notificationPollHandle);
    notificationPollHandle = null;
}

/**
 * Quiet background refresh of the notification feed. Called every 30 s and
 * after every interconnected action (stock acceptance, issuance, close-won,
 * payroll) so an alert never lags a state change.
 */
async function refreshNotifications() {
    if (!currentUser) return;
    try {
        const payload = await apiCall(API_ENDPOINTS.notifications, 'GET');
        systemNotifications = extractCollectionPayload(payload);
        renderNotifications();
    } catch (error) {
        // A failed poll must never disrupt the user's current work.
        console.warn('[Arsal ERP][API] Notification poll failed:', error.message);
    }
}

function setupTenantHeader() {
    let tenantArea = document.getElementById('tenantArea');
    if (currentUser.role === 'SUPERADMIN') {
        let selectHTML = `<label><i class="fa-solid fa-building"></i> Company: </label><select id="activeTenantSelect">`;
        systemCompanies.forEach(comp => { selectHTML += `<option value="${comp}">${comp}</option>`; });
        selectHTML += `</select>`;
        tenantArea.innerHTML = selectHTML;
    } else {
        tenantArea.innerHTML = `<span class="tenant-badge"><i class="fa-solid fa-building"></i> Company: ${currentUser.company} | Dept: ${currentUser.dept || 'General'}</span>`;
    }
}

function applyPermissionsUI() {
    let isStoreAdmin = currentUser.role === 'SUPERADMIN' || (currentUser.rights && currentUser.rights.includes('inventory'));

    document.getElementById('navInventory').style.display = 'flex';
    document.getElementById('cardInventory').style.display = 'block';

    document.querySelectorAll('.admin-store-only').forEach(el => {
        el.style.display = isStoreAdmin ? '' : 'none';
    });

    if (currentUser.role === 'SUPERADMIN') {
        document.getElementById('navSuperAdmin').style.display = 'flex';
        document.getElementById('cardSuperAdmin').style.display = 'block';
        document.querySelectorAll('.dept-item').forEach(el => el.style.display = 'flex');
        document.querySelectorAll('.dept-card').forEach(el => el.style.display = 'block');
    } else {
        document.getElementById('navSuperAdmin').style.display = 'none';
        document.getElementById('cardSuperAdmin').style.display = 'none';

        document.querySelectorAll('.dept-item').forEach(el => {
            let dept = el.getAttribute('data-dept');
            if (dept !== 'inventory') {
                el.style.display = (currentUser.rights && currentUser.rights.includes(dept)) ? 'flex' : 'none';
            }
        });

        document.querySelectorAll('.dept-card').forEach(el => {
            let dept = el.getAttribute('data-dept');
            if (dept !== 'inventory') {
                el.style.display = (currentUser.rights && currentUser.rights.includes(dept)) ? 'block' : 'none';
            }
        });
    }

    renderDynamicSidebar();
}

function renderDynamicSidebar() {
    let container = document.getElementById('dynamicSidebarDepts');
    if (!container) return;
    container.innerHTML = '';

    if (currentUser.role === 'SUPERADMIN') {
        systemDepartments.forEach(d => {
            container.innerHTML += `<a href="#" class="nav-item" onclick="switchTab('inventory')"><i class="fa-solid fa-sitemap"></i> <span>${d} Dept</span></a>`;
        });
    } else if (currentUser.dept) {
        container.innerHTML = `<a href="#" class="nav-item active" onclick="switchTab('inventory')"><i class="fa-solid fa-sitemap"></i> <span>${currentUser.dept} Dept</span></a>`;
    }
}

/**
 * Navigation guard. The Super Admin panel is hidden via CSS for normal users,
 * but the view can still be activated by calling switchTab('superadmin')
 * directly from the console - so the route itself is checked here.
 */
function switchTab(tabName) {
    if (tabName === 'superadmin' && (!currentUser || currentUser.role !== 'SUPERADMIN')) {
        const role = currentUser ? currentUser.role : 'anonymous';
        console.warn(`[Arsal ERP][SECURITY] BLOCKED navigation to "superadmin" - requires SUPERADMIN (current role: ${role}).`);
        alert('SECURITY ALERT: Unauthorized Access! Only Super Admins can perform this action.');
        return;
    }

    document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));

    const tabMap = {
        'launcher': ['viewLauncher', 'navLauncher'],
        'superadmin': ['viewSuperAdmin', 'navSuperAdmin'],
        'gate': ['viewGate', 'navGate'],
        'inventory': ['viewInventory', 'navInventory'],
        'reports': ['viewReports', 'navReports'],
        'accounts': ['viewAccounts', 'navAccounts'],
        'crm': ['viewCRM', 'navCRM'],
        'hr': ['viewHR', 'navHR']
    };

    if (tabMap[tabName]) {
        document.getElementById(tabMap[tabName][0]).classList.add('active');
        let navEl = document.getElementById(tabMap[tabName][1]);
        if(navEl) navEl.classList.add('active');
    }

    if (tabName === 'inventory') {
        renderStoreSummary();
    }
    if (tabName === 'reports') {
        // Re-open on the page the user was last looking at, not page 1.
        renderDepartmentReports(reportCurrentPage || 1);
    }
}

function renderAllData() {
    renderCompanies();
    renderDepartments();
    renderUsers();
    renderInventory();
    renderGateEntries();
    renderOutwardEntries();
    renderRequisitions();
    renderDepartmentReports();
    renderAccounts();
    renderCRM();
    renderHR();
    renderStoreSummary();
    // Interconnected-module views.
    renderNotifications();
    renderPayroll();
    renderDeptLogs();
}

// STORE SUMMARY - the figures are aggregated by MongoDB ($group/$facet), so the
// browser no longer downloads every stock row just to count them.
let storeSummaryRequestId = 0;

async function renderStoreSummary() {
    let summaryContainer = document.getElementById('storeSummaryStats');
    if (!summaryContainer) return;

    // Guards against a slow response overwriting a newer one.
    const requestId = ++storeSummaryRequestId;

    try {
        const response = await apiCall(API_ENDPOINTS.storeSummary, 'GET');
        if (requestId !== storeSummaryRequestId) return;   // a newer render won

        const s = (response && response.data) || {};
        const totalItemsCount = Number(s.totalItems) || 0;
        const totalStockUnits = Number(s.totalUnits) || 0;
        const lowStockCount = Number(s.lowStock) || 0;

        // Pending requisitions are a small, already-loaded collection.
        const pendingReqCount = systemRequisitions.filter(r => r.status === 'Pending Store Issuance').length;

        summaryContainer.innerHTML = `
            <div style="background: #fff; padding: 12px; border-radius: 8px; border: 1px solid #d1fae5;">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Total Unique Items</span>
                <h2 style="color: #047857; margin-top: 5px;">${totalItemsCount}</h2>
            </div>
            <div style="background: #fff; padding: 12px; border-radius: 8px; border: 1px solid #d1fae5;">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Total Stock Units</span>
                <h2 style="color: #047857; margin-top: 5px;">${totalStockUnits}</h2>
            </div>
            <div style="background: #fff; padding: 12px; border-radius: 8px; border: 1px solid #fed7aa;">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Low Stock Alerts</span>
                <h2 style="color: #c2410c; margin-top: 5px;">${lowStockCount}</h2>
            </div>
            <div style="background: #fff; padding: 12px; border-radius: 8px; border: 1px solid #bae6fd;">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Pending Requisitions</span>
                <h2 style="color: #0369a1; margin-top: 5px;">${pendingReqCount}</h2>
            </div>
        `;
    } catch (error) {
        if (requestId !== storeSummaryRequestId) return;
        console.error('[Arsal ERP] Store summary could not be loaded:', error);
        summaryContainer.innerHTML = `
            <div style="background: #fff; padding: 12px; border-radius: 8px; border: 1px solid #fecaca; grid-column: 1 / -1;">
                <span style="font-size: 12px; color: #b91c1c; font-weight: 600;">
                    Store summary unavailable - the analytics service could not be reached.
                </span>
            </div>
        `;
    }
}

// SUPER ADMIN ACTIONS

/** POST /api/v1/companies - the company is only added to the UI after the server confirms it. */
async function addCompany(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Adding a company')) return;

    let compName = document.getElementById('newCompanyName').value.trim();
    if (!compName || systemCompanies.includes(compName)) return;

    try {
        const created = await apiCall(API_ENDPOINTS.companies, 'POST', { name: compName });
        // Prefer the server record (it may carry a generated id), fall back to the submitted name.
        systemCompanies.push(normalizeNamedRecord(created) || compName);

        document.getElementById('newCompanyName').value = '';
        setupTenantHeader();
        renderCompanies();
    } catch (error) {
        notifyApiFailure(`Adding company "${compName}"`, error);
    }
}

/** POST /api/v1/departments */
async function addDepartment(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Adding a department')) return;

    let deptName = document.getElementById('newDeptName').value.trim();
    if (!deptName || systemDepartments.includes(deptName)) return;

    try {
        const created = await apiCall(API_ENDPOINTS.departments, 'POST', { name: deptName });
        systemDepartments.push(normalizeNamedRecord(created) || deptName);

        document.getElementById('newDeptName').value = '';
        renderDepartments();
        renderDynamicSidebar();
    } catch (error) {
        notifyApiFailure(`Adding department "${deptName}"`, error);
    }
}

function renderCompanies() {
    let compList = document.getElementById('companyList');
    let compSelect = document.getElementById('newUserCompany');
    if(!compList) return;
    compList.innerHTML = '';
    compSelect.innerHTML = '';

    systemCompanies.forEach(c => {
        compList.innerHTML += `<li><i class="fa-solid fa-building"></i> ${c}</li>`;
        compSelect.innerHTML += `<option value="${c}">${c}</option>`;
    });
}

function renderDepartments() {
    let deptList = document.getElementById('deptList');
    let deptSelect = document.getElementById('newUserDept');
    let reqDeptSelect = document.getElementById('reqDept');
    
    if(!deptList) return;
    deptList.innerHTML = '';
    deptSelect.innerHTML = '';
    if(reqDeptSelect) reqDeptSelect.innerHTML = '';

    systemDepartments.forEach(d => {
        deptList.innerHTML += `<li><i class="fa-solid fa-sitemap"></i> ${d}</li>`;
        deptSelect.innerHTML += `<option value="${d}">${d}</option>`;
        if(reqDeptSelect) reqDeptSelect.innerHTML += `<option value="${d}">${d}</option>`;
    });

    renderRightsCheckboxes();
}

function renderRightsCheckboxes() {
    let container = document.getElementById('rightsCheckboxGroup');
    if(!container) return;

    container.innerHTML = `
        <label class="checkbox-item"><input type="checkbox" id="rightGate" value="gate"> Gatekeeper Access</label>
        <label class="checkbox-item"><input type="checkbox" id="rightInventory" value="inventory"> Store Management Access</label>
        <label class="checkbox-item"><input type="checkbox" id="rightAccounts" value="accounts"> Finance Access</label>
        <label class="checkbox-item"><input type="checkbox" id="rightCRM" value="crm"> CRM Access</label>
        <label class="checkbox-item"><input type="checkbox" id="rightHR" value="hr"> HR Access</label>
    `;
}

/**
 * POST /api/v1/users
 * The password is transmitted over the request body only; it is never written
 * to localStorage any more. The backend must store a hash, not the raw value.
 */
async function createUser(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Creating a user account')) return;

    let username = document.getElementById('newUsername').value.trim();
    let pass = document.getElementById('newUserPass').value.trim();
    let company = document.getElementById('newUserCompany').value;
    let dept = document.getElementById('newUserDept').value;

    let rights = [];
    if(document.getElementById('rightGate') && document.getElementById('rightGate').checked) rights.push('gate');
    if(document.getElementById('rightInventory') && document.getElementById('rightInventory').checked) rights.push('inventory');
    if(document.getElementById('rightAccounts') && document.getElementById('rightAccounts').checked) rights.push('accounts');
    if(document.getElementById('rightCRM') && document.getElementById('rightCRM').checked) rights.push('crm');
    if(document.getElementById('rightHR') && document.getElementById('rightHR').checked) rights.push('hr');

    if (!username || !pass) return;

    try {
        const payload = { username, pass, company, dept, role: "USER", rights };
        const created = await apiCall(API_ENDPOINTS.users, 'POST', payload);

        // Trust the server's representation of the new user when it sends one.
        systemUsers.push(created && typeof created === 'object' ? created : payload);

        document.getElementById('newUsername').value = '';
        document.getElementById('newUserPass').value = '';

        renderUsers();
        alert(`User "${username}" created successfully!`);
    } catch (error) {
        notifyApiFailure(`Creating user "${username}"`, error);
    }
}

function renderUsers() {
    let tbody = document.getElementById('userTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';

    systemUsers.forEach((u, idx) => {
        let rightsText = Array.isArray(u.rights) ? u.rights.join(', ') : (u.rights || 'None');
        tbody.innerHTML += `
            <tr>
                <td><strong>${u.username}</strong></td>
                <td>${u.company}</td>
                <td><span class="badge-tag badge-purple">${u.dept || 'N/A'}</span></td>
                <td>${rightsText}</td>
                <td>${u.username !== 'arsal126' ? `<button onclick="deleteUser(${idx})" class="badge-tag badge-red" style="cursor:pointer; border:none;">Delete</button>` : '<span class="badge-tag badge-blue">Owner</span>'}</td>
            </tr>
        `;
    });
}

/** DELETE /api/v1/users/:username - the list row is removed only after the server confirms. */
async function deleteUser(idx) {
    if (!requireSuperAdmin('Deleting a user')) return;

    let user = systemUsers[idx];
    if (!user) return;
    if (!confirm(`Are you sure you want to delete user "${user.username}"?`)) return;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.users, 'users', user), 'DELETE');
        systemUsers.splice(systemUsers.indexOf(user), 1);
        renderUsers();
    } catch (error) {
        notifyApiFailure(`Deleting user "${user.username}"`, error);
    }
}

// GATEKEEPER LOGISTICS ENGINE (INWARD & OUTWARD)
function switchGateTab(tabName) {
    let inwardContainer = document.getElementById('gateInwardContainer');
    let outwardContainer = document.getElementById('gateOutwardContainer');
    let btnInward = document.getElementById('btnGateTabInward');
    let btnOutward = document.getElementById('btnGateTabOutward');

    if (tabName === 'inward') {
        if (inwardContainer) inwardContainer.style.display = 'block';
        if (outwardContainer) outwardContainer.style.display = 'none';
        if (btnInward) btnInward.classList.add('active');
        if (btnOutward) btnOutward.classList.remove('active');
    } else {
        if (inwardContainer) inwardContainer.style.display = 'none';
        if (outwardContainer) outwardContainer.style.display = 'block';
        if (btnInward) btnInward.classList.remove('active');
        if (btnOutward) btnOutward.classList.add('active');
        renderOutwardEntries();
    }
}

function checkGateItemExists(val) {
    let query = val.trim().toLowerCase();
    let matchMsg = document.getElementById('gateItemMatchMsg');
    let codeInput = document.getElementById('gateItemCode');
    if (!matchMsg || !codeInput) return;

    if (query === "") {
        matchMsg.innerText = "";
        return;
    }

    let found = systemInventory.find(i => i.sku.toLowerCase().includes(query) || i.code.toLowerCase() === query);
    if (found) {
        codeInput.value = found.code;
        matchMsg.innerHTML = `<i class="fa-solid fa-circle-check"></i> Exists in Store! (Code: ${found.code})`;
    } else {
        matchMsg.innerHTML = `<i class="fa-solid fa-circle-plus"></i> New Item - Assign Code`;
    }
}

/**
 * POST /api/v1/gate-entries
 * The pass is generated on the server when possible; the legacy client-side
 * pass id is kept as a fallback so the printed slips keep working.
 */
async function handleGateEntrySubmit(e) {
    e.preventDefault();
    if (!requireGateAccess('Creating a gate inward pass')) return;

    let supplier = document.getElementById('gateSupplier').value.trim();
    let driverName = document.getElementById('gateDriverName').value.trim();
    let driverPhone = document.getElementById('gateDriverPhone').value.trim();
    let vehicleNo = document.getElementById('gateVehicleNo').value.trim();
    let requestedBy = document.getElementById('gateRequestedBy').value.trim();
    let purpose = document.getElementById('gatePurpose').value;
    let destination = document.getElementById('gateDestination').value;
    let itemName = document.getElementById('gateItemName').value.trim();
    let itemCode = document.getElementById('gateItemCode').value.trim();
    let qty = parseInt(document.getElementById('gateQty').value) || 0;
    let price = parseFloat(document.getElementById('gatePrice').value) || 0;
    let timestamp = new Date().toLocaleString();

    let passId = 'GIN-' + Math.floor(1000 + Math.random() * 9000);

    let status = (destination === 'Main Store' || destination === 'Raw Warehouse') 
        ? 'Pending Store Acceptance' 
        : `Pending Dept Ack (${destination})`;

    let gateObj = {
        id: passId,
        timestamp,
        supplier,
        driverName,
        driverPhone,
        vehicleNo,
        requestedBy,
        purpose,
        destination,
        itemName,
        assignedCode: itemCode,
        qty,
        price,
        status
    };

    try {
        // Persist first...
        const created = await apiCall(API_ENDPOINTS.gateEntries, 'POST', gateObj);
        // ...then commit to the in-memory cache and refresh the views.
        systemGateEntries.push(created && typeof created === 'object' ? created : gateObj);

        e.target.reset();
        let matchMsg = document.getElementById('gateItemMatchMsg');
        if (matchMsg) matchMsg.innerText = "";
        
        renderGateEntries();
        renderInventory();
        renderDepartmentReports();
        alert(`Gate Inward Pass [${passId}] Generated Successfully!`);
    } catch (error) {
        notifyApiFailure('Saving the gate inward pass', error);
    }
}

function renderGateEntries() {
    let tbody = document.getElementById('gateTableBody');
    let pendingTbody = document.getElementById('gatePendingTableBody');
    let deptPendingTbody = document.getElementById('deptPendingTableBody');

    if (tbody) tbody.innerHTML = '';
    if (pendingTbody) pendingTbody.innerHTML = '';
    if (deptPendingTbody) deptPendingTbody.innerHTML = '';

    systemGateEntries.forEach((g, idx) => {
        // Render Inward Log Sheet
        if (tbody) {
            let statusBadge = 'badge-red';
            if (g.status === 'Accepted' || (g.status && g.status.startsWith('Accepted by'))) {
                statusBadge = 'badge-green';
            } else if (g.status && g.status.includes('Pending Store')) {
                statusBadge = 'badge-amber';
            } else if (g.status && g.status.includes('Pending Dept')) {
                statusBadge = 'badge-sky';
            }

            tbody.innerHTML += `
                <tr>
                    <td><strong>${g.id}</strong></td>
                    <td><small style="color:#64748b;">${g.timestamp || 'N/A'}</small></td>
                    <td><strong>${g.supplier}</strong></td>
                    <td>${g.driverName || 'N/A'}<br><small style="color:#64748b;">${g.driverPhone || ''} | ${g.vehicleNo || ''}</small></td>
                    <td><span class="badge-tag badge-purple">${g.purpose || 'Direct Purchase'}</span></td>
                    <td><strong>[${g.assignedCode}]</strong> ${g.itemName}</td>
                    <td><strong>${g.qty}</strong></td>
                    <td><span class="badge-tag badge-blue">${g.destination}</span></td>
                    <td><span class="badge-tag ${statusBadge}">${g.status}</span></td>
                    <td style="text-align:center;">
                        <button onclick="printInwardSlip('${g.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#0284c7;">
                            <i class="fa-solid fa-print"></i> Print Slip
                        </button>
                    </td>
                </tr>
            `;
        }

        // Render Store Acceptance Queue (for Main Store / Raw Warehouse)
        if (pendingTbody && (g.destination === 'Main Store' || g.destination === 'Raw Warehouse') && g.status === 'Pending Store Acceptance') {
            let matchStoreItem = systemInventory.find(i => i.code.toLowerCase().trim() === g.assignedCode.toLowerCase().trim() || i.sku.toLowerCase().trim() === g.itemName.toLowerCase().trim());
            let matchInfoHtml = matchStoreItem 
                ? `<br><small style="color:#16a34a; font-weight:bold;"><i class="fa-solid fa-circle-check"></i> Exists: [${matchStoreItem.code}]</small>` 
                : `<br><small style="color:#d97706;"><i class="fa-solid fa-circle-plus"></i> New Item</small>`;

            pendingTbody.innerHTML += `
                <tr>
                    <td><strong>${g.id}</strong></td>
                    <td>${g.supplier}</td>
                    <td><strong>${g.itemName}</strong> ${matchInfoHtml}</td>
                    <td><strong>${g.qty}</strong></td>
                    <td><input type="text" id="code_${idx}" value="${g.assignedCode}" style="width:90px; padding:3px; font-weight:bold;"></td>
                    <td><input type="text" id="rack_${idx}" value="${matchStoreItem ? matchStoreItem.rack : 'Rack A-1'}" style="width:90px; padding:3px;"></td>
                    <td>
                        <select id="cat_${idx}" style="padding:3px;">
                            <option value="General Store" ${matchStoreItem && matchStoreItem.category==='General Store'?'selected':''}>General Store</option>
                            <option value="Raw Material" ${matchStoreItem && matchStoreItem.category==='Raw Material'?'selected':''}>Raw Material</option>
                            <option value="Spare Parts" ${matchStoreItem && matchStoreItem.category==='Spare Parts'?'selected':''}>Spare Parts</option>
                            <option value="Finished Goods" ${matchStoreItem && matchStoreItem.category==='Finished Goods'?'selected':''}>Finished Goods</option>
                            <option value="Packaging Material" ${matchStoreItem && matchStoreItem.category==='Packaging Material'?'selected':''}>Packaging Material</option>
                        </select>
                    </td>
                    <td style="text-align:center;">
                        <button onclick="acceptGateInward(${idx})" class="btn-success" style="padding:4px 8px; font-size:11px;"><i class="fa-solid fa-circle-check"></i> Accept & Merge</button>
                    </td>
                </tr>
            `;
        }

        // Render Cross-Department Pending Receipts (for Lab, Construction, IT, Maintenance, Office)
        if (deptPendingTbody && g.destination !== 'Main Store' && g.destination !== 'Raw Warehouse' && (!g.status || !g.status.startsWith('Accepted'))) {
            deptPendingTbody.innerHTML += `
                <tr>
                    <td><strong>${g.id}</strong></td>
                    <td><small style="color:#64748b;">${g.timestamp || 'N/A'}</small></td>
                    <td><strong>${g.supplier}</strong><br><small style="color:#64748b;">Driver: ${g.driverName || 'N/A'} (${g.vehicleNo || 'N/A'})</small></td>
                    <td><strong>[${g.assignedCode}]</strong> ${g.itemName}</td>
                    <td><strong>${g.qty}</strong></td>
                    <td><span class="badge-tag badge-purple">${g.destination}</span></td>
                    <td><span class="badge-tag badge-teal">${g.purpose || 'General Entry'}</span></td>
                    <td style="text-align:center;">
                        <button onclick="acceptDepartmentInward(${idx})" class="btn-success" style="padding:4px 10px; font-size:11px;">
                            <i class="fa-solid fa-circle-check"></i> Accept Material
                        </button>
                    </td>
                </tr>
            `;
        }
    });

    if (pendingTbody && pendingTbody.innerHTML === '') {
        pendingTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#64748b; padding:10px;">No pending store arrivals awaiting receiving.</td></tr>`;
    }

    if (deptPendingTbody && deptPendingTbody.innerHTML === '') {
        deptPendingTbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#64748b; padding:10px;">No pending department inward items awaiting acknowledgment.</td></tr>`;
    }
}

/**
 * Accepting a gate inward pass touches TWO resources:
 *   - PUT /api/v1/gate-entries/:id/accept
 *
 * ATOMIC BY DESIGN: the server updates the pass status AND merges the received
 * goods into inventory inside a single MongoDB transaction, so stock and pass
 * status can never disagree. The previous version fired two independent
 * requests; if the first succeeded and the second failed the store ended up
 * with merged stock and a pass still marked "Pending Store Acceptance".
 *
 * SEPARATION OF DUTIES: the client requires the 'inventory' right (Store Admin)
 * and the server additionally requires the 'gate' right, because accepting a
 * pass is a gate operation that changes warehouse stock.
 */
async function acceptGateInward(idx) {
    if (!requireStoreAdmin('Accepting a gate inward pass')) return;

    let gateItem = systemGateEntries[idx];
    if (!gateItem) return;

    // Disable the row's button for the duration so a double click cannot submit twice.
    const acceptBtn = document.querySelector(`button[onclick*="acceptGateInward(${idx})"]`);
    if (acceptBtn) acceptBtn.disabled = true;

    try {
        let customCodeEl = document.getElementById(`code_${idx}`);
        let rackEl = document.getElementById(`rack_${idx}`);
        let catEl = document.getElementById(`cat_${idx}`);

        let customCode = customCodeEl ? customCodeEl.value.trim() : gateItem.assignedCode;
        let selectedRack = rackEl ? rackEl.value.trim() : 'Rack A-1';
        let selectedCat = catEl ? catEl.value : 'General Store';

        // ONE request. The server does the matching, the merge and the status
        // change atomically and returns both resulting records.
        const response = await apiCall(
            `${API_ENDPOINTS.gateEntries}/${encodeURIComponent(gateItem.id)}/accept`,
            'PUT',
            {
                assignedCode: customCode,
                targetRack: selectedRack,
                targetCategory: selectedCat
            }
        );

        if (!response || !response.pass || !response.item) {
            throw new ApiError('The server returned an unexpected accept response.', {
                code: 'ACCEPT_MALFORMED', endpoint: API_ENDPOINTS.gateEntries, method: 'PUT'
            });
        }

        // --- Commit the server's authoritative result to the cache ---
        const passIdx = systemGateEntries.indexOf(gateItem);
        if (passIdx !== -1) systemGateEntries[passIdx] = response.pass;

        const serverItem = response.item;
        const existingIdx = systemInventory.findIndex(i =>
            (serverItem.code && i.code === serverItem.code) ||
            (serverItem.sku && i.sku && i.sku.toLowerCase() === serverItem.sku.toLowerCase())
        );
        if (existingIdx !== -1) systemInventory[existingIdx] = serverItem;
        else systemInventory.push(serverItem);

        // The accept transaction auto-books the vendor invoice and alerts
        // Finance - reflect that in the accounts view and the bell immediately.
        if (response.invoice && !systemInvoices.some(i => i.id === response.invoice.id)) {
            systemInvoices.push(response.invoice);
        }

        renderGateEntries();
        renderInventory();
        renderStoreSummary();
        renderDepartmentReports();
        renderAccounts();
        refreshNotifications();
        alert(`Gate entry accepted and stock updated successfully!${response.invoice ? `\n\nAuto invoice ${response.invoice.id} (PKR ${response.invoice.amount}) sent to Finance & Accounts for payment.` : ''}`);

    } catch (error) {
        // The server rolled the transaction back, so nothing changed. The cache
        // was never touched and the views stay exactly as they were.
        notifyApiFailure(`Accepting gate pass [${gateItem.id}]`, error);
        renderGateEntries();
    } finally {
        if (acceptBtn) acceptBtn.disabled = false;
    }
}

/** PUT /api/v1/gate-entries/:id - cross department acknowledgement. */
async function acceptDepartmentInward(idx) {
    if (!requireLoggedIn('Acknowledging a department inward pass')) return;

    let item = systemGateEntries[idx];
    if (!item) return;

    let newStatus = `Accepted by ${item.destination}`;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.gateEntries, 'gateEntries', item), 'PUT', Object.assign({}, item, { status: newStatus }));

        item.status = newStatus;
        renderGateEntries();
        renderDepartmentReports();
        alert(`Material pass [${item.id}] successfully accepted & acknowledged by ${item.destination}!`);
    } catch (error) {
        notifyApiFailure(`Accepting material pass [${item.id}]`, error);
    }
}

// OUTWARD LOGISTICS & RETURNABLE/NON-RETURNABLE ENGINE
function toggleOutwardReturnDate(passType) {
    let returnGroup = document.getElementById('outwardReturnDateGroup');
    let returnInput = document.getElementById('outwardReturnDate');
    if (!returnGroup || !returnInput) return;

    if (passType.startsWith('Returnable')) {
        returnGroup.style.display = 'block';
        returnInput.required = true;
    } else {
        returnGroup.style.display = 'none';
        returnInput.required = false;
        returnInput.value = '';
    }
}

/** POST /api/v1/gate-outward */
async function handleOutwardSubmit(e) {
    e.preventDefault();
    if (!requireGateAccess('Issuing an outward gate pass')) return;

    let dispatchDept = document.getElementById('outwardDispatchDept').value;
    let passType = document.getElementById('outwardPassType').value;
    let receiverName = document.getElementById('outwardReceiverName').value.trim();
    let receiverAddress = document.getElementById('outwardReceiverAddress').value.trim();
    let carrierName = document.getElementById('outwardCarrierName').value.trim();
    let trackingNo = document.getElementById('outwardTrackingNo').value.trim();
    let purpose = document.getElementById('outwardPurpose').value.trim();
    let authorizedBy = document.getElementById('outwardAuthorizedBy').value.trim();
    let itemName = document.getElementById('outwardItemName').value.trim();
    let itemCode = document.getElementById('outwardItemCode').value.trim();
    let qty = parseInt(document.getElementById('outwardQty').value) || 0;
    let returnDate = document.getElementById('outwardReturnDate') ? document.getElementById('outwardReturnDate').value : '';
    let timestamp = new Date().toLocaleString();

    let passId = 'GOUT-' + Math.floor(1000 + Math.random() * 9000);
    let isReturnable = passType.startsWith('Returnable');
    let status = isReturnable ? 'Out for Repair' : 'Delivered (Non-Returnable)';

    let outwardObj = {
        id: passId,
        timestamp,
        dispatchDept,
        passType,
        isReturnable,
        receiverName,
        receiverAddress,
        carrierName,
        trackingNo,
        purpose,
        authorizedBy,
        itemName,
        itemCode,
        qty,
        returnDate,
        status,
        returnedTimestamp: null
    };

    try {
        const created = await apiCall(API_ENDPOINTS.gateOutward, 'POST', outwardObj);
        systemGateOutwardEntries.push(created && typeof created === 'object' ? created : outwardObj);

        e.target.reset();
        renderOutwardEntries();
        renderDepartmentReports();
        alert(`Outward Gate Pass [${passId}] Issued Successfully!`);
    } catch (error) {
        notifyApiFailure(`Issuing outward gate pass [${passId}]`, error);
    }
}

function renderOutwardEntries() {
    let tbody = document.getElementById('outwardTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    systemGateOutwardEntries.forEach((o) => {
        let typeBadge = o.isReturnable ? `<span class="badge-tag badge-amber"><i class="fa-solid fa-rotate-left"></i> Returnable</span>` : `<span class="badge-tag badge-sky"><i class="fa-solid fa-paper-plane"></i> Non-Returnable</span>`;

        let statusBadgeClass = 'badge-amber';
        if (o.status === 'Returned & Verified') statusBadgeClass = 'badge-green';
        else if (o.status === 'Delivered (Non-Returnable)') statusBadgeClass = 'badge-purple';
        else if (o.status === 'Out for Repair') statusBadgeClass = 'badge-red';

        let actionHTML = `
            <div style="display:flex; gap:5px; justify-content:center;">
                <button onclick="printOutwardSlip('${o.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#ea580c;">
                    <i class="fa-solid fa-print"></i> Print Pass
                </button>
        `;

        if (o.isReturnable && o.status !== 'Returned & Verified') {
            actionHTML += `
                <button onclick="markOutwardReturned('${o.id}')" class="btn-success" style="padding:4px 8px; font-size:11px;">
                    <i class="fa-solid fa-check-double"></i> Received Back
                </button>
            `;
        }

        actionHTML += `</div>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${o.id}</strong></td>
                <td><small style="color:#64748b;">${o.timestamp || 'N/A'}</small></td>
                <td><span class="badge-tag badge-indigo">${o.dispatchDept}</span></td>
                <td>${typeBadge}</td>
                <td><strong>${o.receiverName}</strong><br><small style="color:#64748b;">Carrier: ${o.carrierName} (${o.trackingNo})</small></td>
                <td><strong>[${o.itemCode}]</strong> ${o.itemName}</td>
                <td><strong>${o.qty}</strong></td>
                <td>${o.isReturnable ? `<strong style="color:#b91c1c;">${o.returnDate || 'Pending'}</strong>` : '<span style="color:#94a3b8;">N/A</span>'}</td>
                <td><span class="badge-tag ${statusBadgeClass}">${o.status}</span></td>
                <td style="text-align:center;">${actionHTML}</td>
            </tr>
        `;
    });

    if (systemGateOutwardEntries.length === 0) {
        tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; color:#64748b; padding:15px;">No outward gate passes recorded.</td></tr>`;
    }
}

/** PUT /api/v1/gate-outward/:id - flag a returnable pass as received back. */
async function markOutwardReturned(passId) {
    if (!requireGateAccess('Marking an outward pass as returned')) return;

    let pass = systemGateOutwardEntries.find(o => o.id === passId);
    if (!pass) return;

    let returnedTimestamp = new Date().toLocaleString();

    try {
        await apiCall(
            recordUrl(API_ENDPOINTS.gateOutward, 'gateOutward', pass),
            'PUT',
            Object.assign({}, pass, { status: 'Returned & Verified', returnedTimestamp: returnedTimestamp })
        );

        pass.status = 'Returned & Verified';
        pass.returnedTimestamp = returnedTimestamp;

        renderOutwardEntries();
        renderDepartmentReports();
        alert(`Outward Pass [${passId}] marked as Returned & Verified! Log sheet updated.`);
    } catch (error) {
        notifyApiFailure(`Marking outward pass [${passId}] as returned`, error);
    }
}

// PRINT SLIP GENERATORS
function printInwardSlip(passId) {
    let g = systemGateEntries.find(entry => entry.id === passId);
    if (!g) return;

    let inSlipPassId = document.getElementById('inSlipPassId');
    let inSlipTime = document.getElementById('inSlipTime');
    let inSlipSupplier = document.getElementById('inSlipSupplier');
    let inSlipDestination = document.getElementById('inSlipDestination');
    let inSlipDriver = document.getElementById('inSlipDriver');
    let inSlipVehicle = document.getElementById('inSlipVehicle');
    let inSlipBroughtBy = document.getElementById('inSlipBroughtBy');
    let inSlipPurpose = document.getElementById('inSlipPurpose');
    let inSlipItemCode = document.getElementById('inSlipItemCode');
    let inSlipItemName = document.getElementById('inSlipItemName');
    let inSlipQty = document.getElementById('inSlipQty');
    let inSlipPrice = document.getElementById('inSlipPrice');
    let inSlipTotal = document.getElementById('inSlipTotal');

    if (inSlipPassId) inSlipPassId.innerText = g.id;
    if (inSlipTime) inSlipTime.innerText = g.timestamp || new Date().toLocaleString();
    if (inSlipSupplier) inSlipSupplier.innerText = g.supplier;
    if (inSlipDestination) inSlipDestination.innerText = g.destination;
    if (inSlipDriver) inSlipDriver.innerText = `${g.driverName || 'N/A'} (${g.driverPhone || 'N/A'})`;
    if (inSlipVehicle) inSlipVehicle.innerText = g.vehicleNo || 'N/A';
    if (inSlipBroughtBy) inSlipBroughtBy.innerText = g.requestedBy;
    if (inSlipPurpose) inSlipPurpose.innerText = g.purpose || 'Direct Entry';
    if (inSlipItemCode) inSlipItemCode.innerText = g.assignedCode;
    if (inSlipItemName) inSlipItemName.innerText = g.itemName;
    if (inSlipQty) inSlipQty.innerText = g.qty;
    if (inSlipPrice) inSlipPrice.innerText = (Number(g.price) || 0).toFixed(2);
    if (inSlipTotal) inSlipTotal.innerText = (g.qty * (Number(g.price) || 0)).toFixed(2);

    let printWindow = window.open('', '', 'height=700,width=700');
    printWindow.document.write('<html><head><title>Print Gate Inward Receipt</title>');
    printWindow.document.write('<style>body { font-family: Arial, sans-serif; padding: 20px; }</style>');
    printWindow.document.write('</head><body>');
    printWindow.document.write(document.getElementById('printInwardSlipContent').innerHTML);
    printWindow.document.write('</body></html>');
    printWindow.document.close();
    printWindow.focus();

    setTimeout(() => {
        printWindow.print();
        printWindow.close();
    }, 500);
}

function printOutwardSlip(passId) {
    let o = systemGateOutwardEntries.find(entry => entry.id === passId);
    if (!o) return;

    let badgeEl = document.getElementById('outSlipBadge');
    if (badgeEl) {
        if (o.isReturnable) {
            badgeEl.innerText = 'Returnable Pass (Repair / Testing)';
            badgeEl.style.background = '#fef3c7';
            badgeEl.style.color = '#b45309';
        } else {
            badgeEl.innerText = 'Non-Returnable Pass (Sales / Gift / Scrap)';
            badgeEl.style.background = '#e0f2fe';
            badgeEl.style.color = '#0369a1';
        }
    }

    let outSlipPassId = document.getElementById('outSlipPassId');
    let outSlipTime = document.getElementById('outSlipTime');
    let outSlipDept = document.getElementById('outSlipDept');
    let outSlipAuth = document.getElementById('outSlipAuth');
    let outSlipReceiver = document.getElementById('outSlipReceiver');
    let outSlipAddress = document.getElementById('outSlipAddress');
    let outSlipCarrier = document.getElementById('outSlipCarrier');
    let outSlipTracking = document.getElementById('outSlipTracking');
    let outSlipPurpose = document.getElementById('outSlipPurpose');
    let outSlipReturnDate = document.getElementById('outSlipReturnDate');
    let outSlipItemCode = document.getElementById('outSlipItemCode');
    let outSlipItemName = document.getElementById('outSlipItemName');
    let outSlipQty = document.getElementById('outSlipQty');
    let outSlipType = document.getElementById('outSlipType');

    if (outSlipPassId) outSlipPassId.innerText = o.id;
    if (outSlipTime) outSlipTime.innerText = o.timestamp || new Date().toLocaleString();
    if (outSlipDept) outSlipDept.innerText = o.dispatchDept;
    if (outSlipAuth) outSlipAuth.innerText = o.authorizedBy;
    if (outSlipReceiver) outSlipReceiver.innerText = o.receiverName;
    if (outSlipAddress) outSlipAddress.innerText = o.receiverAddress;
    if (outSlipCarrier) outSlipCarrier.innerText = o.carrierName;
    if (outSlipTracking) outSlipTracking.innerText = o.trackingNo;
    if (outSlipPurpose) outSlipPurpose.innerText = o.purpose;
    if (outSlipReturnDate) outSlipReturnDate.innerText = o.isReturnable ? (o.returnDate || 'Pending Return') : 'N/A (Permanent)';
    if (outSlipItemCode) outSlipItemCode.innerText = o.itemCode;
    if (outSlipItemName) outSlipItemName.innerText = o.itemName;
    if (outSlipQty) outSlipQty.innerText = o.qty;
    if (outSlipType) outSlipType.innerText = o.passType;

    let printWindow = window.open('', '', 'height=700,width=700');
    printWindow.document.write('<html><head><title>Print Outward Gate Pass</title>');
    printWindow.document.write('<style>body { font-family: Arial, sans-serif; padding: 20px; }</style>');
    printWindow.document.write('</head><body>');
    printWindow.document.write(document.getElementById('printOutwardSlipContent').innerHTML);
    printWindow.document.write('</body></html>');
    printWindow.document.close();
    printWindow.focus();

    setTimeout(() => {
        printWindow.print();
        printWindow.close();
    }, 500);
}

// REQUISITION & ISSUANCE SYSTEM
/** POST /api/v1/requisitions */
async function handleRequisitionSubmit(e) {
    e.preventDefault();
    let user = currentUser ? currentUser.username : document.getElementById('reqUser').value.trim();
    let dept = document.getElementById('reqDept').value;
    
    let inputCode = document.getElementById('searchItemCode') ? document.getElementById('searchItemCode').value.trim().toLowerCase() : "";
    let inputName = document.getElementById('searchItemName') ? document.getElementById('searchItemName').value.trim().toLowerCase() : "";

    if (!inputCode && !inputName) {
        alert("Please enter either an Item Code or Item Name to search!");
        return;
    }

    let stockItem = systemInventory.find(i => {
        let matchCode = inputCode ? i.code.toLowerCase().includes(inputCode) : true;
        let matchName = inputName ? i.sku.toLowerCase().includes(inputName) : true;
        return matchCode && matchName;
    });

    if (!stockItem) { 
        alert("No matching item found in inventory!"); 
        return; 
    }

    let qty = parseInt(document.getElementById('reqQty').value) || 0;

    let reqObj = {
        id: 'REQ-' + Math.floor(1000 + Math.random() * 9000),
        user, dept, itemCode: stockItem.code, itemName: stockItem.sku, qty, status: 'Pending Store Issuance', departmentAccepted: false
    };

    try {
        const created = await apiCall(API_ENDPOINTS.requisitions, 'POST', reqObj);
        systemRequisitions.push(created && typeof created === 'object' ? created : reqObj);

        e.target.reset();
        renderRequisitions();
        renderStoreSummary();
        renderDepartmentReports();
        alert("Requisition submitted successfully!");
    } catch (error) {
        notifyApiFailure('Submitting the requisition', error);
    }
}

function renderRequisitions() {
    let tbody = document.getElementById('requisitionTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';

    let isStoreAdmin = currentUser && (currentUser.role === 'SUPERADMIN' || (currentUser.rights && currentUser.rights.includes('inventory')));

    systemRequisitions.forEach((r, idx) => {
        let actionHTML = '';

        if (r.status === 'Pending Store Issuance' && isStoreAdmin) {
            actionHTML = `<button onclick="issueRequisitionItem('${r.id}')" class="btn-primary" style="padding:4px 8px; font-size:11px;"><i class="fa-solid fa-box-check"></i> Issue Stock</button>`;
        } else if (r.status === 'Issued' || r.departmentAccepted) {
            actionHTML = `
                <div style="display:flex; gap:5px; justify-content:center;">
                    <button onclick="printIssuanceSlip('${r.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#0284c7;"><i class="fa-solid fa-print"></i> Print Slip</button>
                    ${!r.departmentAccepted ? `<button onclick="acceptDepartmentItem(${idx})" class="btn-success" style="padding:4px 8px; font-size:11px;">Confirm</button>` : '<span class="badge-tag badge-green">Verified</span>'}
                </div>
            `;
        } else {
            actionHTML = `<span class="badge-tag badge-red">${r.status}</span>`;
        }

        tbody.innerHTML += `
            <tr>
                <td><strong>${r.id}</strong></td>
                <td>${r.user}</td>
                <td><span class="badge-tag badge-purple">${r.dept}</span></td>
                <td><strong>[${r.itemCode}]</strong> ${r.itemName}</td>
                <td><strong>${r.qty}</strong></td>
                <td><span class="badge-tag ${r.departmentAccepted ? 'badge-green' : 'badge-blue'}">${r.departmentAccepted ? 'Completed' : r.status}</span></td>
                <td style="text-align:center;">${actionHTML}</td>
            </tr>
        `;
    });
}

/**
 * Issuing stock from the store is now ONE server-side transaction:
 *   PUT /api/v1/requisition/:id/issue
 * The backend atomically deducts stock, flips the requisition to 'Issued',
 * writes the operational log for Maintenance / Production departments and
 * notifies the requesting department - a partial failure is impossible, so the
 * old "two requests + allSettled + resync" dance is gone.
 */
async function issueRequisitionItem(reqId) {
    // Any logged-in user may RAISE a requisition, but only Store Management may
    // release the stock - this check therefore sits here, not on the submit form.
    if (!requireStoreAdmin('Issuing stock from the store', 'SECURITY ALERT: Unauthorized! Only Store Management can issue stock.')) return;

    let req = systemRequisitions.find(r => r.id === reqId);
    if(!req) return;

    try {
        const outcome = await apiCall(
            `${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/issue`,
            'PUT',
            {}
        );

        // Commit the transaction's authoritative result into the local cache.
        if (outcome && outcome.item) {
            const cached = systemInventory.find(i => i.code === outcome.item.code);
            if (cached) cached.qty = Number(outcome.item.qty);
        }
        if (outcome && outcome.requisition) {
            Object.assign(req, outcome.requisition);
        }

        renderInventory();
        renderRequisitions();
        renderStoreSummary();
        renderDepartmentReports();
        renderDeptLogs();
        refreshNotifications();

        alert(`Issued ${req.qty} units of [${req.itemCode}] successfully! The requisition is now in the department log.${(req.dept && /maintenance|production|lab|construction/i.test(req.dept)) ? '\nOperational log updated for ' + req.dept + '.' : ''}`);
    } catch (error) {
        notifyApiFailure(`Issuing stock for requisition [${req.id}]`, error);
    }
}

/** PUT /api/v1/requisitions/:id - department confirms it received the material. */
async function acceptDepartmentItem(idx) {
    if (!requireLoggedIn('Confirming a requisition receipt')) return;

    let req = systemRequisitions[idx];
    if (!req) return;

    try {
        await apiCall(
            recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req),
            'PUT',
            Object.assign({}, req, { departmentAccepted: true, status: 'Completed & Verified' })
        );

        req.departmentAccepted = true;
        req.status = 'Completed & Verified';
        renderRequisitions();
        renderDepartmentReports();
        alert("Receipt confirmed successfully!");
    } catch (error) {
        notifyApiFailure(`Confirming receipt of requisition [${req.id}]`, error);
    }
}

function printIssuanceSlip(reqId) {
    let req = systemRequisitions.find(r => r.id === reqId);
    if (!req) return;

    document.getElementById('slipReqId').innerText = req.id;
    document.getElementById('slipDept').innerText = req.dept;
    document.getElementById('slipUser').innerText = req.user;
    document.getElementById('slipItem').innerText = `[${req.itemCode}] ${req.itemName}`;
    document.getElementById('slipQty').innerText = req.qty;

    let printWindow = window.open('', '', 'height=600,width=600');
    printWindow.document.write('<html><head><title>Print Store Slip</title>');
    printWindow.document.write('<style>body { font-family: Arial; padding: 20px; }</style>');
    printWindow.document.write('</head><body>');
    printWindow.document.write(document.getElementById('printSlipContent').innerHTML);
    printWindow.document.write('</body></html>');
    printWindow.document.close();
    printWindow.focus();
    
    setTimeout(() => {
        printWindow.print();
        printWindow.close();
    }, 500);
}

// STORE & INVENTORY ENGINE
/**
 * Add or update a stock item.
 *   - edit mode  -> PUT /api/v1/inventory/:id
 *   - insert mode-> POST /api/v1/inventory
 * The grid and the KPI cards are refreshed only after the server confirms.
 */
async function handleInventorySubmit(e) {
    e.preventDefault();
    if (!requireStoreAdmin('Saving a stock item')) return;

    let editIdx = parseInt(document.getElementById('editItemIdx').value);
    
    let codeInput = document.getElementById('itemCodeInput').value.trim();
    let sku = document.getElementById('itemSKU').value.trim();
    let category = document.getElementById('itemCategory').value;
    let rack = document.getElementById('itemRack').value.trim();
    let qty = parseInt(document.getElementById('itemQty').value) || 0;
    let minQty = parseInt(document.getElementById('itemMinQty').value) || 5;
    let price = parseFloat(document.getElementById('itemPrice').value) || 0;

    let existing = systemInventory.find(i => i.code === codeInput);

    if (editIdx >= 0) {
        let currentItem = systemInventory[editIdx];
        if (!currentItem) return;

        let payload = { ...currentItem, code: codeInput, sku, category, rack, qty, minQty, price };

        try {
            // NB: `currentItem` still holds the ORIGINAL code at this point, so
            // the PUT is addressed by the item's current key even when the
            // user is changing that code. The cache is only replaced afterwards.
            const updated = await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', currentItem), 'PUT', payload);
            systemInventory[editIdx] = (updated && typeof updated === 'object') ? updated : payload;
        } catch (error) {
            notifyApiFailure(`Updating item [${codeInput}]`, error);
            return;
        }
    } else {
        if (existing) {
            alert("Error: Item Code already exists!");
            return;
        }

        let payload = { code: codeInput, sku, category, rack, qty, minQty, price };

        try {
            const created = await apiCall(API_ENDPOINTS.inventory, 'POST', payload);
            systemInventory.push(created && typeof created === 'object' ? created : payload);
        } catch (error) {
            notifyApiFailure(`Adding item [${codeInput}]`, error);
            return;
        }
    }

    resetStoreForm();
    renderInventory();
    renderStoreSummary();
    renderDepartmentReports();
    
    alert('Stock updated successfully!');
}

function resetStoreForm() {
    document.getElementById('inventoryForm').reset();
    document.getElementById('editItemIdx').value = "-1";
    document.getElementById('storeFormTitle').innerHTML = `<i class="fa-solid fa-box-open"></i> Add Stock / Material Item`;
    document.getElementById('storeSubmitBtn').innerHTML = `<i class="fa-solid fa-plus-circle"></i> Save Stock Item`;
    document.getElementById('storeCancelEditBtn').style.display = 'none';
}

function filterStoreCategory(catName, btnEl) {
    currentStoreCategory = catName;
    document.querySelectorAll('#categoryTabs .tab-btn').forEach(btn => btn.classList.remove('active'));
    btnEl.classList.add('active');
    renderInventory();
}

function renderInventory() {
    let tbody = document.getElementById('inventoryTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';

    let globalSearchInput = document.getElementById('storeGlobalSearch');
    let searchQuery = globalSearchInput ? globalSearchInput.value.trim().toLowerCase() : "";

    let isStoreAdmin = currentUser && (currentUser.role === 'SUPERADMIN' || (currentUser.rights && currentUser.rights.includes('inventory')));

    systemInventory.forEach((item, idx) => {
        let matchCategory = (currentStoreCategory === 'ALL' || item.category === currentStoreCategory);
        let matchSearch = searchQuery === "" || item.code.toLowerCase().includes(searchQuery) || item.sku.toLowerCase().includes(searchQuery);

        if (matchCategory && matchSearch) {
            let isLowStock = item.qty <= (item.minQty || 10);
            let alertBadge = isLowStock 
                ? `<span class="badge-tag badge-red"><i class="fa-solid fa-triangle-exclamation"></i> Low (${item.qty})</span>` 
                : `<span class="badge-tag badge-green"><i class="fa-solid fa-circle-check"></i> In Stock</span>`;

            let opsCol = isStoreAdmin ? `
                <td style="text-align:center;">
                    <div class="action-btn-group">
                        <button onclick="adjustStock(${idx}, 1)" class="btn-icon btn-icon-in"><i class="fa-solid fa-plus"></i> In</button>
                        <button onclick="adjustStock(${idx}, -1)" class="btn-icon btn-icon-out"><i class="fa-solid fa-minus"></i> Out</button>
                    </div>
                </td>
                <td style="text-align:center;">
                    <div class="action-btn-group">
                        <button onclick="editStoreItem(${idx})" class="btn-icon btn-icon-edit"><i class="fa-solid fa-pen"></i></button>
                        <button onclick="deleteStoreItem(${idx})" class="btn-icon btn-icon-del"><i class="fa-solid fa-trash"></i></button>
                    </div>
                </td>
            ` : '';

            tbody.innerHTML += `
                <tr>
                    <td><strong>${item.code}</strong></td>
                    <td><strong>${item.sku}</strong></td>
                    <td><span class="badge-tag badge-purple">${item.category}</span></td>
                    <td><i class="fa-solid fa-location-dot"></i> ${item.rack}</td>
                    <td><strong>${item.qty} units</strong></td>
                    <td>PKR ${(Number(item.price) || 0).toFixed(2)}</td>
                    <td>${alertBadge}</td>
                    ${opsCol}
                </tr>
            `;
        }
    });

    renderStoreSummary();
}

/**
 * Quick +/- stock adjustment -> PUT /api/v1/inventory/:id
 * The on-hand quantity is validated locally first (unchanged business rule),
 * then persisted, then applied to the cache.
 */
async function adjustStock(idx, qtyChange) {
    if (!requireStoreAdmin('Adjusting stock')) return;

    let item = systemInventory[idx];
    if (!item) return;

    let newQty = Number(item.qty) + qtyChange;
    if (newQty < 0) return alert("Stock cannot go below 0!");

    try {
        await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', item), 'PUT', Object.assign({}, item, { qty: newQty }));

        item.qty = newQty;
        renderInventory();
        renderStoreSummary();
        renderDepartmentReports();
    } catch (error) {
        notifyApiFailure(`Adjusting stock for [${item.code}]`, error);
    }
}

function editStoreItem(idx) {
    let item = systemInventory[idx];
    document.getElementById('editItemIdx').value = idx;
    document.getElementById('itemCodeInput').value = item.code;
    document.getElementById('itemSKU').value = item.sku;
    document.getElementById('itemCategory').value = item.category;
    document.getElementById('itemRack').value = item.rack;
    document.getElementById('itemQty').value = item.qty;
    document.getElementById('itemMinQty').value = item.minQty || 10;
    document.getElementById('itemPrice').value = item.price;

    document.getElementById('storeFormTitle').innerHTML = `<i class="fa-solid fa-pen-to-square"></i> Edit Stock Item [${item.code}]`;
    document.getElementById('storeSubmitBtn').innerHTML = `<i class="fa-solid fa-floppy-disk"></i> Update Item`;
    document.getElementById('storeCancelEditBtn').style.display = 'block';
}

/** DELETE /api/v1/inventory/:id */
async function deleteStoreItem(idx) {
    if (!requireStoreAdmin('Deleting a stock item')) return;

    let item = systemInventory[idx];
    if (!item) return;
    if (!confirm(`Delete item?`)) return;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', item), 'DELETE');

        systemInventory.splice(systemInventory.indexOf(item), 1);
        renderInventory();
        renderStoreSummary();
        renderDepartmentReports();
    } catch (error) {
        notifyApiFailure(`Deleting item [${item.code}]`, error);
    }
}

// DEPARTMENT REPORTS & SUMMARIES
//
// The unified activity feed is built by MongoDB: $unionWith merges gate inward,
// gate outward, requisitions and stock into one shape, the department filter is
// applied as a $match, and $facet returns the summary cards, the total record
// count and just the requested PAGE of rows in a single round-trip. The browser
// no longer downloads four whole collections and reduces them with
// Array.filter/reduce.
let reportRequestId = 0;

/** Last page rendered, so the Prev/Next buttons know where they are. */
let reportCurrentPage = 1;
/** Page size requested from the API. */
let reportPageSize = 25;

/**
 * Injects (once) the pagination bar directly under the reports table.
 * Created in JS so index.html stays untouched.
 */
function ensureReportsPaginationBar(tbody) {
    let bar = document.getElementById('reportsPagination');
    if (bar) return bar;

    bar = document.createElement('div');
    bar.id = 'reportsPagination';
    bar.setAttribute('role', 'navigation');
    bar.setAttribute('aria-label', 'Report pages');
    bar.style.cssText = 'display:flex; gap:10px; align-items:center; justify-content:center; margin-top:12px; flex-wrap:wrap;';

    // Place it after the table that owns the tbody.
    const table = tbody.closest('table');
    const anchor = table ? (table.parentElement || table) : tbody.parentElement;
    if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(bar, anchor.nextSibling);
    else if (anchor) anchor.appendChild(bar);

    return bar;
}

/** Paints the page controls from the API's pagination block. */
function renderReportsPaginationBar(pagination) {
    const bar = ensureReportsPaginationBar(document.getElementById('reportsTableBody'));
    if (!bar) return;

    const { totalRecords, currentPage, totalPages, hasPrev, hasNext } = pagination;

    // Nothing to page through.
    if (!totalRecords || totalPages <= 1) {
        bar.innerHTML = totalRecords
            ? `<span style="font-size:12px;color:#64748b;font-weight:600;">Page 1 of 1 &middot; ${totalRecords} record(s)</span>`
            : '';
        return;
    }

    const btn = (id, label, disabled) => `
        <button id="${id}" ${disabled ? 'disabled' : ''}
            style="padding:6px 14px;border-radius:6px;border:1px solid var(--border-color);
                   background:${disabled ? '#f1f5f9' : '#2563eb'};color:${disabled ? '#94a3b8' : '#fff'};
                   font-size:13px;cursor:${disabled ? 'not-allowed' : 'pointer'};font-weight:600;">
            ${label}</button>`;

    bar.innerHTML =
        btn('reportsPrevBtn', '&larr; Previous', !hasPrev) +
        `<span style="font-size:12px;color:#64748b;font-weight:600;
                      min-width:150px;text-align:center;">
            Page ${currentPage} of ${totalPages} &middot; ${totalRecords} record(s)
        </span>` +
        btn('reportsNextBtn', 'Next &rarr;', !hasNext);

    const prevBtn = document.getElementById('reportsPrevBtn');
    const nextBtn = document.getElementById('reportsNextBtn');
    if (prevBtn && hasPrev) prevBtn.onclick = () => renderDepartmentReports(currentPage - 1);
    if (nextBtn && hasNext) nextBtn.onclick = () => renderDepartmentReports(currentPage + 1);
}

/**
 * Loads one page of the activity feed.
 * @param {number} [page=1] 1-based page number. Changing the department filter
 *                           should always pass 1 (or call resetReportsPage()).
 */
async function renderDepartmentReports(page = 1) {
    let filterVal = document.getElementById('reportDeptFilter') ? document.getElementById('reportDeptFilter').value : 'ALL';
    let summaryCardsContainer = document.getElementById('reportSummaryCards');
    let tbody = document.getElementById('reportsTableBody');
    let titleEl = document.getElementById('reportTableTitle');

    if (!tbody || !summaryCardsContainer) return;

    // Guards against a slow response overwriting a newer one.
    const requestId = ++reportRequestId;

    const requestedPage = Math.max(1, parseInt(page, 10) || 1);
    const url = `${API_ENDPOINTS.reports}?filter=${encodeURIComponent(filterVal)}`
        + `&page=${requestedPage}&limit=${reportPageSize}`;

    try {
        const response = await apiCall(url, 'GET');
        if (requestId !== reportRequestId) return;   // a newer render won

        const logs = Array.isArray(response && response.data) ? response.data : [];
        const pagination = Object.assign({ totalRecords: 0, currentPage: requestedPage, totalPages: 0, hasPrev: false, hasNext: false },
            (response && response.pagination) || {});
        // Cards cover the WHOLE filtered set, not just this page.
        const cards = (response && response.summary) || {};

        const totalLogsCount = Number(cards.totalLogs) || 0;
        const totalUnitsInvolved = Number(cards.totalUnits) || 0;
        const inwardCount = Number(cards.inwardCount) || 0;
        const outwardCount = Number(cards.outwardCount) || 0;

        reportCurrentPage = pagination.currentPage || requestedPage;

        summaryCardsContainer.innerHTML = `
            <div style="background: #fff; padding: 15px; border-radius: 8px; border: 1px solid var(--border-color);">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Selected Filter</span>
                <h3 style="color: #2563eb; margin-top: 5px;">${filterVal}</h3>
            </div>
            <div style="background: #fff; padding: 15px; border-radius: 8px; border: 1px solid var(--border-color);">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Total Records / Transactions</span>
                <h3 style="color: #047857; margin-top: 5px;">${totalLogsCount}</h3>
            </div>
            <div style="background: #fff; padding: 15px; border-radius: 8px; border: 1px solid var(--border-color);">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Total Units Handled</span>
                <h3 style="color: #0284c7; margin-top: 5px;">${totalUnitsInvolved}</h3>
            </div>
            <div style="background: #fff; padding: 15px; border-radius: 8px; border: 1px solid var(--border-color);">
                <span style="font-size: 12px; color: #64748b; font-weight: 600;">Inward / Outward Ratio</span>
                <h3 style="color: #d97706; margin-top: 5px;">IN: ${inwardCount} | OUT: ${outwardCount}</h3>
            </div>
        `;

        titleEl.innerHTML = `<i class="fa-solid fa-file-invoice"></i> Activity Logs for: <span style="color:var(--primary);">${filterVal}</span>`;

        tbody.innerHTML = '';

        logs.forEach(log => {
            let badgeColor = 'badge-blue';
            if (log.type.includes('Accepted') || log.type.includes('Verified') || log.type.includes('Delivered')) {
                badgeColor = 'badge-green';
            } else if (log.type.includes('Pending') || log.type.includes('Repair')) {
                badgeColor = 'badge-red';
            } else if (log.type.includes('Returnable')) {
                badgeColor = 'badge-amber';
            }

            tbody.innerHTML += `
                <tr>
                    <td><strong>${log.id}</strong></td>
                    <td><span class="badge-tag badge-purple">${log.dept}</span></td>
                    <td><strong>${log.item}</strong></td>
                    <td><strong>${log.qty}</strong></td>
                    <td><span class="badge-tag ${badgeColor}">${log.type}</span></td>
                    <td>${log.handler}</td>
                </tr>
            `;
        });

        if (logs.length === 0) {
            const message = pagination.totalRecords
                ? `No records on page ${pagination.currentPage}.`
                : `No report logs available for ${filterVal}.`;
            tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#64748b; padding:15px;">${message}</td></tr>`;
        }

        renderReportsPaginationBar(pagination);

    } catch (error) {
        if (requestId !== reportRequestId) return;
        console.error('[Arsal ERP] Department reports could not be loaded:', error);
        summaryCardsContainer.innerHTML = `
            <div style="background: #fff; padding: 15px; border-radius: 8px; border: 1px solid #fecaca; grid-column: 1 / -1;">
                <span style="font-size: 12px; color: #b91c1c; font-weight: 600;">
                    Reports unavailable - the analytics service could not be reached.
                </span>
            </div>
        `;
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#64748b; padding:15px;">Could not load reports.</td></tr>`;
    }
}

/** Jumps back to page 1 - used whenever the department filter changes. */
function resetReportsPage() {
    reportCurrentPage = 1;
    return renderDepartmentReports(1);
}

// OTHER MODULES

/** POST /api/v1/invoices */
/** The client-side 10 % tax arithmetic stays display-only; see renderPayroll(). */
async function addInvoice(e) {
    e.preventDefault();
    let invoiceObj = {
        id: 'INV-' + Math.floor(1000 + Math.random() * 9000),
        client: document.getElementById('invClient').value,
        amount: document.getElementById('invAmount').value,
        desc: document.getElementById('invDesc').value,
        status: 'Pending',
        source: 'manual'   // raised by hand in the Accounts module
    };

    try {
        const created = await apiCall(API_ENDPOINTS.invoices, 'POST', invoiceObj);
        systemInvoices.push(created && typeof created === 'object' ? created : invoiceObj);
        renderAccounts();
        await refreshNotifications();
    } catch (error) {
        notifyApiFailure(`Saving invoice [${invoiceObj.id}]`, error);
    }
}

/** Badge colour per invoice provenance - Finance must see WHY money is owed. */
function invoiceSourceBadge(invoice) {
    const source = invoice.source || 'manual';
    const map = {
        'gate-inward': { label: 'Store Inward', cls: 'badge-orange' },
        'crm-deal':    { label: 'CRM Sales',    cls: 'badge-blue' },
        'payroll':     { label: 'HR Payroll',   cls: 'badge-purple' },
        'manual':      { label: 'Manual',       cls: 'badge-tag' }
    };
    const meta = map[source] || map.manual;
    return `<span class="badge-tag ${meta.cls}" title="Automatically generated: ${source}">${meta.label}</span>`;
}

function renderAccounts() {
    let tbody = document.getElementById('accountsTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';
    systemInvoices.forEach(i => {
        const paid = i.status === 'Paid';
        tbody.innerHTML += `<tr>
            <td><strong>${i.id}</strong></td>
            <td>${i.client}</td>
            <td>${i.desc}</td>
            <td>PKR ${i.amount}</td>
            <td>${invoiceSourceBadge(i)}</td>
            <td><span class="badge-tag ${paid ? 'badge-green' : 'badge-red'}">${i.status}</span></td>
            <td style="text-align:center;">${!paid ? `<button onclick="markInvoicePaid('${i.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;"><i class="fa-solid fa-money-bill-wave"></i> Mark Paid</button>` : '<i class="fa-solid fa-circle-check" style="color:#16a34a;"></i>'}</td>
        </tr>`;
    });
    renderFinanceAlerts();
}

/**
 * PUT /api/v1/invoices/:id - settle an invoice (pending supplier payment,
 * salary voucher or CRM receivable). Only the accounts right-holder gets here
 * (the view itself is already accounts-gated).
 */
async function markInvoicePaid(invoiceId) {
    // "Mark Paid" resolves the alert it came from, so do both in one go.
    let invoice = systemInvoices.find(i => i.id === invoiceId);
    if (!invoice) return;

    try {
        const updated = await apiCall(
            recordUrl(API_ENDPOINTS.invoices, 'invoices', invoice),
            'PUT',
            Object.assign({}, invoice, { status: 'Paid' })
        );
        Object.assign(invoice, updated && updated.id ? updated : { status: 'Paid' });
        renderAccounts();
        await refreshNotifications();
    } catch (error) {
        notifyApiFailure(`Marking invoice [${invoiceId}] as paid`, error);
    }
}

/**
 * PENDING PAYMENT ALERTS - the Finance dashboard's live to-do list.
 * Rows are the automatic invoices other departments created inside their own
 * transactions (Store acceptances, HR payroll, CRM close-won). The data is the
 * same cache; filtering it here costs nothing and keeps the alert instant.
 */
function renderFinanceAlerts() {
    const tbody = document.getElementById('financeAlertTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const pending = systemInvoices.filter(i =>
        i.source && i.source !== 'manual' && i.status !== 'Paid' && i.status !== 'Cancelled'
    );

    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#64748b; padding:14px;">
            <i class="fa-solid fa-mug-hot"></i> No pending auto-generated payments. Store, HR and CRM flows are fully settled.
        </td></tr>`;
        return;
    }

    pending.forEach(i => {
        const originMap = {
            'gate-inward': 'Store accepted a delivery',
            'payroll': 'HR processed payroll',
            'crm-deal': 'CRM closed a deal'
        };
        tbody.innerHTML += `<tr style="background:#fffbeb;">
            <td><strong>${i.id}</strong></td>
            <td><i class="fa-solid fa-bell" style="color:#d97706;"></i> ${originMap[i.source] || i.source}</td>
            <td>${i.client}</td>
            <td>PKR ${i.amount}</td>
            <td>${i.sourceId ? `<span class="badge-tag badge-orange">${i.sourceId}</span>` : '-'}</td>
            <td style="text-align:center;"><button onclick="markInvoicePaid('${i.id}')" class="btn-primary" style="padding:4px 10px; font-size:11px;">Pay Now</button></td>
        </tr>`;
    });
}

/** POST /api/v1/crm/leads */
async function addCRMLead(e) {
    e.preventDefault();
    let leadObj = {
        name: document.getElementById('leadName').value,
        email: document.getElementById('leadEmail').value,
        stage: document.getElementById('leadStage').value,
        value: Number(document.getElementById('leadValue').value) || 0   // feeds the auto sales invoice
    };

    try {
        const created = await apiCall(API_ENDPOINTS.crm, 'POST', leadObj);
        systemCRM.push(created && typeof created === 'object' ? created : leadObj);
        renderCRM();
    } catch (error) {
        notifyApiFailure(`Adding CRM lead "${leadObj.name}"`, error);
    }
}

function renderCRM() {
    let tbody = document.getElementById('crmTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';
    systemCRM.filter(Boolean).forEach(l => {
        const stageBadge = l.stage === 'Closed Won' ? 'badge-green' : (l.stage === 'In Progress' ? 'badge-orange' : 'badge-blue');
        const isClosed = l.stage === 'Closed Won' || Boolean(l.invoiceId);

        // The closed-won pipeline button - the ONLY manual entry point into the
        // CRM -> Finance -> Gate integration (everything it does is atomic on
        // the server: PUT /api/v1/crm/leads/:id/close-won).
        const leadLink = (l._id || l.id) && !isClosed && currentUser &&
            (currentUser.role === 'SUPERADMIN' || (currentUser.rights && currentUser.rights.includes('crm')))
            ? `<button onclick="closeCRMDeal('${l._id || l.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;" title="Generate sales invoice + delivery gate pass">
                   <i class="fa-solid fa-trophy"></i> Close Won
               </button>` : '';

        tbody.innerHTML += `<tr>
            <td><strong>${l.name}</strong></td>
            <td>${l.email}</td>
            <td><span class="badge-tag ${stageBadge}">${l.stage}</span></td>
            <td>${l.value ? 'PKR ' + l.value : '-'}</td>
            <td>${l.invoiceId ? `<a class="badge-link" href="#" onclick="switchTab('accounts'); return false;"><i class="fa-solid fa-file-invoice-dollar"></i> ${l.invoiceId}</a>` : '<span style="color:#94a3b8;">-</span>'}</td>
            <td>${l.gatePassId ? `<a class="badge-link" href="#" onclick="switchTab('gate'); return false;"><i class="fa-solid fa-truck-arrow-left"></i> ${l.gatePassId}</a>` : '<span style="color:#94a3b8;">-</span>'}</td>
            <td style="text-align:center;">${leadLink || (l.closedAt ? `<small style="color:#16a34a;"><i class="fa-solid fa-check-double"></i> Closed</small>` : '')}</td>
        </tr>`;
    });
}

/**
 * CRM -> FINANCE -> GATE.
 * One call; the server transaction creates the sales invoice, raises the
 * outward delivery pass and pushes the alerts, then returns all three records.
 */
async function closeCRMDeal(leadObjectId) {
    let lead = systemCRM.find(l => String(l._id || l.id) === String(leadObjectId));
    if (!lead) return;

    if (!confirm(`Close "${lead.name}" as WON?\n\nThis will automatically generate:\n  1. Sales invoice${lead.value ? ` of PKR ${lead.value}` : ''} in Finance & Accounts\n  2. Outward gate pass for product delivery\n`)) return;

    try {
        const outcome = await apiCall(
            `${API_ENDPOINTS.crm}/${encodeURIComponent(leadObjectId)}/close-won`,
            'PUT',
            {}
        );

        if (outcome && outcome.lead) {
            Object.assign(lead, outcome.lead);
        }
        if (outcome && outcome.invoice && !systemInvoices.some(i => i.id === outcome.invoice.id)) {
            systemInvoices.push(outcome.invoice);
        }

        renderCRM();
        renderAccounts();
        await refreshNotifications();
        alert(`Deal "${lead.name}" closed WON!\n\nSales invoice ${outcome.invoice ? outcome.invoice.id : ''} and delivery pass ${outcome.pass ? outcome.pass.id : ''} were created - Finance and Gate have been notified.`);
    } catch (error) {
        notifyApiFailure(`Closing the deal "${lead.name}"`, error);
    }
}

/** POST /api/v1/hr/employees - salary maths stays client side, payroll is stored server side. */
async function addEmployee(e) {
    e.preventDefault();
    let base = parseFloat(document.getElementById('empSalary').value);
    let tax = base * 0.10;
    let employeeObj = {
        name: document.getElementById('empName').value,
        role: document.getElementById('empRole').value,
        base, tax, net: base - tax
    };

    try {
        const created = await apiCall(API_ENDPOINTS.hr, 'POST', employeeObj);
        systemHR.push(created && typeof created === 'object' ? created : employeeObj);
        renderHR();
    } catch (error) {
        notifyApiFailure(`Adding employee "${employeeObj.name}"`, error);
    }
}

function renderHR() {
    let tbody = document.getElementById('hrTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';
    systemHR.filter(Boolean).forEach(e => { tbody.innerHTML += `<tr><td>${e.name}</td><td>${e.role}</td><td>PKR ${e.base}</td><td>PKR ${e.tax}</td><td><strong>PKR ${e.net}</strong></td></tr>`; });
}

// ===========================================================================
// HR  ->  FINANCE AUTOMATED PAYROLL
// ===========================================================================

/**
 * POST /api/v1/hr/payroll/process  (hr right)
 *
 * One server transaction snapshots the staff, books the salary payment voucher
 * straight into Finance (invoice source 'payroll') and alerts the accounts
 * department. The old client-side 10 % maths is replaced by server-side
 * arithmetic - payroll figures come back from the API, never from the browser.
 */
async function runPayroll() {
    if (!currentUser || !(currentUser.role === 'SUPERADMIN' || (currentUser.rights || []).includes('hr'))) {
        alert('SECURITY ALERT: Only HR staff can process payroll.');
        return;
    }

    const now = new Date();
    const defaultPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const period = prompt('Payroll period (YYYY-MM):', defaultPeriod);
    if (!period) return;

    if (!/^\d{4}-\d{2}$/.test(period.trim())) {
        alert('Period must look like 2026-10 (four-digit year, dash, two-digit month).');
        return;
    }

    if (!systemHR.filter(Boolean).length) {
        alert('Add employee records first - payroll has nobody to pay.');
        return;
    }

    try {
        const outcome = await apiCall(API_ENDPOINTS.payrollRun, 'POST', { period: period.trim() });

        if (outcome && outcome.run && !systemPayrollRuns.some(r => r.id === outcome.run.id)) {
            systemPayrollRuns.push(outcome.run);
        }
        if (outcome && outcome.invoice && !systemInvoices.some(i => i.id === outcome.invoice.id)) {
            systemInvoices.push(outcome.invoice);
        }

        renderPayroll();
        renderAccounts();
        await refreshNotifications();
        alert(`Payroll ${outcome.run.id} processed for ${outcome.run.period}:\n\n  Employees: ${outcome.run.employeeCount}\n  Gross:     PKR ${outcome.run.totalBase}\n  Tax (10%): PKR ${outcome.run.totalTax}\n  Net Pay:   PKR ${outcome.run.totalNet}\n\nPayment voucher ${outcome.invoice.id} was automatically created in Finance & Accounts.`);
    } catch (error) {
        notifyApiFailure(`Processing payroll for ${period}`, error);
    }
}

function renderPayroll() {
    const tbody = document.getElementById('payrollTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const visible = currentUser && (currentUser.role === 'SUPERADMIN' ||
        (currentUser.rights || []).some(r => r === 'hr' || r === 'accounts'));
    if (!visible) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:12px;">Payroll history is restricted to HR and Accounts staff.</td></tr>`;
        return;
    }

    if (!systemPayrollRuns.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:12px;">
            No payroll processed yet. Click <strong>Run Payroll</strong> - a salary voucher is issued to Finance automatically.
        </td></tr>`;
        return;
    }

    systemPayrollRuns.forEach(run => {
        tbody.innerHTML += `<tr>
            <td><strong>${run.id}</strong></td>
            <td><span class="badge-tag badge-purple">${run.period}</span></td>
            <td>${run.employeeCount}</td>
            <td>PKR ${run.totalBase}</td>
            <td>PKR ${run.totalTax}</td>
            <td><strong>PKR ${run.totalNet}</strong></td>
            <td style="text-align:center;">
                <div style="display:flex; gap:5px; justify-content:center;">
                    ${run.invoiceId ? `<span class="badge-tag badge-orange" title="Finance voucher">${run.invoiceId}</span>` : ''}
                    <button onclick="printSalarySlip('${run.id}')" class="btn-secondary" style="padding:4px 10px; font-size:11px; background:#0f766e;"><i class="fa-solid fa-file-lines"></i> Salary Slips</button>
                </div>
            </td>
        </tr>`;
    });
}

/**
 * Printable payslip pack for one payroll run - gross, tax, net and the finance
 * voucher reference, one block per employee snapshot.
 */
function printSalarySlip(runId) {
    const run = systemPayrollRuns.find(r => r.id === runId);
    if (!run) return;

    const rows = run.employees.map(emp => `
        <div style="border:1px solid #cbd5e1; border-radius:8px; padding:14px; margin-bottom:12px;">
            <div style="display:flex; justify-content:space-between; border-bottom:1px dashed #cbd5e1; padding-bottom:8px; margin-bottom:8px;">
                <strong style="font-size:15px;">${emp.name}</strong>
                <span style="color:#475569; font-size:12px;">${emp.role || 'Staff'}</span>
            </div>
            <table style="width:100%; font-size:13px; line-height:1.7;">
                <tr><td>Employee ID:</td><td style="text-align:right;">${emp.employeeId || '-'}</td></tr>
                <tr><td>Base Salary:</td><td style="text-align:right;">PKR ${emp.base}</td></tr>
                <tr><td>Tax Deduction (10%):</td><td style="text-align:right; color:#b91c1c;">- PKR ${emp.tax}</td></tr>
                <tr><td><strong>Net Salary:</strong></td><td style="text-align:right;"><strong style="color:#047857;">PKR ${emp.net}</strong></td></tr>
                <tr><td>Finance Voucher:</td><td style="text-align:right;">${run.invoiceId || '-'} (${run.period})</td></tr>
            </table>
            <div style="margin-top:10px; font-size:11px; color:#475569; display:flex; justify-content:space-between;">
                <span>Processed by: ${run.runBy}</span>
                <span>Signature: ____________________</span>
            </div>
        </div>`).join('');

    const slip = `<div style="max-width:600px; margin:auto;">
        <div style="text-align:center; margin-bottom:14px;">
            <h2 style="color:#1e293b; margin-bottom:2px;">ARSAL ERP SYSTEM</h2>
            <p style="font-size:13px; font-weight:600; color:#047857;">Official Salary Slips - Payroll Run ${run.id} (${run.period})</p>
        </div>
        <table style="width:100%; font-size:12px; margin-bottom:14px; border:1px solid #e2e8f0; border-radius:6px; padding:8px;">
            <tr><td><strong>Run:</strong></td><td style="text-align:right;">${run.id}</td></tr>
            <tr><td><strong>Period:</strong></td><td style="text-align:right;">${run.period}</td></tr>
            <tr><td><strong>Employees:</strong></td><td style="text-align:right;">${run.employeeCount}</td></tr>
            <tr><td><strong>Total Net Booked to Finance:</strong></td><td style="text-align:right;"><strong>PKR ${run.totalNet} (${run.invoiceId || 'no voucher'})</strong></td></tr>
        </table>
        ${rows}
    </div>`;

    const printWindow = window.open('', '', 'height=720,width=700');
    printWindow.document.write('<html><head><title>Salary Slips - ' + run.id + '</title>');
    printWindow.document.write('<style>body { font-family: Arial; padding: 20px; }</style>');
    printWindow.document.write('</head><body>' + slip + '</body></html>');
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => { printWindow.print(); printWindow.close(); }, 300);
}

// ===========================================================================
// CROSS-DEPARTMENT NOTIFICATION BELL (RBAC dashboard alerts)
// ===========================================================================

/**
 * Feed for the signed-in user. The SERVER already filtered by rights + dept +
 * tenant under this user's token, so the browser only groups and renders - the
 * RBAC rule lives server-side and cannot be bypassed from the console.
 */
function myNotifications() {
    return systemNotifications.filter(Boolean);
}

function unreadNotificationCount() {
    return myNotifications().filter(n => !n.isRead).length;
}

function notificationIcon(type) {
    const map = {
        'PAYMENT_PENDING':  { icon: 'fa-money-check-dollar', color: '#d97706', bg: '#fffbeb' },
        'PAYROLL_PAYABLE':  { icon: 'fa-users-gear',         color: '#0f766e', bg: '#f0fdfa' },
        'SALES_INVOICE':    { icon: 'fa-file-invoice-dollar',color: '#1d4ed8', bg: '#eff6ff' },
        'DISPATCH_PENDING': { icon: 'fa-truck-fast',         color: '#c2410c', bg: '#fff7ed' },
        'MATERIAL_ISSUED':  { icon: 'fa-box-open',           color: '#15803d', bg: '#f0fdf4' },
        'MATERIAL_REQUEST': { icon: 'fa-clipboard-list',     color: '#7c3aed', bg: '#faf5ff' }
    };
    return map[type] || { icon: 'fa-bell', color: '#475569', bg: '#f8fafc' };
}

function renderNotifications() {
    const badge = document.getElementById('notifBadge');
    const list = document.getElementById('notifList');
    if (!badge || !list) return;

    const unread = unreadNotificationCount();
    badge.style.display = unread ? 'flex' : 'none';
    badge.innerHTML = unread > 99 ? '99+' : unread;

    list.innerHTML = '';

    if (!myNotifications().length) {
        list.innerHTML = `<div class="notif-empty"><i class="fa-solid fa-inbox"></i><p>No department alerts yet.</p></div>`;
        return;
    }

    myNotifications().slice(0, 25).forEach(n => {
        const meta = notificationIcon(n.type);
        list.innerHTML += `
            <div class="notif-item ${n.isRead ? '' : 'notif-unread'}" onclick="acknowledgeNotification('${n._id}')">
                <div class="notif-icon" style="background:${meta.bg}; color:${meta.color};"><i class="fa-solid ${meta.icon}"></i></div>
                <div class="notif-body">
                    <div class="notif-title">${n.title}</div>
                    <div class="notif-msg">${n.message}</div>
                    <div class="notif-meta">
                        ${n.right ? `<span class="notif-chip">${n.right}</span>` : ''}
                        ${n.dept ? `<span class="notif-chip">${n.dept}</span>` : ''}
                        <span>${new Date(n.createdAt).toLocaleString()}</span>
                    </div>
                </div>
                ${n.isRead ? '' : '<span class="notif-dot"></span>'}
            </div>`;
    });
}

function toggleNotifDropdown() {
    const dropdown = document.getElementById('notifDropdown');
    if (!dropdown) return;
    const open = dropdown.style.display !== 'none' && dropdown.style.display !== '';
    dropdown.style.display = open ? 'none' : 'flex';
}

/** PUT /api/v1/notifications/:id/read - reading an alert clears its badge. */
async function acknowledgeNotification(notificationId) {
    if (!notificationId) return;
    try {
        await apiCall(`${API_ENDPOINTS.notifications}/${encodeURIComponent(notificationId)}/read`, 'PUT', {});
        const n = systemNotifications.find(x => String(x._id) === String(notificationId));
        if (n) n.isRead = true;
        renderNotifications();
    } catch (error) {
        console.warn('[Arsal ERP][API] Could not acknowledge notification:', error.message);
    }
}

async function acknowledgeAllNotifications() {
    try {
        await apiCall(`${API_ENDPOINTS.notifications}/read-all`, 'PUT', {});
        systemNotifications.forEach(n => { if (n) n.isRead = true; });
        renderNotifications();
    } catch (error) {
        notifyApiFailure('Acknowledging notifications', error);
    }
}

// ===========================================================================
// DEPARTMENT OPERATIONAL LOGS (Maintenance / Production / Lab)
// ===========================================================================

/**
 * Written automatically by the requisition-issue transaction, so the store
 * ledger and each department's operation history always agree. This renderer
 * is read-only history - there is deliberately no "add own log entry" form.
 */
function renderDeptLogs() {
    const tbody = document.getElementById('deptLogTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!systemDeptLogs.filter(Boolean).length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:12px;">
            No operational entries yet. They are written automatically when Store issues material to a department (see requisitions).
        </td></tr>`;
        return;
    }

    const catBadge = (cat) => cat === 'maintenance' ? 'badge-orange'
        : cat === 'production' ? 'badge-blue' : 'badge-tag';

    systemDeptLogs.filter(Boolean).forEach(log => {
        tbody.innerHTML += `<tr>
            <td><strong>${log.id}</strong></td>
            <td>${new Date(log.createdAt).toLocaleString()}</td>
            <td><span class="badge-tag badge-purple">${log.dept}</span></td>
            <td><span class="badge-tag ${catBadge(log.category)}">${log.category}</span></td>
            <td>${log.sourceRequisition ? `REQ ${log.sourceRequisition}` : '-'}</td>
            <td><strong>[${log.itemCode}]</strong> ${log.itemName}</td>
            <td><strong>${log.qty}</strong></td>
            <td>${log.action}<br><small style="color:#64748b;">by ${log.issuedBy}</small></td>
        </tr>`;
    });
}