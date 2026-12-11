/* ==========================================================================
 * ARSAL ERP SYSTEM - events.js (APPLICATION EVENT BUS)
 * --------------------------------------------------------------------------
 * A tiny publish/subscribe bus that keeps the ES6 modules decoupled.
 *
 * Controllers own their own module's DOM. When a state change also affects a
 * *different* module's views (e.g. a Store issued requisition also feeds the
 * reports panel and the notification bell), the controller emits an event and
 * the app shell (app.js) decides which other controllers must re-render.
 *
 * That way a controller never imports a sibling controller, so the dependency
 * graph stays a clean tree:
 *      app.js -> controllers -> { api, store, auth, events }
 * ========================================================================== */

const listeners = new Map();   // eventName -> Set<Function>

/** Subscribe. Returns an unsubscribe function. */
export function on(eventName, handler) {
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    listeners.get(eventName).add(handler);
    return function off() { listeners.get(eventName).delete(handler); };
}

/** Publish. A throwing listener never breaks the emitting controller. */
export function emit(eventName, payload = null) {
    const set = listeners.get(eventName);
    if (!set) return;
    set.forEach(handler => {
        try { handler(payload); }
        catch (error) { console.error(`[Arsal ERP][EVENTS] Listener for "${eventName}" failed.`, error); }
    });
}

/** Convenience namespace: import { events } and call events.on / events.emit. */
export const events = { on, emit };

/* Event names used across the app (documented in one place so controllers and
 * the app shell always agree on the contract). */
export const EVENTS = {
    // Auth lifecycle (auth.js -> app.js)
    AUTH_SIGNED_IN:     'auth:signed-in',       // after successful login
    AUTH_SESSION_READY: 'auth:session-ready',   // stored token validated on page load
    AUTH_LOGGED_OUT:    'auth:logged-out',      // inline before the reload

    // Data mutations (controllers -> app.js, which re-renders dependents)
    STORE_CHANGED:        'store:changed',        // any inventory write
    REQUISITIONS_CHANGED: 'requisitions:changed', // submit / issue / confirm
    GATE_CHANGED:         'gate:changed',         // inward / outward passes (payload: { scope: 'inward' | 'outward' })
    PROCUREMENTS_CHANGED: 'procurements:changed', // PO create / approve / receive (payload: { id, status, received })
    QC_CHANGED:           'qc:changed',           // QC inspection submitted (payload: { id, status, passed, rejected })
    INVOICES_CHANGED:     'invoices:changed',     // finance mutations
    CRM_CHANGED:          'crm:changed',          // CRM mutations
    HR_CHANGED:           'hr:changed',           // employee records
    PAYROLL_CHANGED:      'payroll:changed',      // payroll runs
    LOGS_CHANGED:         'logs:changed',         // department operational logs
    ATTENDANCE_CHANGED:   'attendance:changed',   // daily attendance upserted
    LEAVES_CHANGED:       'leaves:changed',       // leave filed or decision made
    SALES_CHANGED:        'sales:changed',        // sales order dispatched / stock deducted
    USER_CHANGED:         'user:changed',         // user account created / updated / deleted
    PRODUCTION_CHANGED:   'production:changed',   // production order completed / stock consumed
    EXPENSES_CHANGED:     'expenses:changed',     // expense added / updated / deleted
    LAB_REQUISITION_CHANGED: 'lab-requisition:changed', // internal requisition workflow step
    PURCHASE_DEMAND_CHANGED: 'purchase-demand:changed', // Matco Stage 1: demand raised / approved / ordered
    CORN_TOKEN_CHANGED: 'corn-token:changed',           // Corn procurement / weighbridge workflow step
    NOTIFICATIONS_REFRESH:'notifications:refresh' // ask the bell to poll now
};
