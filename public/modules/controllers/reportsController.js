/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/reportsController.js
 * --------------------------------------------------------------------------
 * Owns the "Department Reports & Analytics" module (view #4) and the
 * department operational-log renderer that lives inside the inventory view:
 *
 *   - Server-paginated activity feed: MongoDB $unionWith + $facet gives the
 *     summary cards, the total count and ONE page of rows per round-trip.
 *   - Prev/Next pagination bar (injected in JS so index.html stays untouched).
 *   - Request-id guard: a slow response can never overwrite a newer one.
 *   - renderDeptLogs(): read-only history written automatically by the
 *     requisition-issue transaction.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS } from '../api.js';
import { hasStoreAccess } from '../auth.js';
import * as store from '../store.js';

// Guards against a slow response overwriting a newer one.
let reportRequestId = 0;

/** Last page rendered, so the Prev/Next buttons know where they are. */
let reportCurrentPage = 1;
/** Page size requested from the API. */
let reportPageSize = 25;

// ===========================================================================
// PAGINATION BAR
// ===========================================================================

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

// ===========================================================================
// ACTIVITY FEED
// ===========================================================================

/**
 * Loads one page of the activity feed.
 * @param {number} [page=1] 1-based page number. Changing the department filter
 *                           should always pass 1 (or call resetReportsPage()).
 */
export async function renderDepartmentReports(page = 1) {
    // STORE ISOLATION: sessions with no store-relevant right (e.g. sampleman)
    // never fetch the department feed (the backend 403s it) and render nothing.
    if (!hasStoreAccess()) return;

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
export function resetReportsPage() {
    reportCurrentPage = 1;
    return renderDepartmentReports(1);
}

/** Where the feed currently is (used by the shell to re-render in place). */
export function getCurrentReportPage() {
    return reportCurrentPage;
}

// ===========================================================================
// DEPARTMENT OPERATIONAL LOGS (Maintenance / Production / Lab)
// ===========================================================================

/**
 * Written automatically by the requisition-issue transaction, so the store
 * ledger and each department's operation history always agree. Read-only
 * history - there is deliberately no "add own log entry" form.
 */
export function renderDeptLogs() {
    const tbody = document.getElementById('deptLogTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const logs = store.get('deptLogs').filter(Boolean);

    if (!logs.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:12px;">
            No operational entries yet. They are written automatically when Store issues material to a department (see requisitions).
        </td></tr>`;
        return;
    }

    const catBadge = (cat) => cat === 'maintenance' ? 'badge-orange'
        : cat === 'production' ? 'badge-blue' : 'badge-tag';

    logs.forEach(log => {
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
