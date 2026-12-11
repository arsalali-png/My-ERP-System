/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/labController.js
 * --------------------------------------------------------------------------
 * The Lab Department portal (#viewLab) - granular RBAC in action:
 *
 *   Lab Assistant  (editRights: 'lab_requisition', e.g. rehan)
 *     - read-only Store Inventory + Production Output tables
 *     - "New Requisition" form -> status Pending_Head_Approval
 *     - popup + "Mark as Received" button when the Store has issued
 *
 *   Lab Head       (editRights: 'lab_head', e.g. nadeem.tahir)
 *     - Pending_Head_Approval queue with an "Approve" button
 *
 *   View-only staff (inventory_view / production_view) see the read-only
 *   tables but no forms and no buttons.
 *
 * The portal is fed by the shared store cache (inventory / productionOrders)
 * plus a fresh fetch of GET /lab/requisitions on every render, so the
 * workflow state shown is always current. Every status-changing action is
 * guarded client-side with requireEditRight() and re-guarded server-side.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import * as auth from '../auth.js';
import { emit, EVENTS } from '../events.js';

/** Requisition ids already popped-up in this browser session (never re-alert). */
const alertedIssued = new Set();

// ═══════════════════════════════════════════════════════════════════════════
// DATA LOADING
// ═══════════════════════════════════════════════════════════════════════════

/** Fetch the workflow list fresh from the server and cache it. */
export async function loadLabRequisitions() {
    try {
        const payload = await apiCall(API_ENDPOINTS.labRequisitions, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('labRequisitions', list);
        return list;
    } catch (error) {
        // View-only users without lab rights just get an empty portal.
        console.warn('[Arsal ERP][LAB] Could not load requisitions:', error.message);
        return [];
    }
}

/**
 * Matco Stage 1: fetch the Purchase Demand workflow list fresh from the
 * server and cache it.
 */
export async function loadPurchaseDemands() {
    try {
        const payload = await apiCall(API_ENDPOINTS.labDemands, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('purchaseDemands', list);
        return list;
    } catch (error) {
        console.warn('[Arsal ERP][LAB] Could not load purchase demands:', error.message);
        return [];
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// RENDERER
// ═══════════════════════════════════════════════════════════════════════════

export async function renderLab() {
    // Role-driven panels: assistant sees the form + own list, the head sees
    // the approval queue, view-only staff see the read-only tables only.
    const assistant = document.getElementById('labAssistantPanel');
    const myList = document.getElementById('labMyRequisitionsPanel');
    const headPanel = document.getElementById('labHeadPanel');
    const qcPanel = document.getElementById('labQcPanel');
    const demandPanel = document.getElementById('labDemandPanel');
    const myDemands = document.getElementById('labMyDemandsPanel');
    const headDemandPanel = document.getElementById('labHeadDemandPanel');
    const cornQueuePanel = document.getElementById('labCornQueuePanel');
    if (assistant) assistant.style.display = auth.isLabAssistant() ? 'block' : 'none';
    if (myList) myList.style.display = auth.isLabAssistant() ? 'block' : 'none';
    if (headPanel) headPanel.style.display = auth.isLabHead() ? 'block' : 'none';
    // The QC checkpoint belongs to the Lab/QC portal (assistant or head).
    if (qcPanel) qcPanel.style.display = (auth.isLabAssistant() || auth.isLabHead()) ? 'block' : 'none';
    // Matco Stage 1 panels: demand cart + my demands (assistant), demand
    // approval queue (head).
    if (demandPanel) demandPanel.style.display = auth.isLabAssistant() ? 'block' : 'none';
    if (myDemands) myDemands.style.display = auth.isLabAssistant() ? 'block' : 'none';
    if (headDemandPanel) headDemandPanel.style.display = auth.isLabHead() ? 'block' : 'none';
    // Gate Corn Arrivals & Initial Sample Queue: BOTH rehan and nadeem.tahir.
    if (cornQueuePanel) cornQueuePanel.style.display = (auth.isLabAssistant() || auth.isLabHead()) ? 'block' : 'none';

    await loadLabRequisitions();
    await loadPurchaseDemands();
    renderLabInventory();
    renderLabProduction();
    renderLabRequisitions();
    renderQcClearance();
    renderLabDemands();
    renderLabGateFeed();
    await renderCornArrivalsQueue();
}

/* ---- READ-ONLY: Store Inventory --------------------------------------- */

function renderLabInventory() {
    const tbody = document.getElementById('labInventoryBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    // Keep the "New Requisition" item dropdown in sync with the stock list.
    const itemSelect = document.getElementById('labReqItemCode');
    if (itemSelect) {
        itemSelect.innerHTML = '<option value="" disabled selected>Select a store item…</option>';
    }

    const items = store.get('inventory');
    if (!items.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No stock items found.</td></tr>`;
        return;
    }

    items.forEach(item => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${item.code}</strong></td>
                <td>${item.sku || ''}</td>
                <td>${item.category || ''}</td>
                <td>${item.rack || ''}</td>
                <td style="font-weight:700; color:#166534;">${item.qty}</td>
            </tr>`;
        if (itemSelect) {
            itemSelect.innerHTML += `<option value="${item.code}">${item.code} — ${item.sku || 'Item'} (stock: ${item.qty})</option>`;
        }
    });
}

/* ---- READ-ONLY: Production Output ------------------------------------- */

function renderLabProduction() {
    const tbody = document.getElementById('labProductionBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const orders = store.get('productionOrders');
    if (!orders.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No production orders found.</td></tr>`;
        return;
    }

    orders.forEach(o => {
        const done = o.status === 'Completed';
        const units = done ? (Number(o.actualQuantity) || 0) : 0;
        tbody.innerHTML += `
            <tr>
                <td><strong>${o.id}</strong></td>
                <td>${o.bomFinishedGoodName || o.bomId}</td>
                <td>${o.targetQuantity}</td>
                <td>${units}</td>
                <td><span class="badge-tag ${done ? 'badge-green' : 'badge-amber'}">${o.status}</span></td>
            </tr>`;
    });
}

/* ---- WORKFLOW: requisition list ---------------------------------------- */

const STATUS_BADGE = {
    'Pending_Head_Approval': 'badge-amber',
    'Approved_By_Head': 'badge-blue',
    'Rejected_By_Head': 'badge-red',
    'Issued_Pending_Acceptance': 'badge-purple',
    'Received_By_Department': 'badge-green'
};
const STATUS_LABEL = {
    'Pending_Head_Approval': 'Awaiting Head Approval',
    'Approved_By_Head': 'Approved by Head',
    'Rejected_By_Head': 'Rejected by Head',
    'Issued_Pending_Acceptance': 'Issued - Pending Acceptance',
    'Received_By_Department': 'Received by Lab'
};

function itemSummary(items) {
    return (items || []).map(i => `${i.itemName || i.itemId} × ${i.qty}`).join(', ');
}

function renderLabRequisitions() {
    const tbody = document.getElementById('labRequisitionsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const user = auth.getCurrentUser();
    const mine = user ? store.get('labRequisitions').filter(r => r.requestedByName === user.username) : [];

    if (!mine.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No requisitions yet. Create one with the form above.</td></tr>`;
        return;
    }

    mine.forEach(r => {
        const action = r.status === 'Issued_Pending_Acceptance' && auth.isLabAssistant()
            ? `<button onclick="markLabRequisitionReceived('${r.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                   <i class="fa-solid fa-hand-holding-heart"></i> Accept Receipt
               </button>`
            : `<span style="color:#94a3b8; font-size:11px;">—</span>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${r.id}</strong></td>
                <td style="font-size:12px;">${itemSummary(r.items)}</td>
                <td><span class="badge-tag ${STATUS_BADGE[r.status] || 'badge-blue'}" style="font-size:11px;">${STATUS_LABEL[r.status] || r.status}</span></td>
                <td style="font-size:11px; color:#64748b;">${r.approvedByName || '—'}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });

    // Head approval queue (visible in the head's own panel too).
    renderHeadApprovalQueue();
    // Persistent "ready for collection" banner + one-time popup.
    updateIssuedBanner(mine);
    alertIssuedRequisitions(mine);
}

/** Persistent banner listing issued-but-not-yet-accepted requisitions. */
function updateIssuedBanner(myRequisitions) {
    const banner = document.getElementById('labIssuedBanner');
    if (!banner) return;
    const issued = myRequisitions.filter(r => r.status === 'Issued_Pending_Acceptance');
    if (issued.length) {
        document.getElementById('labIssuedBannerText').innerHTML = issued
            .map(r => `<strong>${r.id}</strong>: ${itemSummary(r.items)} — <button onclick="markLabRequisitionReceived('${r.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:3px 8px; font-weight:800;">Accept Receipt</button>`)
            .join('<br>');
        banner.style.display = 'block';
    } else {
        banner.style.display = 'none';
    }
}

/* ---- LAB HEAD: approval queue ------------------------------------------ */

/**
 * "Pending Lab Requisition Approvals" - the Lab Head's (nadeem.tahir)
 * decision queue. STRICT RBAC: the green Approve / red Reject buttons are
 * rendered ONLY for a user holding the 'lab_head' EDIT right. Everyone else
 * (including the Store Manager) sees a read-only "Lab Head only" placeholder,
 * and the server re-guards both endpoints with 403 anyway.
 */
function renderHeadApprovalQueue() {
    const tbody = document.getElementById('labHeadApprovalBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const countEl = document.getElementById('labHeadApprovalCount');
    const pending = store.get('labRequisitions').filter(r => r.status === 'Pending_Head_Approval');
    if (countEl) countEl.textContent = pending.length;

    const canDecide = auth.isLabHead();

    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:14px;">Nothing awaits approval.</td></tr>`;
        return;
    }

    pending.forEach(r => {
        const action = canDecide
            ? `<button onclick="approveLabRequisition('${r.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                   <i class="fa-solid fa-check"></i> Approve
               </button>
               <button onclick="rejectLabRequisition('${r.id}')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800; margin-left:4px;">
                   <i class="fa-solid fa-xmark"></i> Reject
               </button>`
            : `<span class="badge-tag" style="background:#94a3b8; color:#fff; font-size:10px;" title="Only the Lab Head decides approvals.">
                   <i class="fa-solid fa-lock"></i> Lab Head only
               </span>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${r.id}</strong></td>
                <td style="font-size:12px;">${r.requestedByName}</td>
                <td style="font-size:12px;">${itemSummary(r.items)}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/** One-time popup per issued requisition (assistant's eyes only). */
function alertIssuedRequisitions(myRequisitions) {
    if (!auth.isLabAssistant()) return;
    myRequisitions
        .filter(r => r.status === 'Issued_Pending_Acceptance' && !alertedIssued.has(r.id))
        .forEach(r => {
            alertedIssued.add(r.id);
            alert(`📦 ITEMS ISSUED BY STORE. CONFIRM RECEIPT.\n\nRequisition ${r.id}\n${itemSummary(r.items)}\n\nClick "Accept Receipt" once you physically have the material.`);
            window.showToast?.('Items issued by store. Confirm receipt', `${r.id}: ${itemSummary(r.items)}`, 'info');
        });
}

/* ---- QC SAMPLE CLEARANCE (External Inward Workflow: Gate -> QC -> Store) - */

const QC_GATE_STATUSES = ['Pending_QC', 'Sample_Accepted_Pending_QC'];
const QC_STATUS_BADGE = {
    'Pending_QC': 'badge-amber',
    'Sample_Accepted_Pending_QC': 'badge-blue',
    'QC_Cleared_Pending_Store': 'badge-purple',
    'Completed': 'badge-green'
};

/**
 * Renders the gate passes sitting at the QC checkpoint. The assistant takes
 * the sample ("Accept Sample") and, once inspected, clears the delivery
 * ("Clear/Approve QC") - which hands it over to the Store's
 * "Ready for Store Acceptance" table.
 */
function renderQcClearance() {
    const tbody = document.getElementById('qcClearanceBody');
    const panel = document.getElementById('labQcPanel');
    if (!tbody || !panel) return;

    const passes = store.get('gateEntries').filter(g => QC_GATE_STATUSES.includes(g.status));

    if (!passes.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No deliveries waiting at the QC checkpoint.</td></tr>`;
        return;
    }

    passes.forEach(g => {
        const action = g.status === 'Pending_QC'
            ? `<button onclick="acceptGateSample('${g.id}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px;">
                   <i class="fa-solid fa-vial"></i> Accept Sample
               </button>`
            : `<button onclick="clearGateQc('${g.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                   <i class="fa-solid fa-clipboard-check"></i> Clear/Approve QC
               </button>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${g.id}</strong></td>
                <td style="font-size:12px;">${g.supplier || '—'}</td>
                <td style="font-size:12px;"><strong>[${g.assignedCode || '—'}]</strong> ${g.itemName || ''}</td>
                <td style="font-weight:700; color:#166534;">${g.qty}</td>
                <td><span class="badge-tag ${QC_STATUS_BADGE[g.status] || 'badge-blue'}" style="font-size:11px;">${g.status === 'Pending_QC' ? 'Awaiting sample acceptance' : 'Sample accepted - ready to clear'}</span></td>
                <td style="font-size:11px; color:#64748b;">${g.sampleAcceptedBy || '—'}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/** Step 2 of the external inward workflow: Lab/QC takes the sample. */
export async function acceptGateSample(passId) {
    if (!auth.requireEditRight('lab_requisition', 'Accepting a QC sample')) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.gateEntries}/${encodeURIComponent(passId)}/accept-sample`, 'PUT', {});
        store.replaceWhere('gateEntries', g => g.id === passId, updated);

        renderQcClearance();
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: passId });
        window.showToast?.('Sample Accepted', `Pass ${passId} sample taken - inspect it, then "Clear/Approve QC".`, 'info');
    } catch (error) {
        notifyApiFailure(`Accepting the sample of pass ${passId}`, error);
    }
}

/**
 * Step 3: QC clearance. The server flips the pass to Completed, writes the
 * inspection record, AUTO-STOCKS the quantities into Inventory, books the
 * vendor invoice and alerts both the Gatekeeper and the Store Manager
 * (their bells toast it).
 */
export async function clearGateQc(passId) {
    if (!auth.requireEditRight('lab_requisition', 'Clearing QC')) return;
    if (!confirm(`Approve QC for pass ${passId}? The quantities will be AUTO-STOCKED into the Store Inventory.`)) return;

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.gateEntries}/${encodeURIComponent(passId)}/qc-clear`, 'PUT', {});
        if (outcome && outcome.pass) {
            store.replaceWhere('gateEntries', g => g.id === passId, outcome.pass);
        }
        if (outcome && outcome.item) {
            store.replaceWhere('inventory', i => i.code === outcome.item.code, outcome.item);
        }

        renderQcClearance();
        renderLabGateFeed();
        emit(EVENTS.GATE_CHANGED, { scope: 'qc-clear', id: passId });
        emit(EVENTS.STORE_CHANGED, {});
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('QC Cleared & Auto-Stocked', `Pass ${passId} approved - the quantities landed in the Store Inventory automatically.`, 'success');
    } catch (error) {
        notifyApiFailure(`Clearing QC for pass ${passId}`, error);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// REQUISITION CART (dynamic multi-item "Create Requisition")
// -------------------------------------------------------------------------
// The assistant builds ONE requisition out of MANY entries before anything
// touches the server: pick item -> qty -> "Add Entry" appends to labReqCart
// and re-renders the temporary table; "Remove" deletes an entry; the bold
// "Submit Requisition" button posts the whole array as Pending_Head_Approval.
// ═══════════════════════════════════════════════════════════════════════════

/** Client-side cart state: [{ itemId, itemName, qty }]. Cleared on submit. */
let labReqCart = [];

/**
 * "Add Entry" - validates the dropdown + quantity and appends to the cart.
 * Adding the same item twice MERGES the entries (quantities summed), which is
 * also exactly how the backend stores a merged duplicate.
 */
export function addLabReqEntry() {
    if (!auth.requireEditRight('lab_requisition', 'Adding a requisition entry')) return;

    const codeEl = document.getElementById('labReqItemCode');
    const qtyEl = document.getElementById('labReqItemQty');
    const itemId = codeEl ? codeEl.value.trim() : '';
    const qty = qtyEl ? Math.floor(Number(qtyEl.value)) : 0;

    if (!itemId) {
        alert('Please select a store item first.');
        return;
    }
    if (!Number.isFinite(qty) || qty <= 0) {
        alert('Please enter a valid quantity (at least 1).');
        return;
    }

    const inventory = store.get('inventory');
    const stockItem = inventory.find(i => i.code === itemId);

    if (labReqCart.length >= 50) {
        alert('A requisition can hold at most 50 items.');
        return;
    }

    // Merge duplicates: same item added twice = one row, summed quantity.
    const existing = labReqCart.find(entry => entry.itemId === itemId);
    if (existing) {
        existing.qty += qty;
        window.showToast?.('Entry Merged', `${itemId} quantity updated to ${existing.qty}.`, 'info');
    } else {
        labReqCart.push({ itemId, itemName: (stockItem && stockItem.sku) || '', qty });
    }

    if (qtyEl) qtyEl.value = '';
    renderLabReqCart();
}

/** Remove one entry (by index) from the temporary cart. */
export function removeLabReqEntry(index) {
    if (!auth.requireEditRight('lab_requisition', 'Removing a requisition entry')) return;
    labReqCart.splice(index, 1);
    renderLabReqCart();
}

/** Redraw the temporary cart table from labReqCart state. */
function renderLabReqCart() {
    const tbody = document.getElementById('labReqCartBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const table = document.getElementById('labReqCartTable');
    if (!labReqCart.length) {
        if (table) table.style.visibility = 'hidden';
        tbody.innerHTML = '';
        return;
    }
    if (table) table.style.visibility = 'visible';

    labReqCart.forEach((entry, index) => {
        tbody.innerHTML += `
            <tr>
                <td>${index + 1}</td>
                <td><strong>${entry.itemId}</strong></td>
                <td>${entry.itemName || '—'}</td>
                <td style="font-weight:700; color:#166534;">${entry.qty}</td>
                <td style="text-align:center;">
                    <button type="button" onclick="removeLabReqEntry(${index})" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px;">
                        <i class="fa-solid fa-trash"></i> Remove
                    </button>
                </td>
            </tr>`;
    });
}

/**
 * Step 1 - "Submit Requisition": posts the WHOLE cart as one requisition
 * (status Pending_Head_Approval). The cart is cleared only after the server
 * confirms, so a failed request keeps every entry for retry.
 */
export async function submitLabRequisition() {
    if (!auth.requireEditRight('lab_requisition', 'Submitting a lab requisition')) return;

    if (!labReqCart.length) {
        alert('Your requisition is empty. Add at least one item with "Add Entry" first.');
        return;
    }

    const notesEl = document.getElementById('labReqNotes');
    const items = labReqCart.map(entry => ({ itemId: entry.itemId, qty: entry.qty }));

    try {
        const created = await apiCall(API_ENDPOINTS.labRequisitions, 'POST', {
            items,
            notes: notesEl ? notesEl.value.trim() : ''
        });

        // Server confirmed -> now clear the cart and the notes field.
        labReqCart = [];
        renderLabReqCart();
        if (notesEl) notesEl.value = '';

        store.push('labRequisitions', created);
        renderLabRequisitions();
        emit(EVENTS.LAB_REQUISITION_CHANGED, { id: created.id, status: created.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Requisition Submitted', `${created.id} with ${items.length} item(s) sent to the Lab Head for approval.`, 'success');
    } catch (error) {
        notifyApiFailure('Submitting lab requisition', error);
    }
}

/** Step 2 - Lab Head approves. */
export async function approveLabRequisition(reqId) {
    if (!auth.requireEditRight('lab_head', 'Approving a lab requisition')) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.labRequisitions}/${encodeURIComponent(reqId)}/approve`, 'PUT', {});
        store.replaceWhere('labRequisitions', r => r.id === reqId, updated);

        renderLabRequisitions();
        emit(EVENTS.LAB_REQUISITION_CHANGED, { id: reqId, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Requisition Approved', `${reqId} approved and sent to the Store.`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving requisition ${reqId}`, error);
    }
}

/** Step 2b - Lab Head rejects. The Store never sees a rejected requisition. */
export async function rejectLabRequisition(reqId) {
    if (!auth.requireEditRight('lab_head', 'Rejecting a lab requisition')) return;

    const reason = prompt(`Reject requisition ${reqId}?\nReason (optional - press OK to confirm rejection):`);
    if (reason === null) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.labRequisitions}/${encodeURIComponent(reqId)}/reject`, 'PUT', { reason: reason.trim() });
        store.replaceWhere('labRequisitions', r => r.id === reqId, updated);

        renderLabRequisitions();
        emit(EVENTS.LAB_REQUISITION_CHANGED, { id: reqId, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Requisition Rejected', `${reqId} rejected by the Lab Head. The requester was notified.`, 'warning');
    } catch (error) {
        notifyApiFailure(`Rejecting requisition ${reqId}`, error);
    }
}

/** Step 4 - Lab Assistant confirms physical receipt. */
export async function markLabRequisitionReceived(reqId) {
    if (!auth.requireEditRight('lab_requisition', 'Accepting receipt')) return;
    if (!confirm(`Confirm that requisition ${reqId} has been physically received by the Lab?`)) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.labRequisitions}/${encodeURIComponent(reqId)}/receive`, 'PUT', {});
        store.replaceWhere('labRequisitions', r => r.id === reqId, updated);

        renderLabRequisitions();
        emit(EVENTS.LAB_REQUISITION_CHANGED, { id: reqId, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Lab has accepted the issued items', `${reqId} marked as Received_By_Department. The Store was notified.`, 'success');
    } catch (error) {
        notifyApiFailure(`Confirming receipt of ${reqId}`, error);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// MATCO STAGE 1: PURCHASE DEMAND (items that must be BOUGHT, not issued)
// -------------------------------------------------------------------------
//   rehan (assistant)  -> raise the demand           Pending_Head_Approval
//   nadeem.tahir (head)-> approve                    Approved_By_Head
//   adeel (procurement)-> mark Ordered/Purchased     Ordered_By_Procurement
//   ahmad (gate)       -> logs the delivery inward   (gate workflow)
// ═══════════════════════════════════════════════════════════════════════════

const DEMAND_STATUS_BADGE = {
    'Pending_Head_Approval': 'badge-amber',
    'Approved_By_Head': 'badge-blue',
    'Ordered_By_Procurement': 'badge-green'
};
const DEMAND_STATUS_LABEL = {
    'Pending_Head_Approval': 'Awaiting Head Approval',
    'Approved_By_Head': 'Approved - with Procurement',
    'Ordered_By_Procurement': 'Ordered / Purchased'
};

/** Client-side demand cart state: [{ name, qty }]. Cleared on submit. */
let demandCart = [];

/** "Add Entry" on the Purchase Demand cart (free-text item name + qty). */
export function addDemandEntry() {
    if (!auth.requireEditRight('lab_requisition', 'Adding a purchase demand entry')) return;

    const nameEl = document.getElementById('pdItemName');
    const qtyEl = document.getElementById('pdItemQty');
    const name = nameEl ? nameEl.value.trim() : '';
    const qty = qtyEl ? Math.floor(Number(qtyEl.value)) : 0;

    if (!name) {
        alert('Please enter the item name (e.g. Tissues, Acid Kits).');
        return;
    }
    if (!Number.isFinite(qty) || qty <= 0) {
        alert('Please enter a valid quantity (at least 1).');
        return;
    }
    if (demandCart.length >= 50) {
        alert('A purchase demand can hold at most 50 items.');
        return;
    }

    // Merge duplicates: same item added twice = one row, summed quantity.
    const existing = demandCart.find(entry => entry.name.toLowerCase() === name.toLowerCase());
    if (existing) {
        existing.qty += qty;
        window.showToast?.('Entry Merged', `${name} quantity updated to ${existing.qty}.`, 'info');
    } else {
        demandCart.push({ name, qty });
    }

    if (nameEl) nameEl.value = '';
    if (qtyEl) qtyEl.value = '';
    renderDemandCart();
}

/** Remove one entry (by index) from the temporary demand cart. */
export function removeDemandEntry(index) {
    if (!auth.requireEditRight('lab_requisition', 'Removing a purchase demand entry')) return;
    demandCart.splice(index, 1);
    renderDemandCart();
}

/** Redraw the temporary demand cart table from demandCart state. */
function renderDemandCart() {
    const tbody = document.getElementById('pdCartBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const table = document.getElementById('pdCartTable');
    if (!demandCart.length) {
        if (table) table.style.visibility = 'hidden';
        return;
    }
    if (table) table.style.visibility = 'visible';

    demandCart.forEach((entry, index) => {
        tbody.innerHTML += `
            <tr>
                <td>${index + 1}</td>
                <td><strong>${entry.name}</strong></td>
                <td style="font-weight:700; color:#166534;">${entry.qty}</td>
                <td style="text-align:center;">
                    <button type="button" onclick="removeDemandEntry(${index})" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px;">
                        <i class="fa-solid fa-trash"></i> Remove
                    </button>
                </td>
            </tr>`;
    });
}

/**
 * "Submit Purchase Demand": posts the WHOLE cart as one demand
 * (status Pending_Head_Approval). Cart cleared only after server confirm.
 */
export async function submitPurchaseDemand() {
    if (!auth.requireEditRight('lab_requisition', 'Submitting a purchase demand')) return;

    if (!demandCart.length) {
        alert('Your purchase demand is empty. Add at least one item with "Add Entry" first.');
        return;
    }

    const notesEl = document.getElementById('pdNotes');
    const items = demandCart.map(entry => ({ name: entry.name, qty: entry.qty }));

    try {
        const created = await apiCall(API_ENDPOINTS.labDemands, 'POST', {
            items,
            notes: notesEl ? notesEl.value.trim() : ''
        });

        demandCart = [];
        renderDemandCart();
        if (notesEl) notesEl.value = '';

        store.push('purchaseDemands', created);
        renderLabDemands();
        emit(EVENTS.PURCHASE_DEMAND_CHANGED, { id: created.id, status: created.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Purchase Demand Submitted', `${created.id} with ${items.length} item(s) sent to the Lab Head for approval.`, 'success');
    } catch (error) {
        notifyApiFailure('Submitting purchase demand', error);
    }
}

/** Lab Assistant: my purchase demands tracker. */
function renderLabDemands() {
    const tbody = document.getElementById('labDemandsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const user = auth.getCurrentUser();
    const mine = user ? store.get('purchaseDemands').filter(d => d.requestedByName === user.username) : [];

    if (!mine.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No purchase demands yet. Create one with the form above.</td></tr>`;
        return;
    }

    mine.forEach(d => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${d.id}</strong></td>
                <td style="font-size:12px;">${demandSummary(d.items)}</td>
                <td><span class="badge-tag ${DEMAND_STATUS_BADGE[d.status] || 'badge-blue'}" style="font-size:11px;">${DEMAND_STATUS_LABEL[d.status] || d.status}</span></td>
                <td style="font-size:11px; color:#64748b;">${d.approvedByName || '—'}</td>
                <td style="font-size:11px; color:#64748b;">${d.orderedByName || '—'}</td>
            </tr>`;
    });

    renderHeadDemandQueue();
}

function demandSummary(items) {
    return (items || []).map(i => `${i.name} × ${i.qty}`).join(', ');
}

/** Lab Head: purchase demands awaiting approval. */
function renderHeadDemandQueue() {
    const tbody = document.getElementById('labHeadDemandApprovalBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const pending = store.get('purchaseDemands').filter(d => d.status === 'Pending_Head_Approval');

    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:14px;">No purchase demands await approval.</td></tr>`;
        return;
    }

    pending.forEach(d => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${d.id}</strong></td>
                <td style="font-size:12px;">${d.requestedByName}</td>
                <td style="font-size:12px;">${demandSummary(d.items)}</td>
                <td style="text-align:center;">
                    <button onclick="approvePurchaseDemand('${d.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px;">
                        <i class="fa-solid fa-check"></i> Approve
                    </button>
                </td>
            </tr>`;
    });
}

/** Matco Stage 1 step 2 - Lab Head approves the purchase demand. */
export async function approvePurchaseDemand(demandId) {
    if (!auth.requireEditRight('lab_head', 'Approving a purchase demand')) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.labDemands}/${encodeURIComponent(demandId)}/approve`, 'PUT', {});
        store.replaceWhere('purchaseDemands', d => d.id === demandId, updated);

        renderLabDemands();
        emit(EVENTS.PURCHASE_DEMAND_CHANGED, { id: demandId, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Purchase Demand Approved', `${demandId} approved and sent to Procurement (Adeel).`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving purchase demand ${demandId}`, error);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// READ-ONLY: GATE INWARD LIVE FEED (Lab sees every delivery the Gate logs)
// ═══════════════════════════════════════════════════════════════════════════

const GATE_FEED_STATUS_BADGE = {
    'Pending_QC': 'badge-amber',
    'Sample_Accepted_Pending_QC': 'badge-blue',
    'QC_Cleared_Pending_Store': 'badge-purple',
    'Completed': 'badge-green',
    'Accepted': 'badge-green'
};

function renderLabGateFeed() {
    const tbody = document.getElementById('labGateFeedBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const passes = store.get('gateEntries');
    if (!passes.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:14px;">No gate entries logged yet.</td></tr>`;
        return;
    }

    passes.forEach(g => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${g.id}</strong></td>
                <td style="font-size:12px;">${g.supplier || '—'}</td>
                <td style="font-size:12px;"><strong>[${g.assignedCode || '—'}]</strong> ${g.itemName || ''}</td>
                <td style="font-weight:700; color:#166534;">${g.qty}</td>
                <td style="font-size:11px;">${g.poNumber ? `<span class="badge-tag badge-teal" style="font-size:10px;">${g.poNumber}</span>` : '<span style="color:#94a3b8;">—</span>'}</td>
                <td style="font-size:11px;">${g.materialType || 'General/Consumables'}</td>
                <td><span class="badge-tag ${GATE_FEED_STATUS_BADGE[g.status] || 'badge-blue'}" style="font-size:11px;">${g.status}</span></td>
                <td style="font-size:11px; color:#64748b;">${g.requestedBy || g.acceptedBy || '—'}</td>
            </tr>`;
    });
}

// ═══════════════════════════════════════════════════════════════════════════
// GATE CORN ARRIVALS & INITIAL SAMPLE QUEUE (Starch Division)
// -------------------------------------------------------------------------
// A dedicated Lab-portal section visible to BOTH the Lab Assistant (rehan)
// and the Lab Head (nadeem.tahir). Every corn vehicle logged at the gate by
// the Sample Man OR the Gatekeeper appears here instantly with its live
// status, plus three real-time KPI counters:
//
//   1. Trucks Waiting at Gate (Pending Sample 1) - tokens logged at the gate
//      that still await the Sample 1 decision.
//   2. Samples Collected / In-Testing - tokens currently in
//      'Sample1_Pending_Lab' (the 3kg sample is with the Lab).
//   3. Cleared Today - tokens passed for Gross Weight today.
//
// Both lab identities can enter Moisture / Mold / Heated / Broken and
// Approve/Reject right here; the backend re-guards every decision
// (routes/cornRoutes.js) and stamps approvedBy / approvedByRole.
// ═══════════════════════════════════════════════════════════════════════════

const isToday = (dateValue) => {
    if (!dateValue) return false;
    const d = new Date(dateValue);
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
};

/** Fresh fetch of every corn token + live KPI counters + the Sample 1 queue. */
export async function renderCornArrivalsQueue() {
    const tbody = document.getElementById('labCornArrivalsBody');
    const panel = document.getElementById('labCornQueuePanel');
    if (!tbody || !panel) return;
    // RBAC visibility: only the Lab Assistant / Lab Head ever see this live
    // section, so nobody else pays for the fetch.
    if (panel.style.display === 'none') return;

    let tokens = [];
    try {
        const payload = await apiCall(API_ENDPOINTS.cornTokens, 'GET');
        tokens = (Array.isArray(payload) ? payload : (payload && payload.data)) || [];
    } catch (error) {
        console.warn('[Arsal ERP][LAB][CORN] Could not load corn arrivals:', error.message);
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:14px;">Could not load the corn gate queue.</td></tr>`;
        return;
    }

    // LIVE SUMMARY COUNTERS
    const waiting = tokens.filter(t => t.status === 'Sample1_Pending_Lab');
    const inTesting = tokens.filter(t => t.status === 'Sample1_Pending_Lab');
    const clearedToday = tokens.filter(t =>
        t.sample1Lab && t.sample1Lab.result === 'Passed' && isToday(t.sample1Lab.testedAt));

    const setKpi = (id, value, tone) => {
        const el = document.getElementById(id);
        if (el) {
            el.textContent = value;
            el.className = `badge-tag ${tone}`;
        }
    };
    setKpi('labCornKpiWaiting', waiting.length, 'badge-amber');
    setKpi('labCornKpiInTesting', inTesting.length, 'badge-blue');
    setKpi('labCornKpiCleared', clearedToday.length, 'badge-green');

    // The queue: every truck logged at the gate awaiting the Sample 1 result.
    tbody.innerHTML = '';
    if (!waiting.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:14px;">No corn trucks waiting at the gate.</td></tr>`;
        return;
    }

    // Both lab identities may test; the server re-guards (lab_requisition OR
    // lab_head EDIT right) and records WHO approved.
    const canTest = auth.isLabAssistant() || auth.isLabHead();

    waiting.forEach(t => {
        const action = canTest
            ? `<div style="display:grid; grid-template-columns: repeat(4, 1fr); gap:4px; max-width:340px; margin:0 auto 6px auto; font-size:11px;">
                   <input type="number" id="labs1m_${t.tokenNumber}" placeholder="Moisture %" min="0" max="100" step="0.1" style="padding:4px;">
                   <input type="number" id="labs1mo_${t.tokenNumber}" placeholder="Mold %" min="0" max="100" step="0.1" style="padding:4px;">
                   <select id="labs1h_${t.tokenNumber}" style="padding:4px;">
                       <option value="false">Not Heated</option>
                       <option value="true">Heated</option>
                   </select>
                   <input type="number" id="labs1b_${t.tokenNumber}" placeholder="Broken %" min="0" max="100" step="0.1" style="padding:4px;">
               </div>
               <button onclick="testCornSample1FromLab('${t.tokenNumber}', 'Passed')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                   <i class="fa-solid fa-check"></i> Approve
               </button>
               <button onclick="testCornSample1FromLab('${t.tokenNumber}', 'Rejected')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800; margin-left:4px;">
                   <i class="fa-solid fa-xmark"></i> Reject
               </button>`
            : `<span class="badge-tag" style="background:#94a3b8; color:#fff; font-size:10px;"><i class="fa-solid fa-hourglass-half"></i> Awaiting sample entry</span>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}</td>
                <td style="font-size:12px;">${t.supplierName}</td>
                <td style="font-size:11px; color:#64748b;">${new Date(t.createdAt).toLocaleString()}</td>
                <td style="font-size:12px; color:#7c3aed;"><i class="fa-solid fa-flask"></i> 3kg sample at the gate</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/**
 * Lab-portal Sample 1 decision (queue input ids are prefixed "labs1" so they
 * never collide with the Corn module's own inputs). Emits CORN_TOKEN_CHANGED
 * so the app shell refreshes the Gate/Ahmad + Corn dashboards live.
 */
export async function testCornSample1FromLab(tokenNumber, decision) {
    if (!auth.getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!auth.isLabAssistant() && !auth.isLabHead()) {
        alert('SECURITY ALERT: Only the Lab Assistant or Lab Head can test corn samples.');
        return;
    }

    const val = (id) => document.getElementById(id);
    const payload = {
        moisture: Number(val(`labs1m_${tokenNumber}`) ? val(`labs1m_${tokenNumber}`).value : NaN),
        mold: Number(val(`labs1mo_${tokenNumber}`) ? val(`labs1mo_${tokenNumber}`).value : NaN),
        heated: val(`labs1h_${tokenNumber}`) ? val(`labs1h_${tokenNumber}`).value === 'true' : false,
        broken: Number(val(`labs1b_${tokenNumber}`) ? val(`labs1b_${tokenNumber}`).value : NaN),
        decision
    };
    if ([payload.moisture, payload.mold, payload.broken].some(v => !Number.isFinite(v) || v < 0)) {
        alert('Enter Moisture, Mold and Broken percentages (0-100) before deciding.');
        return;
    }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/sample1`, 'PUT', payload);

        await renderCornArrivalsQueue();   // drop the decided row from the queue
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        const approver = auth.isLabHead() ? 'Lab Head' : 'Lab Assistant';
        window.showToast?.(decision === 'Passed' ? 'Sample 1 Approved' : 'Sample 1 Rejected',
            `${tokenNumber}: ${decision === 'Passed' ? `approved by ${approver} (${auth.getCurrentUser().username}) - sent to the Weighbridge` : 'rejected - truck turned away at the gate'}.`, 'success');
    } catch (error) {
        notifyApiFailure(`Testing Sample 1 for ${tokenNumber}`, error);
    }
}
