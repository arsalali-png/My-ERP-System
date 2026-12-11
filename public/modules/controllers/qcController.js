/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/qcController.js
 * --------------------------------------------------------------------------
 * Owns the "Quality Control" module (its view in index.html) - the inspection
 * checkpoint BETWEEN Gate Inward Logistics and the Main Store:
 *
 *   - The QC work queue (GET /api/v1/qc/tasks): inbound gate passes still in
 *     "Pending Store Acceptance", i.e. material held between gate and store.
 *   - Inline inspection form: the QC officer enters passedQty + remarks and
 *     submits ONE call
 *       PUT /api/v1/qc/:id/inspect   (id = inspection number OR gate pass id)
 *     which on the server is ONE atomic transaction: inspection record +
 *     merge of the PASSED quantity into Inventory + gate pass flipped to
 *     "QC Checked / Store Accepted" + pro-rated vendor invoice into Finance
 *     (only what passed is invoiced) + a gate-team return alert on rejects.
 *   - The inspection ledger (GET /api/v1/qc) with outcome badges.
 *
 * WRITE ACCESS: SUPERADMIN only (mirrors requireSuperAdmin on the backend
 * router). app.js hides the module for everyone else and switchTab() refuses
 * console-level entry, so this guard is the third belt under those two.
 *
 * After a commit the returned documents are merged into every cache the
 * transaction touched (gate pass, stock item, task queue, inspection ledger)
 * and QC_CHANGED + module events fan the re-renders out through the bus -
 * controllers never import siblings; app.js decides who re-renders.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { getCurrentUser } from '../auth.js';
import { renderHeadApprovalQueue } from './inventoryController.js';
import { emit, EVENTS } from '../events.js';
import { exportToExcel, htmlTableToData } from '../../js/utils/reportGenerator.js';

// ---------------------------------------------------------------------------
// RBAC  (mirrors requireSuperAdmin on the backend router)
// ---------------------------------------------------------------------------

/** Silent check for renderer decisions - other users should see nothing here. */
function canEditQc() {
    const user = getCurrentUser();
    return !!user && user.role === 'SUPERADMIN';
}

/** Loud check for user-initiated actions - mirrors the backend 403 path. */
function guardQcRights(actionLabel) {
    if (!getCurrentUser()) {
        alert('SECURITY ALERT: You must be logged in to perform this action.');
        return false;
    }
    if (!canEditQc()) {
        console.warn(`[Arsal ERP][SECURITY] BLOCKED "${actionLabel}" - requires SUPERADMIN.`);
        alert('SECURITY ALERT: Unauthorized Access! Only Super Admins can operate the Quality Control module.');
        return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// INLINE INSPECTION FORM (draft tied to the selected queue task)
// ---------------------------------------------------------------------------

/** The gate pass currently loaded into the inspection form (null = closed). */
let selectedTaskId = null;

/**
 * The reject-reason breakdown being composed for the open inspection (each
 * entry { reason, qty }). Committed only on submit - the derived rejected
 * quantity at submit time is the ceiling the rows must meet exactly.
 */
let draftRejects = [];

/** Normalized queue view: every pass still awaiting inspection, newest first. */
function qcTaskList() {
    return store.get('qcTasks')
        .filter(Boolean)
        .filter(task => task.status === 'Pending Store Acceptance')
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/** "Reject Reason +" button - validates one row into the draft breakdown. */
export function addQcRejectReason() {
    if (!guardQcRights('Composing a reject reason')) return;

    const reasonEl = document.getElementById('qcRejectReason');
    const qtyEl = document.getElementById('qcRejectQty');
    if (!reasonEl || !qtyEl) return;

    const reason = reasonEl.value.trim().slice(0, 160);
    const qty = Math.round((Number(qtyEl.value) || 0) * 100) / 100;

    if (!reason) { alert('Describe the rejection reason before adding the row.'); return; }
    if (qty <= 0) { alert('Reason quantity must be greater than zero.'); return; }

    draftRejects.push({ reason, qty });

    // Clear the inputs for the next row.
    reasonEl.value = '';
    qtyEl.value = '';
    renderRejectDraft();
    updateQcPreview();
}

/** "x" button on a composed reject-reason row. */
export function removeQcRejectReason(index) {
    if (!guardQcRights('Removing a reject reason')) return;
    draftRejects.splice(index, 1);
    renderRejectDraft();
    updateQcPreview();
}

/** Renders the drafted breakdown rows (the consistency line is updateQcPreview's job). */
function renderRejectDraft() {
    const tbody = document.getElementById('qcRejectRows');
    if (!tbody) return;

    tbody.innerHTML = '';
    if (!draftRejects.length) {
        tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color:#94a3b8; padding:6px;">
            No reasons recorded yet. A fully-explained breakdown is what feeds the vendor-quality analytics below.
        </td></tr>`;
    } else {
        draftRejects.forEach((row, index) => {
            tbody.innerHTML += `
                <tr>
                    <td style="font-size:12px;"><span style="color:#b91c1c;">${row.reason}</span></td>
                    <td style="font-size:12px;"><strong>${row.qty}</strong></td>
                    <td style="text-align:center;">
                        <button onclick="removeQcRejectReason(${index})" class="badge-tag badge-red" style="cursor:pointer; border:none;">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                    </td>
                </tr>`;
        });
    }
}

/** Summary of the composed reasons - the submit-time consistency check. */
function rejectDraftSummary() {
    const total = Math.round(draftRejects.reduce((s, r) => s + r.qty, 0) * 100) / 100;
    return { total, rows: draftRejects.filter(r => r.qty > 0).map(r => ({ reason: r.reason, qty: r.qty })) };
}

/** "Inspect" button on a queue row: loads that pass into the inline form. */
export function openQcForm(passId) {
    if (!guardQcRights('Opening a QC inspection')) return;

    const task = store.findWhere('qcTasks', t => String(t.id) === String(passId));
    if (!task) { alert('This gate pass is no longer queued for QC.'); renderQC(); return; }

    selectedTaskId = String(task.id);
    draftRejects = [];
    renderInspectionForm(task);

    // Keep the form in view so the officer never scrolls over a long queue.
    const panel = document.getElementById('qcInspectPanel');
    if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/** "Cancel" button on the inline form. */
export function cancelQcForm() {
    selectedTaskId = null;
    renderInspectionForm(null);
}

/** Renders all three panels (summary, queue, ledger) plus the inline form. */
export function renderQC() {
    renderQcSummary();
    renderQcQueue();
    renderInspectionLedger();
    renderQcAnalytics();
    // The Lab Head's requisition approval queue lives inside the QC portal
    // too (hidden for viewers without the 'lab_head' right).
    renderHeadApprovalQueue();
    const task = selectedTaskId
        ? store.findWhere('qcTasks', t => String(t.id) === selectedTaskId)
        : null;
    renderInspectionForm(task);
}

/**
 * Renders the inline inspection form from the selected task. `null` shows the
 * "no task selected" placeholder state.
 */
function renderInspectionForm(task) {
    const panel = document.getElementById('qcInspectPanel');
    if (!panel) return;

    if (!task) {
        selectedTaskId = null;
        panel.innerHTML = `
            <div style="text-align:center; color:#94a3b8; padding:18px 0;">
                <i class="fa-solid fa-clipboard-check" style="font-size:26px;"></i>
                <p style="margin-top:8px; font-size:13px;">
                    No gate pass selected. Open a pass from the QC work queue above to start an inspection.
                </p>
            </div>`;
        return;
    }

    panel.innerHTML = `
        <div style="border-left:4px solid #1d4ed8; padding-left:12px; margin-bottom:12px;">
            <h3 style="margin-bottom:2px;"><i class="fa-solid fa-magnifying-glass-chart"></i> Inspecting Pass <span style="color:#1d4ed8;">${task.id}</span></h3>
            <p style="font-size:12px; color:#64748b; margin:0;">
                Supplier: <strong>${task.supplier || 'Unknown'}</strong> · Item: <strong>${task.assignedCode || '-'} ${task.itemName || ''}</strong> ·
                Received: <strong>${task.qty}</strong> @ PKR ${Number(task.price).toFixed(2)}/unit
            </p>
        </div>
        <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end;">
            <div class="form-group">
                <label>Passed Qty (max ${task.qty})</label>
                <input type="number" id="qcPassedQty" class="form-input" style="width:110px; padding:8px;"
                       min="0" max="${task.qty}" step="1" value="${task.qty}" oninput="updateQcPreview()">
            </div>
            <div class="form-group">
                <label>Store Item Code (merge under)</label>
                <input type="text" id="qcAssignedCode" style="width:130px; padding:8px;"
                       value="${task.assignedCode || ''}" placeholder="e.g. BOX-01">
            </div>
            <div class="form-group">
                <label>Target Rack</label>
                <input type="text" id="qcTargetRack" style="width:120px; padding:8px;" value="Rack A-1">
            </div>
            <div class="form-group">
                <label>Target Category</label>
                <input type="text" id="qcTargetCategory" style="width:150px; padding:8px;" value="General Store">
            </div>
        </div>
        <div class="form-group" style="margin-top:10px;">
            <label>QC Remarks (recorded verbatim in the inspection ledger)</label>
            <textarea id="qcRemarks" style="width:100%; max-width:640px; padding:8px; border:1px solid var(--border-color); border-radius:6px;" rows="2"
                placeholder="e.g. 10 cartons moisture damaged - rejected and returned to supplier"></textarea>
        </div>

        <div style="margin-top:12px; border:1px dashed #fca5a5; border-radius:6px; padding:10px; background:#fef2f2;">
            <h4 style="margin-bottom:6px; color:#b91c1c;"><i class="fa-solid fa-file-circle-xmark"></i> Reject Reasons (why were units rejected?)</h4>
            <p style="font-size:11px; color:#78350f; margin-bottom:6px;">
                Optional but strongly encouraged: one row per cause ("Moisture damaged", "Packaging torn"...). Reason quantities must total exactly the rejected units - this is what feeds the vendor-quality analytics.
            </p>
            <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end;">
                <div class="form-group">
                    <label>Reason</label>
                    <input type="text" id="qcRejectReason" style="width:230px; padding:7px;" placeholder="e.g. Moisture damaged">
                </div>
                <div class="form-group">
                    <label>Units</label>
                    <input type="number" id="qcRejectQty" style="width:90px; padding:7px;" min="0" step="1">
                </div>
                <button type="button" onclick="addQcRejectReason()" class="badge-tag badge-red" style="cursor:pointer; border:none; padding:8px 14px;">
                    <i class="fa-solid fa-plus"></i> Add Reason
                </button>
            </div>
            <div style="margin-top:8px;">
                <table class="custom-table" style="max-width:560px;">
                    <thead>
                        <tr><th>Reason</th><th>Units</th><th style="text-align:center;">Remove</th></tr>
                    </thead>
                    <tbody id="qcRejectRows"></tbody>
                </table>
                <div id="qcRejectCheck" style="margin-top:4px; font-size:12px;"></div>
            </div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-top:10px;">
            <span id="qcPreviewLine" style="font-size:12px; color:#475569;"></span>
            <div style="display:flex; gap:8px;">
                <button type="button" onclick="cancelQcForm()" class="badge-tag badge-tag" style="cursor:pointer; border:none; padding:9px 16px;">
                    <i class="fa-solid fa-xmark"></i> Cancel
                </button>
                <button type="button" id="qcSubmitBtn" onclick="submitQcInspection()" class="btn-primary" style="padding:9px 20px;">
                    <i class="fa-solid fa-stamp"></i> Submit Inspection Result
                </button>
            </div>
        </div>`;

    renderRejectDraft();
    updateQcPreview();
}

/** Live read-only preview of merge/invoice/reject consequences for the officer. */
export function updateQcPreview() {
    const line = document.getElementById('qcPreviewLine');
    if (!line || !selectedTaskId) return;
    const task = store.findWhere('qcTasks', t => String(t.id) === selectedTaskId);
    if (!task) return;

    const qtyEl = document.getElementById('qcPassedQty');
    const received = Number(task.qty) || 0;
    const passed = Math.min(Math.max(Math.round(Number(qtyEl ? qtyEl.value : received) || 0), 0), received);
    const rejected = received - passed;
    const price = Number(task.price) || 0;

    const parts = [
        `<i class="fa-solid fa-arrow-right-to-bracket"></i> Store merge: <strong>${passed}</strong> unit(s)`,
        rejected > 0 ? `<i class="fa-solid fa-hand"></i> Rejected: <strong>${rejected}</strong> (gate team will be alerted)` : '',
        price > 0 && passed > 0
            ? `<i class="fa-solid fa-file-invoice-dollar"></i> Vendor invoice: <strong>PKR ${(passed * price).toFixed(2)}</strong> (${passed} x ${price})`
            : (passed === 0 ? '<span style="color:#b45309;">No invoice - nothing accepted</span>' : '')
    ].filter(Boolean);

    line.innerHTML = parts.join(' &nbsp;·&nbsp; ');

    // Reject-breakdown consistency: drafted reasons must total exactly what
    // will be rejected when the officer presses submit.
    const check = document.getElementById('qcRejectCheck');
    if (check) {
        const { total } = rejectDraftSummary();
        if (rejected === 0) {
            check.innerHTML = draftRejects.length
                ? '<span style="color:#b45309;"><i class="fa-solid fa-triangle-exclamation"></i> No units are rejected - the drafted reasons will NOT be recorded.</span>'
                : '<span style="color:#15803d;"><i class="fa-solid fa-circle-check"></i> Nothing rejected - no reason breakdown needed.</span>';
        } else if (total === rejected) {
            check.innerHTML = `<span style="color:#15803d;"><i class="fa-solid fa-circle-check"></i> Reasons total ${total} of ${rejected} rejected unit(s) - consistent.</span>`;
        } else if (total < rejected) {
            check.innerHTML = `<span style="color:#b45309;"><i class="fa-solid fa-triangle-exclamation"></i> Reasons explain ${total} of ${rejected} rejected unit(s) - the unexplained remainder is stored as "Unspecified".</span>`;
        } else {
            check.innerHTML = `<span style="color:#b91c1c;"><i class="fa-solid fa-ban"></i> Reasons explain ${total} unit(s) but only ${rejected} are rejected - remove ${total - rejected}.</span>`;
        }
    }
}

// ---------------------------------------------------------------------------
// SUBMIT INSPECTION  (PUT /api/v1/qc/:id/inspect)
// ---------------------------------------------------------------------------

/**
 * One call, server-first: await the transaction, then commit the returned
 * documents into EVERY cache the transaction touched and fan the re-renders
 * out over the event bus.
 */
export async function submitQcInspection() {
    if (!guardQcRights('Submitting a QC inspection')) return;

    const task = selectedTaskId
        ? store.findWhere('qcTasks', t => String(t.id) === selectedTaskId)
        : null;
    if (!task) { alert('The inspected pass is no longer queued - reload the module and try again.'); renderQC(); return; }

    const received = Number(task.qty) || 0;
    const qtyEl = document.getElementById('qcPassedQty');
    const remarksEl = document.getElementById('qcRemarks');
    const codeEl = document.getElementById('qcAssignedCode');
    const rackEl = document.getElementById('qcTargetRack');
    const catEl = document.getElementById('qcTargetCategory');

    const passedQty = Number(qtyEl ? qtyEl.value : NaN);
    if (!Number.isFinite(passedQty) || passedQty < 0 || passedQty > received) {
        alert(`Passed quantity must be a number between 0 and the received quantity (${received}).`);
        return;
    }

    const passed = Math.round(passedQty * 100) / 100;
    const rejected = Math.round((received - passed) * 100) / 100;
    const remarks = remarksEl ? remarksEl.value.trim().slice(0, 400) : '';

    // Reject reasons must not over-claim. Under-claims are fine (the server
    // stores the remainder as 'Unspecified'), so the officer is never blocked
    // by a missing explanation - but over-claiming is an input error.
    const breakdown = rejectDraftSummary();
    if (rejected === 0 && breakdown.rows.length) {
        if (!confirm('No unit is rejected, so the drafted rejection reasons will NOT be recorded. Submit anyway?')) return;
    } else if (breakdown.total > rejected) {
        alert(`The drafted reject reasons describe ${breakdown.total} unit(s), but only ${rejected} are being rejected. Remove ${breakdown.total - rejected} from the breakdown before submitting.`);
        return;
    }

    const confirmMsg = passed === 0
        ? `Fully REJECT all ${received} unit(s) of pass [${task.id}]?\n\nSupplier: ${task.supplier}\n\nNothing is merged into the store and NO invoice is booked. The gate team is alerted to arrange the supplier return.${rejected > 0 ? `\n\nReject reasons: ${breakdown.rows.map(r => `${r.reason}: ${r.qty}`).join(', ') || 'none recorded (server stores "Unspecified")'}` : ''}`
        : `Submit inspection for pass [${task.id}]?\n\nSupplier: ${task.supplier}\n\n  1. Merge ${passed} unit(s) into Main Store stock\n  2. Gate pass becomes "QC Checked / Store Accepted"\n  3. Vendor invoice of PKR ${((passed * (Number(task.price) || 0))).toFixed(2)} auto-booked in Finance${rejected > 0 ? `\n  4. Gate team alerted to return ${rejected} rejected unit(s)\n  5. Reject reasons: ${breakdown.rows.map(r => `${r.reason}: ${r.qty}`).join(', ') || 'stored as "Unspecified"'}` : ''}`;

    if (!confirm(confirmMsg)) return;

    const submitBtn = document.getElementById('qcSubmitBtn');
    if (submitBtn) submitBtn.disabled = true;

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.qc}/${encodeURIComponent(task.id)}/inspect`, 'PUT', {
            passedQty: passed,
            remarks,
            rejectReasons: breakdown.rows,
            assignedCode: codeEl ? codeEl.value.trim().slice(0, 50) : '',
            targetRack: rackEl ? rackEl.value.trim().slice(0, 40) : 'Rack A-1',
            targetCategory: catEl ? catEl.value.trim().slice(0, 80) : 'General Store'
        });
        commitInspectionResult(outcome, task);

        // Close the form: the inspected pass left the queue.
        selectedTaskId = null;
        draftRejects = [];
        renderQC();

        const inv = outcome.invoice ? `Payment voucher/invoice ${outcome.invoice.id} of PKR ${outcome.invoice.amount} was auto-booked in Finance.` : '';
        alert(`Inspection ${outcome.inspection.id} recorded - ${outcome.inspection.status}.\n\nGate pass ${outcome.pass.id}: QC Checked / Store Accepted.${inv}`);
    } catch (error) {
        notifyApiFailure(`Submitting the QC inspection for pass "${task.id}"`, error);
    } finally {
        if (submitBtn) submitBtn.disabled = false;
    }
}

/**
 * Commit a successful transaction response into the caches - exactly what the
 * server changed, nothing more, nothing less.
 */
function commitInspectionResult(outcome, task) {
    if (!outcome || !outcome.inspection) return;

    // 1. Inspection ledger gains the finished record.
    const existing = store.findWhere('qcInspections', i => i.id === outcome.inspection.id);
    if (existing) store.replaceWhere('qcInspections', i => i === existing, outcome.inspection);
    else store.push('qcInspections', outcome.inspection);

    // 2. The pass left the QC queue (and the Gate module row flips status).
    store.removeWhere('qcTasks', t => String(t.id) === String(outcome.pass.id));
    store.replaceWhere('gateEntries', p => String(p.id) === String(outcome.pass.id), outcome.pass);

    // 3. Stock merged - upsert the touched item (created OR incremented).
    if (outcome.item) {
        const merged = store.findWhere('inventory', i => i.code === outcome.item.code);
        if (merged) store.replaceWhere('inventory', i => i === merged, outcome.item);
        else store.push('inventory', outcome.item);
    }

    // 4. Vendor invoice into the Finance ledger.
    if (outcome.invoice) {
        const invExists = store.findWhere('invoices', i => i.id === outcome.invoice.id);
        if (!invExists) store.push('invoices', outcome.invoice);
    }

    // 5. Fan-out: QC view, Gate list + stock views, Finance, reports, bell.
    emit(EVENTS.QC_CHANGED, {
        id: outcome.inspection.id,
        status: outcome.inspection.status,
        passed: outcome.inspection.passedQty,
        rejected: outcome.inspection.rejectedQty,
        hasInvoice: !!outcome.invoice
    });
    emit(EVENTS.GATE_CHANGED, { scope: 'inward' });
    if (outcome.item) emit(EVENTS.STORE_CHANGED, { id: outcome.item.code });
    if (outcome.invoice) emit(EVENTS.INVOICES_CHANGED, { id: outcome.invoice.id });
    else if (outcome.inspection.rejectedQty > 0) emit(EVENTS.NOTIFICATIONS_REFRESH);
    window.showToast?.('QC Inspection Complete', `QCI ${outcome.inspection.id}: ${outcome.inspection.passedQty} passed / ${outcome.inspection.rejectedQty} rejected`, 'success');
}

// ---------------------------------------------------------------------------
// RENDERERS
// ---------------------------------------------------------------------------

const OUTCOME_BADGES = {
    'Passed':           'badge-green',
    'Rejected':         'badge-red',
    'Partially Passed': 'badge-amber',
    'Pending':          'badge-blue'
};

function qcSummary() {
    const tasks = qcTaskList();
    const ledger = store.get('qcInspections').filter(Boolean);
    const settled = ledger.filter(i => i.status && i.status !== 'Pending');
    const passedUnits = ledger.reduce((s, i) => s + (Number(i.passedQty) || 0), 0);
    const rejectedUnits = ledger.reduce((s, i) => s + (Number(i.rejectedQty) || 0), 0);
    const totalUnits = passedUnits + rejectedUnits;
    const passRate = totalUnits > 0 ? Math.round((passedUnits / totalUnits) * 100) : 100;

    return { openTasks: tasks.length, inspections: ledger.length, settled, passRate, rejectedUnits };
}

/** Dept summary bar on the QC view. */
function renderQcSummary() {
    const bar = document.getElementById('qcSummaryBar');
    if (!bar) return;
    const s = qcSummary();
    bar.innerHTML =
        `<span class="badge-tag badge-blue">Queued for QC: ${s.openTasks}</span>` +
        `<span class="badge-tag badge-tag">Inspections recorded: ${s.inspections}</span>` +
        `<span class="badge-tag badge-green">First-pass rate: ${s.passRate}%</span>` +
        `<span class="badge-tag badge-red">Rejected units: ${s.rejectedUnits}</span>`;
}

/** The work queue: everything held between the Gate and the Main Store. */
function renderQcQueue() {
    const tbody = document.getElementById('qcQueueTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const tasks = qcTaskList();
    const canEdit = canEditQc();

    tasks.forEach(task => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${task.id}</strong><br><small style="color:#64748b;">veh. ${task.vehicleNo || '-'}</small></td>
                <td><strong>${task.supplier || '-'}</strong></td>
                <td><span class="badge-tag badge-tag" style="margin:1px;">${task.assignedCode || '-'}</span> ${task.itemName || '-'}</td>
                <td>${task.qty} @ PKR ${Number(task.price).toFixed(2)}</td>
                <td><span class="badge-tag badge-amber" title="Held at the Quality Control checkpoint">Awaiting QC Inspection</span></td>
                <td style="text-align:center;">
                    ${canEdit ? `<button onclick="openQcForm('${task.id}')" class="btn-primary" style="padding:4px 12px; font-size:11px;">
                        <i class="fa-solid fa-magnifying-glass-chart"></i> Inspect</button>` : '<span style="color:#94a3b8;">-</span>'}
                </td>
            </tr>`;
    });

    if (!tasks.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:15px;">
            No gate passes are waiting for QC. Deliveries raised in Gate Inward will land here as they arrive.
        </td></tr>`;
    }
}

/** The inspection ledger: every verdict QC has ever recorded. */
function renderInspectionLedger() {
    const tbody = document.getElementById('qcLedgerTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    // Build a quick gate-pass → supplier lookup so each ledger row can show
    // the vendor name without an extra API call.
    const passSupplierMap = new Map(
        store.get('gateEntries').filter(Boolean).map(g => [String(g.id), g.supplier || '—'])
    );

    const inspections = store.get('qcInspections')
        .filter(Boolean)
        .sort((a, b) => String(b.createdAt || b.inspectedAt || '').localeCompare(String(a.createdAt || a.inspectedAt || '')));

    inspections.forEach(i => {
        const outcome = i.status === 'Pending' ? 'Pending' : i.status;
        const outcomeBadge = OUTCOME_BADGES[outcome] || 'badge-tag';
        const received = Number(i.totalReceivedQty) || 0;
        const passed   = Number(i.passedQty) || 0;
        const rejected = Number(i.rejectedQty) || 0;
        const ratio = received > 0 ? `${passed}/${received}` : (passed ? String(passed) : '0');

        // Supplier resolved from the gate-entries cache (snapshot at render time).
        const supplier = passSupplierMap.get(String(i.gatePassId)) || '—';

        // Reject-reason breakdown: each chip shows reason label, unit count,
        // and percentage of this inspection's total rejected quantity.
        let reasonHtml = '';
        if (rejected > 0) {
            const reasons = (Array.isArray(i.rejectReasons) ? i.rejectReasons : []).filter(r => r && r.qty > 0);
            if (reasons.length) {
                reasonHtml = `<div style="display:flex; flex-wrap:wrap; gap:3px; margin-top:4px;">`;
                reasons.forEach(r => {
                    const pct = rejected > 0 ? Math.round((r.qty / rejected) * 100) : 0;
                    reasonHtml += `<span class="badge-tag badge-red"
                        style="margin:1px; cursor:default;"
                        title="${r.reason}: ${r.qty} unit(s) — ${pct}% of this inspection's rejections">
                        <i class="fa-solid fa-triangle-exclamation" style="font-size:9px;"></i>
                        ${r.reason} <strong>×${r.qty}</strong>
                        <span style="opacity:.7; font-size:10px;">(${pct}%)</span>
                    </span>`;
                });
                reasonHtml += `</div>`;
            } else {
                // No breakdown recorded — surface it clearly so management
                // knows a QC explanation is still missing.
                reasonHtml = `<div style="margin-top:4px;">
                    <span class="badge-tag badge-red" style="margin:1px; opacity:.75;"
                          title="Rejection logged but no per-reason breakdown was entered. Open the QC Analytics panel to track unexplained rejections.">
                        <i class="fa-solid fa-circle-question" style="font-size:9px;"></i>
                        ${rejected} rejected — <em>no breakdown</em>
                    </span>
                </div>`;
            }
        }

        // Inspection date display (prefer inspectedAt, fall back to createdAt).
        const inspDateRaw = i.inspectedAt || i.createdAt || null;
        const inspDate = inspDateRaw
            ? new Date(inspDateRaw).toLocaleDateString('en-PK', { day:'2-digit', month:'short', year:'numeric' })
            : '';

        tbody.innerHTML += `
            <tr>
                <td>
                    <strong>${i.id}</strong>
                    ${inspDate ? `<br><small style="color:#64748b;">${inspDate}</small>` : ''}
                    ${i.inspectedBy ? `<br><small style="color:#64748b;">by ${i.inspectedBy}</small>` : ''}
                </td>
                <td>
                    <strong>${i.gatePassId}</strong><br>
                    <span style="font-size:11px; color:#0d6efd; font-weight:600;">${supplier}</span>
                </td>
                <td>
                    <span class="badge-tag badge-tag" style="margin:1px;">${i.itemCode || '—'}</span>
                    ${i.itemName || '—'}
                </td>
                <td>
                    <span style="font-size:12px;">${ratio}</span>
                    ${reasonHtml}
                </td>
                <td><span class="badge-tag ${outcomeBadge}">${outcome}</span></td>
                <td style="max-width:220px; font-size:11px; color:#475569;">${i.remarks ? i.remarks : '<span style="color:#94a3b8;">No remarks</span>'}</td>
                <td style="text-align:center;">
                    ${i.invoiceId
                        ? `<span class="badge-tag badge-orange" title="Finance voucher">${i.invoiceId}</span>`
                        : (i.mergedItemCode
                            ? `<span class="badge-tag badge-green" title="Merged into store">→ ${i.mergedItemCode}</span>`
                            : '<span style="color:#94a3b8;">—</span>')}
                </td>
            </tr>`;
    });

    if (!inspections.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:15px;">
            No inspections have been submitted yet. The verdicts recorded here are the only way material enters the Main Store.
        </td></tr>`;
    }
}

/** Export the QC inspection ledger to Excel. */
export function exportQCInspectionsToExcel() {
    if (!getCurrentUser()) {
        alert('You must be logged in to export data.');
        return;
    }

    const table = document.getElementById('qcLedgerTableBody')?.closest('table');
    if (!table) { alert('Inspection ledger table not found.'); return; }

    const data = htmlTableToData(table);
    if (!data.length) {
        alert('No inspection data to export.');
        return;
    }

    try {
        exportToExcel({
            data,
            sheetName: 'QC Inspections',
            filename: 'qc_inspections_export'
        });
    } catch (error) {
        notifyApiFailure('Exporting QC inspections to Excel', error);
    }
}

/**
 * Vendor-quality analytics: aggregates the reject-reason breakdowns over ALL
 * inspections, ranked by impact (units rejected). 'Unspecified' rows are kept
 * visible on purpose - they measure how well QC explains its own rejections.
 *
 * Supplier names are resolved from the gateEntries cache (gatePassId → supplier)
 * so the "Vendors" column shows real vendor names, not just a count.
 */
function renderQcAnalytics() {
    const tbody = document.getElementById('qcRejectAnalyticsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    // Build a gatePassId → supplier lookup once for the whole render pass.
    const passSupplierMap = new Map(
        store.get('gateEntries').filter(Boolean).map(g => [String(g.id), g.supplier || 'Unknown Vendor'])
    );

    // reason → { qty, times, vendors: Set<supplierName> }
    const byReason = new Map();
    let grandTotalRejected = 0;

    store.get('qcInspections')
        .filter(Boolean)
        .forEach(i => {
            const rows = (Array.isArray(i.rejectReasons) ? i.rejectReasons : []).filter(r => r && Number(r.qty) > 0);
            // Inspections recorded before the breakdown existed carry only a
            // total — surface them as one 'Unspecified' line, never silently.
            if (!rows.length && Number(i.rejectedQty) > 0) {
                rows.push({ reason: 'Unspecified', qty: Number(i.rejectedQty) });
            }
            const supplierName = passSupplierMap.get(String(i.gatePassId)) || 'Unknown Vendor';
            rows.forEach(r => {
                const entry = byReason.get(r.reason) || { qty: 0, times: 0, vendors: new Set() };
                entry.qty = Math.round((entry.qty + Number(r.qty)) * 100) / 100;
                entry.times += 1;
                entry.vendors.add(supplierName);
                byReason.set(r.reason, entry);
            });
            grandTotalRejected = Math.round((grandTotalRejected + (Number(i.rejectedQty) || 0)) * 100) / 100;
        });

    const ranked = Array.from(byReason.entries())
        .map(([reason, e]) => ({ reason, qty: e.qty, times: e.times, vendorNames: Array.from(e.vendors) }))
        .sort((a, b) => b.qty - a.qty);

    const maxQty = ranked.length ? ranked[0].qty : 1;

    ranked.forEach(r => {
        // Percentage of all rejected units attributed to this reason.
        const pct = grandTotalRejected > 0 ? Math.round((r.qty / grandTotalRejected) * 100) : 0;
        // Bar width scaled to the highest-impact reason = 220 px.
        const barWidth = maxQty > 0 ? Math.round((r.qty / maxQty) * 220) : 8;
        // Vendor pills — show up to 3, then "+ N more" overflow.
        const maxPills = 3;
        const extraVendors = r.vendorNames.length > maxPills ? r.vendorNames.length - maxPills : 0;
        const vendorPills = r.vendorNames.slice(0, maxPills)
            .map(v => `<span class="badge-tag badge-tag" style="margin:1px; font-size:10px; white-space:nowrap;"
                        title="Vendor: ${v}">${v}</span>`).join('')
            + (extraVendors ? `<span class="badge-tag badge-tag" style="margin:1px; font-size:10px; opacity:.7;">+${extraVendors} more</span>` : '');

        // Flag 'Unspecified' rows in amber so management can prioritise
        // chasing down the missing explanations.
        const isUnspecified = r.reason === 'Unspecified';
        const reasonIcon = isUnspecified
            ? `<i class="fa-solid fa-circle-question" style="color:#d97706;"></i>`
            : `<i class="fa-solid fa-triangle-exclamation" style="color:#f59e0b;"></i>`;
        const reasonColor = isUnspecified ? '#92400e' : '#b91c1c';

        tbody.innerHTML += `
            <tr>
                <td style="font-size:12px; color:${reasonColor}; font-weight:600;">
                    ${reasonIcon} ${r.reason}
                    ${isUnspecified ? `<br><small style="font-weight:400; color:#78350f;">These rejections were logged without a reason description — improve QC forms to eliminate this row.</small>` : ''}
                </td>
                <td>
                    <strong>${r.qty}</strong>
                    <span style="font-size:10px; color:#64748b; display:block;">${pct}% of all rejects</span>
                </td>
                <td style="font-size:12px;">${r.times} inspection${r.times === 1 ? '' : 's'}</td>
                <td style="min-width:140px;">${vendorPills}</td>
                <td style="min-width:240px;">
                    <div style="position:relative; height:12px; background:#fecaca; border-radius:6px; width:220px; overflow:hidden;"
                         title="${r.qty} unit(s) — ${pct}% of all rejections">
                        <div style="position:absolute; left:0; top:0; height:100%;
                                    width:${barWidth}px;
                                    background:${isUnspecified ? 'linear-gradient(90deg,#f59e0b,#d97706)' : 'linear-gradient(90deg,#ef4444,#b91c1c)'};
                                    border-radius:6px; transition:width .3s;"></div>
                    </div>
                    <small style="color:#94a3b8; font-size:10px;">${pct}%</small>
                </td>
            </tr>`;
    });

    if (!ranked.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:15px;">
            No rejections recorded yet — analytics populate as soon as inspections report rejected units.
        </td></tr>`;
    }
}
