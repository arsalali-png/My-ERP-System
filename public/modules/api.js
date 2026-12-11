/* ==========================================================================
 * ARSAL ERP SYSTEM - api.js (HTTP DATA ACCESS LAYER)
 * --------------------------------------------------------------------------
 * This module is the ONLY place in the front-end that talks to the persistence
 * layer (the database). Controllers and views operate on the in-memory state
 * cache managed by store.js - never directly on fetch().
 *
 * Responsibilities:
 *   1. API configuration (base URL, timeout, credentials).
 *   2. The endpoint map (API_ENDPOINTS).
 *   3. One normalised fetch wrapper (apiCall) with abort/timeout handling.
 *   4. Auth-token storage for the transport layer (the session logic itself
 *      lives in auth.js).
 *   5. Envelope normalisation + record identity helpers for REST addressing.
 *
 * MIGRATION NOTES (v1 localStorage -> v2 REST API)
 * -------------------------------------------------
 *  * Writes follow a strict "server-first" strategy:
 *        1. build the payload from the form
 *        2. await the HTTP response
 *        3. commit the change into the store cache (store.js)
 *        4. re-render the affected views (controllers)
 *    If step 2 fails the cache is never touched, so the UI can never display a
 *    change that the database rejected.
 *  * There is NO offline mock adapter. A missing route or an unreachable
 *    server surfaces as a real error instead of sample data.
 * ========================================================================== */

// --------------------------------------------------------------------------
// 1. API CONFIGURATION
// --------------------------------------------------------------------------
export const API_CONFIG = {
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

    // Set to true to log every request in the browser console.
    LOG_REQUESTS: false
};

// --------------------------------------------------------------------------
// 2. ENDPOINT MAP - plug your real routes in here
// --------------------------------------------------------------------------
export const API_ENDPOINTS = {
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
    procurement:  `${API_CONFIG.BASE_URL}/procurement`,    // GET, POST; PUT /procurement/:id/approve, /:id/receive
    // --- Procurement Command Center (4-tier department hierarchy) ---
    procVendors:  `${API_CONFIG.BASE_URL}/procurement/vendors`,               // GET, POST; PUT /:id/status
    procRates:    `${API_CONFIG.BASE_URL}/procurement/commodity-rates`,       // GET, POST (lock); GET /active
    procCS:       `${API_CONFIG.BASE_URL}/procurement/comparative-statements`,// GET, POST; PUT /:id/approve, /:id/reject
    procOrders:   `${API_CONFIG.BASE_URL}/procurement/orders`,                // GET, POST; PUT /:id/approve-head|approve-superadmin|reject
    procGrn:      `${API_CONFIG.BASE_URL}/procurement/grn-readiness`,         // GET; PUT /:id/verify
procDemands:  `${API_CONFIG.BASE_URL}/procurement/demands`,               // GET all Lab + Store demands
storeDemands: `${API_CONFIG.BASE_URL}/inventory/demands`,                 // GET, POST Store purchase demands
    gatePoOptions:`${API_CONFIG.BASE_URL}/gate-entries/po-options`,           // GET active POs + ordered/received/remaining
    qc:           `${API_CONFIG.BASE_URL}/qc`,             // GET, GET /qc/tasks; PUT /qc/:id/inspect
    invoices:     `${API_CONFIG.BASE_URL}/invoices`,       // GET, POST
    crm:          `${API_CONFIG.BASE_URL}/crm/leads`,      // GET, POST, PUT; PUT /:id/close-won
    // --- HR employees + payroll ---
    hr:           `${API_CONFIG.BASE_URL}/hr/employees`,    // GET, POST, PUT /:id
    payrollList:  `${API_CONFIG.BASE_URL}/hr/payroll`,      // GET  (hr or accounts)
    payrollRun:   `${API_CONFIG.BASE_URL}/hr/payroll/process`, // POST { period } -> { run, invoice }
    // --- Part 3: Loans & Automated Payroll ---
    employeeLoans:   `${API_CONFIG.BASE_URL}/employee-loans`,
    payrollGenerate: `${API_CONFIG.BASE_URL}/hr/payroll/generate`,
    payrollRuns:     `${API_CONFIG.BASE_URL}/hr/payroll/runs`,
    myPayslips:     `${API_CONFIG.BASE_URL}/hr/payroll/my-payslips`,
    myLoans:        `${API_CONFIG.BASE_URL}/employee-loans/my`,     // GET - the logged-in user's loans & advances
    // --- Part 4: Disciplinary Warnings & Exit Clearance ---
    disciplinary:        `${API_CONFIG.BASE_URL}/disciplinary`,
    disciplinaryExit:    `${API_CONFIG.BASE_URL}/disciplinary/exit-clearances/pending`,
    // Security & Gate Pass Management
    security:               `${API_CONFIG.BASE_URL}/security`,
    securityVisitors:       `${API_CONFIG.BASE_URL}/security/visitors`,
    securityVisitorsInside: `${API_CONFIG.BASE_URL}/security/visitors/inside`,
    securityContractors:    `${API_CONFIG.BASE_URL}/security/contractors`,
    securityBlacklist:      `${API_CONFIG.BASE_URL}/security/blacklist`,
    securitySummary:        `${API_CONFIG.BASE_URL}/security/summary`,
    securityPendingInductions:   `${API_CONFIG.BASE_URL}/security/contractors/pending-inductions`,
    securityContractorAttendance: `${API_CONFIG.BASE_URL}/security/contractors/attendance`,
    securityPatrols:       `${API_CONFIG.BASE_URL}/security/patrols`,
    // Export & International Trade
    export:          `${API_CONFIG.BASE_URL}/export`,
    exportBuyers:    `${API_CONFIG.BASE_URL}/export/buyers`,
    exportShipments: `${API_CONFIG.BASE_URL}/export/shipments`,
    exportSummary:   `${API_CONFIG.BASE_URL}/export/summary`,
    exportStuffingQueue: `${API_CONFIG.BASE_URL}/export/shipments/stuffing-queue`,
    exportGateQueue: `${API_CONFIG.BASE_URL}/export/shipments/gate-queue`,
    exportRealizationQueue: `${API_CONFIG.BASE_URL}/export/shipments/realization-queue`,
    // R&D & Customer CAPA
    rndTrials: `${API_CONFIG.BASE_URL}/rnd/trials`,
    rndCapa:   `${API_CONFIG.BASE_URL}/rnd/capa`,
    rndSummary: `${API_CONFIG.BASE_URL}/rnd/summary`,

    // --- Employee Attendance, Shift & Leave Management ---
    attendance:          `${API_CONFIG.BASE_URL}/attendance`,          // GET /me; POST /check-in, /check-out
    attendanceLeaves:    `${API_CONFIG.BASE_URL}/attendance/leaves`,   // GET (hr), POST (any), PUT /:id/decision (hr)
    attendanceRegister:  `${API_CONFIG.BASE_URL}/attendance/register`, // GET/PUT (hr) - Plant Attendance Master Sheet
    attendancePayroll:   `${API_CONFIG.BASE_URL}/attendance/payroll-summary`, // GET (hr/accounts) - monthly summary
    customers:    `${API_CONFIG.BASE_URL}/sales/customers`, // GET, POST
    salesOrders:  `${API_CONFIG.BASE_URL}/sales/orders`,   // GET, POST; PUT /:id/dispatch
    productionBoms:  `${API_CONFIG.BASE_URL}/production/boms`,  // GET, POST
    productionOrders: `${API_CONFIG.BASE_URL}/production/orders`, // GET, POST; PUT /:id/complete
    notifications:`${API_CONFIG.BASE_URL}/notifications`,  // GET; PUT /:id/read; PUT /read-all
    deptLogs:     `${API_CONFIG.BASE_URL}/logs`,           // GET (department operational logs)

    // --- finance (expenses + ledger) ---
    financeExpenses: `${API_CONFIG.BASE_URL}/finance/expenses`, // GET, POST, PUT /:id, DELETE /:id
    financeLedger:   `${API_CONFIG.BASE_URL}/finance/ledger`,   // GET bank ledger aggregation
    financeCornPay:  `${API_CONFIG.BASE_URL}/finance/corn-payments`, // 3-Way Match: GET queue; POST /:token/approve
    cornRates:       `${API_CONFIG.BASE_URL}/corn/rate-agreements`, // Supplier rate agreements: GET; PUT /:supplierName

    // --- lab department portal + internal requisition workflow ---
    lab:             `${API_CONFIG.BASE_URL}/lab`,                  // GET /lab/inventory, /lab/production
    labRequisitions: `${API_CONFIG.BASE_URL}/lab/requisitions`,     // GET, POST; PUT /:id/approve, /:id/issue, /:id/receive
    labDemands:      `${API_CONFIG.BASE_URL}/lab/demands`,          // Matco Stage 1: GET, POST; PUT /:id/approve, /:id/order
    cornTokens:      `${API_CONFIG.BASE_URL}/corn/tokens`,          // Corn procurement: GET, POST; PUT /:id/... workflow
    cornStorage:     `${API_CONFIG.BASE_URL}/corn/storage`,         // Warehouse storage units + live capacity gauges
    cornLots:        `${API_CONFIG.BASE_URL}/corn/lots`,            // Corn lots: GET (FIFO ledger); POST /issue; GET /lookup/:id
    cornScorecard:   `${API_CONFIG.BASE_URL}/corn/supplier-scorecard`, // Supplier Quality Scorecard: GET; PUT /suppliers/:name/status

    // --- Employee Master & Directory (HR & Payroll Part 1) ---
    employeeProfiles: `${API_CONFIG.BASE_URL}/employee-profiles`,     // GET, POST; PUT /:id; GET /expiring

    // --- Automated WhatsApp / Email Alert Engine & Mobile QR Scanner ---
    scannerResolve:      `${API_CONFIG.BASE_URL}/scanner/resolve`,        // POST { code } -> { type, document, actions }
    scannerAlerts:        `${API_CONFIG.BASE_URL}/scanner/alerts`,         // GET; PUT /:id/retry; POST /test
    scannerSummary:       `${API_CONFIG.BASE_URL}/scanner/alerts/summary`,// GET
    scannerGatewayConfig: `${API_CONFIG.BASE_URL}/scanner/gateway-config`,// GET; PUT

    // --- analytics (aggregated in MongoDB, not in the browser) ---
    storeSummary: `${API_CONFIG.BASE_URL}/analytics/store-summary`,
    reports:      `${API_CONFIG.BASE_URL}/analytics/reports`,
    biDashboard:  `${API_CONFIG.BASE_URL}/analytics/bi-dashboard`
};

// --------------------------------------------------------------------------
// 3. CENTRALISED HTTP UTILITY
//    Single entry point for every network call in the application.
//    Usage: await apiCall(API_ENDPOINTS.inventory, 'POST', payload)
// --------------------------------------------------------------------------

/** Normalised transport-level error thrown by apiCall(). */
export class ApiError extends Error {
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

export function buildRequestUrl(endpoint) {
    const raw = String(endpoint === undefined || endpoint === null ? '' : endpoint).trim();
    if (/^https?:\/\//i.test(raw)) return raw;                 // absolute URL wins
    if (raw.startsWith('/')) return raw;                        // already a server path
    const base = String(API_CONFIG.BASE_URL || '').replace(/\/+$/, '');
    const path = raw.replace(/^\/+/, '');
    return base ? `${base}/${path}` : `/${path}`;
}

/* --- Bearer-token storage. Owned here because apiCall() attaches it to every
       outbound request; auth.js only *sets* and *clears* it during login. --- */

export function getApiToken() {
    try { return sessionStorage.getItem(API_CONFIG.TOKEN_STORAGE_KEY); }
    catch (error) { console.warn('[Arsal ERP][API] Token storage unavailable.', error); return null; }
}

export function setApiToken(token) {
    try {
        if (token) sessionStorage.setItem(API_CONFIG.TOKEN_STORAGE_KEY, token);
        else sessionStorage.removeItem(API_CONFIG.TOKEN_STORAGE_KEY);
    } catch (error) {
        console.warn('[Arsal ERP][API] Could not persist the auth token.', error);
    }
}

/** Removes the stored JWT (sign-out, or after a rejected token). */
export function clearApiToken() {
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
    // Structured validation failures (e.g. {"message":"Validation failed.",
    // "errors":["username is required."]}): show the SPECIFIC field problems,
    // not just the generic wrapper sentence.
    if (Array.isArray(payload.errors) && payload.errors.length) {
        const specifics = payload.errors.map(e => (e && e.message) ? e.message : String(e)).join('; ');
        const base = payload.message || payload.error || '';
        return base && base !== 'Validation failed.'
            ? `${base} ${specifics}`
            : specifics;
    }
    return payload.message || payload.error || fallbackMessage;
}

/**
 * Perform a single REST call.
 *
 * AUTHENTICATION: the JWT stored by setApiToken() is attached automatically as
 * "Authorization: Bearer <token>" to every outbound request. Callers never deal
 * with headers.
 *
 * @param {string} endpoint  Absolute path or URL (usually from API_ENDPOINTS).
 * @param {string} [method]  HTTP verb - GET, POST, PUT, PATCH or DELETE.
 * @param {*} [data]         JSON body (ignored for GET).
 * @param {object} [options] { headers, timeout, credentials }.
 * @returns {Promise<*>}    Parsed JSON payload returned by the backend.
 * @throws  {ApiError}      Normalised error (TIMEOUT / NETWORK_ERROR / HTTP_ERROR).
 */
export async function apiCall(endpoint, method = 'GET', data = null, options = {}) {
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
export function extractCollectionPayload(payload) {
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
export function normalizeNamedRecord(record) {
    if (record === null || record === undefined) return '';
    if (typeof record === 'string') return record;
    if (typeof record === 'object') return String(record.name || record.title || record.company || record.department || record.label || '');
    return String(record);
}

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
export async function fetchCollection(endpoint, normalizer) {
    try {
        const payload = await apiCall(endpoint, 'GET');
        const records = extractCollectionPayload(payload).slice(); // copy, not reference
        return typeof normalizer === 'function' ? records.map(normalizer) : records;

    } catch (error) {
        console.error(`[Arsal ERP][API] Failed to load ${endpoint}:`, error.message, error.code ? `(${error.code})` : '');
        return [];
    }
}

// --------------------------------------------------------------------------
// 5. USER-FACING NOTIFICATIONS (reuses the generic failure alert)
// --------------------------------------------------------------------------

export function notifyInfo(message) {
    console.info('[Arsal ERP] ' + message);
}

/**
 * Single place where a failed request becomes a user-visible message.
 * Every write handler funnels its catch block through this function so the app
 * never crashes and never shows unsaved data.
 */
export function notifyApiFailure(actionLabel, error) {
    const reason = (error && error.message) ? error.message : 'Unexpected error.';
    // The technical code (HTTP status / TIMEOUT / NETWORK_ERROR) stays in the
    // console for developers and is not shown to the user.
    console.warn(`[Arsal ERP][API] ${actionLabel} failed.`, error || '');
    alert(`${actionLabel} failed: ${reason}\n\nNo changes were saved - please try again.`);
}

// --------------------------------------------------------------------------
// 6. RECORD IDENTITY (for single-record PUT/DELETE URLs)
// --------------------------------------------------------------------------

/**
 * Identity of a record for the REST layer.
 * A natural, server-owned business key ALWAYS wins over the client-side _uid
 * helper: a strict backend (e.g. a SQL table with fixed columns) will silently
 * strip an unknown _uid field on write, and any later PUT/DELETE addressed by
 * _uid would then 404. So we always prefer a key the server already knows.
 */
export function getRecordKey(collectionKey, record) {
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
export function recordUrl(baseEndpoint, collectionKey, record) {
    const key = getRecordKey(collectionKey, record);
    if (!key) throw new ApiError('Cannot build a request URL for a record without an identifier.', { code: 'NO_IDENTIFIER' });
    return `${baseEndpoint}/${encodeURIComponent(key)}`;
}
