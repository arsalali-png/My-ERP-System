/* ==========================================================================
 * ARSAL ERP SYSTEM - store.js (IN-MEMORY STATE CACHE)
 * --------------------------------------------------------------------------
 * A mirror of the backend, never the source of truth. These arrays start EMPTY
 * on purpose: the UI must never show sample rows that do not exist in MongoDB.
 * Demo data is seeded by the server (utils/seed.js), not by the browser.
 *
 * Controllers never touch these arrays directly. They go through the exported
 * accessors, which:
 *   - copy on read (get / find helpers hand out safe views),
 *   - guarantee the arrays stay plain arrays (defensive normalisation),
 *   - funnel every mutation through one small, auditable set of functions.
 *
 * Bootstrap hydration (loadAll / ensureLoaded) also lives here because state
 * management is this module's job; api.js stays purely transport-level.
 * ========================================================================== */

import { API_ENDPOINTS, fetchCollection, normalizeNamedRecord, notifyInfo } from './api.js';

// --------------------------------------------------------------------------
// 1. THE CACHE
// --------------------------------------------------------------------------
const state = {
    companies: [],
    departments: [],
    users: [],
    inventory: [],
    requisitions: [],
    gateEntries: [],
    gateOutward: [],
    // Procurement POs (create / approve / receive lifecycle)
    purchaseOrders: [],
    // QC checkpoint: the gate -> store work queue + inspection ledger
    qcTasks: [],
    qcInspections: [],
    invoices: [],
    crm: [],
    hr: [],
    // Sales & Orders - customer master + sales orders (dispatch deducts stock,
    // books a revenue invoice; both feed the payroll/BI engines via the store).
    customers: [],
    salesOrders: [],
    // Production & Manufacturing - Bill of Materials + production orders.
    boms: [],
    productionOrders: [],
    // Daily attendance + leave requests are fetched live by
    // attendanceController.js (routes/attendanceRoutes.js) - no boot cache.
    // Both feed the payroll deduction engine on the server.
    // Finance & Accounts - expense records for bank ledger.
    expenses: [],
    // Internal requisition workflow (Lab <-> Store), granular RBAC demo.
    labRequisitions: [],
    // MATCO Stage 1: Lab Purchase Demand workflow (raise -> approve -> order).
    purchaseDemands: [],
    // Corn procurement / weighbridge workflow (Starch Division) tokens.
    cornTokens: [],
    // Live warehouse storage units (Silo 1 / Silo 2 / Platform / Stack-n).
    warehouseStorage: [],
    // Corn lots (batches) in FIFO order for issuance + traceability.
    cornLots: [],
    // Supplier quality scorecard rows (risk rating + performance metrics).
    supplierScorecards: [],
    // Supplier rate agreements (3-Way Match leg 1: PKR per Maund / Ton).
    cornRateAgreements: [],
    // Interconnected-module caches (deep departmental integration):
    notifications: [],   // cross-department alert feed (bell icon)
    payrollRuns: [],     // HR payroll runs + their finance vouchers
    deptLogs: []         // Maintenance / Production operational logs
};

const VALID_KEYS = Object.keys(state);

// --------------------------------------------------------------------------
// 2. SAFE ACCESSORS
// --------------------------------------------------------------------------

/** Every record of a collection, as a new array (the records are shared). */
export function get(name) {
    assertCollection(name);
    return state[name].slice();
}

/** Get one record by predicate, or null. */
export function findWhere(name, predicate) {
    assertCollection(name);
    return state[name].find(predicate) || null;
}

/** How many records a collection currently holds. */
export function count(name) {
    assertCollection(name);
    return state[name].length;
}

/** Replace a whole collection with data that just arrived from the server. */
export function set(name, records) {
    assertCollection(name);
    state[name] = Array.isArray(records) ? records.slice() : [];
}

/** Append one record (the server already confirmed the write). */
export function push(name, record) {
    assertCollection(name);
    if (record !== null && record !== undefined) state[name].push(record);
    return record;
}

/** Replace the first record matching the predicate (identity/object update). */
export function replaceWhere(name, predicate, nextRecord) {
    assertCollection(name);
    const index = state[name].findIndex(predicate);
    if (index === -1) return null;
    state[name][index] = nextRecord;
    return nextRecord;
}

/** Merge fields into the first record matching the predicate (in place). */
export function patchWhere(name, predicate, changes) {
    assertCollection(name);
    const record = state[name].find(predicate);
    if (record) Object.assign(record, changes);
    return record || null;
}

/** Remove every record matching the predicate. Returns how many were removed. */
export function removeWhere(name, predicate) {
    assertCollection(name);
    const before = state[name].length;
    state[name] = state[name].filter(item => !predicate(item));
    return before - state[name].length;
}

function assertCollection(name) {
    if (!Object.prototype.hasOwnProperty.call(state, name)) {
        throw new Error(`[Arsal ERP][STORE] Unknown collection "${name}". Valid: ${VALID_KEYS.join(', ')}`);
    }
}

// Convenience shorthands for the two hottest lookups. ------------------------
export const getInventory = () => get('inventory');
export const getRequisitions = () => get('requisitions');

// --------------------------------------------------------------------------
// 3. BOOTSTRAP / SYNC HYDRATION
// --------------------------------------------------------------------------

/**
 * Fetches EVERY collection the dashboard needs and hydrates the cache.
 * Safe to call repeatedly (the "Sync & Refresh" button).
 *
 * All twenty-four collections are requested in parallel; Promise.allSettled means
 * one failing endpoint cannot stop the others from loading.
 */
export async function loadAll() {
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
            // api.getRecordKey). Coerce the numeric fields so a JSON backend
            // returning "40" behaves like the UI.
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
        fetchCollection(API_ENDPOINTS.procurement, function (po) {
            if (po) po.totalCost = Number(po.totalCost) || 0;
            return po;
        }),
        fetchCollection(API_ENDPOINTS.invoices),
        fetchCollection(API_ENDPOINTS.crm, function (lead) {
            if (lead) lead.value = Number(lead.value) || 0;
            return lead;
        }),
        fetchCollection(API_ENDPOINTS.hr),
        fetchCollection(API_ENDPOINTS.financeExpenses),
        fetchCollection(API_ENDPOINTS.labRequisitions),
        // MATCO Stage 1: the Lab purchase demand workflow list.
        fetchCollection(API_ENDPOINTS.labDemands),
        // Corn procurement / weighbridge workflow tokens (Starch Division).
        fetchCollection(API_ENDPOINTS.cornTokens),
        fetchCollection(API_ENDPOINTS.customers),
        fetchCollection(API_ENDPOINTS.salesOrders),
        fetchCollection(API_ENDPOINTS.productionBoms),
        fetchCollection(API_ENDPOINTS.productionOrders),
        // Interconnected department caches.
        fetchCollection(API_ENDPOINTS.notifications),
        fetchCollection(API_ENDPOINTS.payrollList),
        fetchCollection(API_ENDPOINTS.deptLogs),
        // QC checkpoint caches (SUPERADMIN-only endpoints; the request just
        // 403s for other roles and the cache stays empty, per allSettled).
        fetchCollection(API_ENDPOINTS.qc + '/tasks', function (task) {
            if (task) task.qty = Number(task.qty) || 0;
            return task;
        }),
        fetchCollection(API_ENDPOINTS.qc)
    ]);

    const value = function (index) {
        const outcome = results[index];
        return outcome.status === 'fulfilled' ? outcome.value : [];
    };
    const failed = results.filter(function (outcome) { return outcome.status === 'rejected'; });

    // Commit to the cache only once every request has settled.
    set('companies', value(0));
    set('departments', value(1));
    set('users', value(2));
    set('inventory', value(3));
    set('requisitions', value(4));
    set('gateEntries', value(5));
    set('gateOutward', value(6));
    set('purchaseOrders', value(7));
    set('invoices', value(8));
    set('crm', value(9));
    set('hr', value(10));
    set('expenses', value(11));
    set('labRequisitions', value(12));
    set('purchaseDemands', value(13));
    set('cornTokens', value(14));
    set('customers', value(15));
    set('salesOrders', value(16));
    set('boms', value(17));
    set('productionOrders', value(18));
    set('notifications', value(19));
    set('payrollRuns', value(20));
    set('deptLogs', value(21));
    set('qcTasks', value(22));
    set('qcInspections', value(23));

    if (failed.length) {
        console.warn(`[Arsal ERP][API] ${failed.length} collection(s) could not be loaded.`, failed);
    }
    return { failed: failed.length };
}

let isDataLoaded = false;
let dataLoadPromise = null;

/** True once at least one successful (attempt) hydration has committed. */
export function isLoaded() {
    return isDataLoaded;
}

/** Force the next ensureLoaded() to run a full round-trip (Sync button / login). */
export function invalidate() {
    isDataLoaded = false;
}

/** De-duplicates concurrent bootstrap/sync calls. */
export async function ensureLoaded() {
    if (isDataLoaded) return;
    if (!dataLoadPromise) {
        dataLoadPromise = loadAll().then(function (result) {
            isDataLoaded = true;
            return result;
        }).finally(function () { dataLoadPromise = null; });
    }
    return dataLoadPromise;
}
