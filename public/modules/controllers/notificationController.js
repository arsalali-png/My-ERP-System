/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/notificationController.js
 * --------------------------------------------------------------------------
 * Owns the cross-department notification bell (top bar of index.html):
 *
 *   - 30 s polling of GET /notifications (right/dept fan-out is applied
 *     SERVER-side under the user's token; the bell only renders the result),
 *   - the dropdown UI + RBAC-filtered feed rendering,
 *   - single/all read acknowledgments (PUT /:id/read, PUT /read-all).
 *
 * Any module whose transaction generates alerts asks the bell (via the
 * NOTIFICATIONS_REFRESH event, wired in app.js) so an alert never lags
 * behind a state change. The bell renders only its own DOM and touches no
 * other module's data, so acknowledge() re-renders itself directly.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';

let notificationPollHandle = null;

/**
 * Notification ids already seen in this browser session. The FIRST load only
 * primes this set (no toasts - otherwise every login would replay the whole
 * backlog); afterwards every NEW unread alert pops a toast. This is what
 * delivers cross-department popups: QC clearance toasts for the Gatekeeper
 * and the Store Manager, "Lab has accepted the issued items" for Ali, etc.
 */
const seenNotificationIds = new Set();
let notificationSeenPrimed = false;

// ===========================================================================
// AWARENESS FEED HELPERS
// ===========================================================================

/** The signed-in user's feed (already RBAC-filtered by the server). */
function myNotifications() {
    return store.get('notifications').filter(Boolean);
}

function unreadNotificationCount() {
    return myNotifications().filter(n => !n.isRead).length;
}

/** Badge colour per alert type. */
function notificationIcon(type) {
    const map = {
        'PAYMENT_PENDING':  { icon: 'fa-money-check-dollar', color: '#d97706', bg: '#fffbeb' },
        'PAYROLL_PAYABLE':  { icon: 'fa-users-gear',         color: '#0f766e', bg: '#f0fdfa' },
        'SALES_INVOICE':    { icon: 'fa-file-invoice-dollar',color: '#1d4ed8', bg: '#eff6ff' },
        'DISPATCH_PENDING': { icon: 'fa-truck-fast',         color: '#c2410c', bg: '#fff7ed' },
        'MATERIAL_ISSUED':  { icon: 'fa-box-open',           color: '#15803d', bg: '#f0fdf4' },
        'MATERIAL_REQUEST': { icon: 'fa-clipboard-list',     color: '#7c3aed', bg: '#faf5ff' },
        'GATE_BULK_ARRIVAL':{ icon: 'fa-truck-ramp-box',     color: '#0d9488', bg: '#f0fdfa' },
        'BULK_ARRIVAL':     { icon: 'fa-truck-ramp-box',     color: '#0d9488', bg: '#f0fdfa' }
    };
    return map[type] || { icon: 'fa-bell', color: '#475569', bg: '#f8fafc' };
}

// ===========================================================================
// POLLING LIFECYCLE (started by launchDashboard, stopped by logout)
// ===========================================================================

export function startNotificationPolling() {
    if (notificationPollHandle) clearInterval(notificationPollHandle);
    notificationPollHandle = setInterval(refreshNotifications, 30000);
}

export function stopNotificationPolling() {
    if (notificationPollHandle) clearInterval(notificationPollHandle);
    notificationPollHandle = null;
    // Reset the seen-set so the next login primes fresh (and never replays
    // this account's backlog as toasts).
    seenNotificationIds.clear();
    notificationSeenPrimed = false;
}

/**
 * Quiet background refresh of the notification feed. Called every 30 s and
 * after every interconnected action (stock acceptance, issuance, close-won,
 * payroll) so an alert never lags a state change. A failed poll must never
 * disrupt the user's current work.
 */
export async function refreshNotifications() {
    if (!getCurrentUser()) return;
    try {
        const payload = await apiCall(API_ENDPOINTS.notifications, 'GET');
        const records = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        const fresh = records.filter(Boolean);

        // Cross-user toasts: pop one for every NEW unread alert since the
        // last poll. The very first load only primes the seen-set so the
        // existing backlog is never replayed as toasts.
        const arrivals = fresh.filter(n => !n.isRead && !seenNotificationIds.has(n._id));
        if (notificationSeenPrimed) {
            arrivals.slice(0, 5).forEach(n => {
                window.showToast?.(n.title, n.message, 'info');
            });
        }
        fresh.forEach(n => seenNotificationIds.add(n._id));
        notificationSeenPrimed = true;

        // GATE ARRIVAL LIVE SYNC: a bulk-arrival alert reaching this session
        // means a truck is waiting - reload the corn tokens so the Sample
        // Man's banner + "Pending Gate Samples" queue update without any
        // manual refresh.
        if (arrivals.some(n => n.type === 'GATE_BULK_ARRIVAL' || n.type === 'BULK_ARRIVAL')) {
            emit(EVENTS.CORN_TOKEN_CHANGED, { reason: 'gate-arrival-notification' });
        }

        store.set('notifications', fresh);
        renderNotifications();
    } catch (error) {
        console.warn('[Arsal ERP][API] Notification poll failed:', error.message);
    }
}

// ===========================================================================
// DROPDOWN UI
// ===========================================================================

export function renderNotifications() {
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

export function toggleNotifDropdown() {
    const dropdown = document.getElementById('notifDropdown');
    if (!dropdown) return;
    const open = dropdown.style.display !== 'none' && dropdown.style.display !== '';
    dropdown.style.display = open ? 'none' : 'flex';
}

/** PUT /api/v1/notifications/:id/read - reading an alert clears its badge. */
export async function acknowledgeNotification(notificationId) {
    if (!notificationId) return;
    try {
        await apiCall(`${API_ENDPOINTS.notifications}/${encodeURIComponent(notificationId)}/read`, 'PUT', {});
        store.patchWhere('notifications', x => String(x._id) === String(notificationId), { isRead: true });
        renderNotifications();
    } catch (error) {
        console.warn('[Arsal ERP][API] Could not acknowledge notification:', error.message);
    }
}

/** PUT /api/v1/notifications/read-all */
export async function acknowledgeAllNotifications() {
    try {
        await apiCall(`${API_ENDPOINTS.notifications}/read-all`, 'PUT', {});
        store.get('notifications').forEach(n => { if (n) n.isRead = true; });
        renderNotifications();
    } catch (error) {
        notifyApiFailure('Acknowledging notifications', error);
    }
}
