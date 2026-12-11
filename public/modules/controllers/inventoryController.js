/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/inventoryController.js
 * --------------------------------------------------------------------------
 * Owns every DOM event handler + renderer of the "Inventory & Store" module
 * (view #3 in index.html):
 *
 *   - Store Live Summary cards        (storeSummaryStats, analytics endpoint)
 *   - Add / Edit stock item form      (#inventoryForm  -> POST / PUT /inventory)
 *   - Live store stock listing        (#inventoryTableBody, category tabs,
 *                                      global search, quick +/- adjustments)
 *   - Department requisitions         (#reqDept, REQ forms, issue/confirm flow)
 *   - Store issuance slips (print)    (#printSlipContent)
 *
 * Rules it inherits from the migration notes (see modules/api.js):
 *   * Server-first writes: payload -> await HTTP -> commit to store -> render.
 *     If the apiCall fails, the cache and UI are untouched.
 *   * Every state-changing action is gated by an auth.js guard FIRST.
 *
 * Cross-module side effects (reports, gate pending list, department logs,
 * notification bell) are announced through the events bus - this controller
 * never renders another module's DOM.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, recordUrl, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireStoreAdmin, requireLoggedIn, getCurrentUser, isStoreAdmin, hasEditRight } from '../auth.js';
import { emit, EVENTS } from '../events.js';
import { exportToExcel, htmlTableToData } from '../../js/utils/reportGenerator.js';

// UI state local to this module.
let currentStoreCategory = 'ALL';

// Guards a slow summary response from overwriting a newer one.
let storeSummaryRequestId = 0;

// ===========================================================================
// STORE LIVE SUMMARY (KPI cards - aggregated in MongoDB via the analytics API)
// ===========================================================================

export async function renderStoreSummary() {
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
        // 'Approved_By_Head' demands are ready to issue; 'Pending Store Issuance'
        // is the legacy status of pre-gate records awaiting head approval.
        const pendingReqCount = store.getRequisitions()
            .filter(r => r.status === 'Approved_By_Head' || r.status === 'Pending Store Issuance').length;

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

// ===========================================================================
// ADD / EDIT STOCK ITEM
// ===========================================================================

/**
 * Add or update a stock item.
 *   - edit mode  -> PUT /api/v1/inventory/:id
 *   - insert mode-> POST /api/v1/inventory
 * The grid and the KPI cards are refreshed only after the server confirms.
 */
export async function handleInventorySubmit(e) {
    e.preventDefault();
    if (!requireStoreAdmin('Saving a stock item')) return;

    const inventory = store.getInventory();
    let editIdx = parseInt(document.getElementById('editItemIdx').value);

    let codeInput = document.getElementById('itemCodeInput').value.trim();
    let sku = document.getElementById('itemSKU').value.trim();
    let category = document.getElementById('itemCategory').value;
    let rack = document.getElementById('itemRack').value.trim();
    let qty = parseInt(document.getElementById('itemQty').value) || 0;
    let minQty = parseInt(document.getElementById('itemMinQty').value) || 5;
    let price = parseFloat(document.getElementById('itemPrice').value) || 0;

    let existing = store.findWhere('inventory', i => i.code === codeInput);

    if (editIdx >= 0) {
        let currentItem = inventory[editIdx];
        if (!currentItem) return;

        let payload = { ...currentItem, code: codeInput, sku, category, rack, qty, minQty, price };

        try {
            // NB: `currentItem` still holds the ORIGINAL code at this point, so
            // the PUT is addressed by the item's current key even when the
            // user is changing that code. The cache is only replaced afterwards.
            const updated = await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', currentItem), 'PUT', payload);
            store.replaceWhere('inventory', i => i === currentItem, (updated && typeof updated === 'object') ? updated : payload);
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
            store.push('inventory', (created && typeof created === 'object') ? created : payload);
        } catch (error) {
            notifyApiFailure(`Adding item [${codeInput}]`, error);
            return;
        }
    }

    resetStoreForm();
    // The app shell re-renders the grid, KPI cards, reports and any other
    // dependent module when it receives STORE_CHANGED.
    emit(EVENTS.STORE_CHANGED, { code: codeInput });

    alert('Stock updated successfully!');
}

export function resetStoreForm() {
    document.getElementById('inventoryForm').reset();
    document.getElementById('editItemIdx').value = "-1";
    document.getElementById('storeFormTitle').innerHTML = `<i class="fa-solid fa-box-open"></i> Add Stock / Material Item`;
    document.getElementById('storeSubmitBtn').innerHTML = `<i class="fa-solid fa-plus-circle"></i> Save Stock Item`;
    document.getElementById('storeCancelEditBtn').style.display = 'none';
}

export function filterStoreCategory(catName, btnEl) {
    currentStoreCategory = catName;
    document.querySelectorAll('#categoryTabs .tab-btn').forEach(btn => btn.classList.remove('active'));
    btnEl.classList.add('active');
    renderInventory();
}

// ===========================================================================
// LIVE STORE LISTING
// ===========================================================================

export function renderInventory() {
    let tbody = document.getElementById('inventoryTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    let globalSearchInput = document.getElementById('storeGlobalSearch');
    let searchQuery = globalSearchInput ? globalSearchInput.value.trim().toLowerCase() : "";

    let storeAdminFlag = isStoreAdmin();

    store.getInventory().forEach((item, idx) => {
        let matchCategory = (currentStoreCategory === 'ALL' || item.category === currentStoreCategory);
        let matchSearch = searchQuery === "" || item.code.toLowerCase().includes(searchQuery) || item.sku.toLowerCase().includes(searchQuery);

        if (matchCategory && matchSearch) {
            let isLowStock = item.qty <= (item.minQty || 10);
            let alertBadge = isLowStock
                ? `<span class="badge-tag badge-red"><i class="fa-solid fa-triangle-exclamation"></i> Low (${item.qty})</span>`
                : `<span class="badge-tag badge-green"><i class="fa-solid fa-circle-check"></i> In Stock</span>`;

            let opsCol = storeAdminFlag ? `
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

/** Export the current inventory stock listing to Excel. */
export function exportInventoryToExcel() {
    if (!requireStoreAdmin('Exporting inventory to Excel')) return;

    const table = document.getElementById('inventoryTableBody')?.closest('table');
    if (!table) { alert('Inventory table not found.'); return; }

    const data = htmlTableToData(table);
    if (!data.length) {
        alert('No inventory data to export.');
        return;
    }

    try {
        exportToExcel({
            data,
            sheetName: 'Inventory Store',
            filename: 'inventory_store_export'
        });
    } catch (error) {
        notifyApiFailure('Exporting inventory to Excel', error);
    }
}

/** Quick +/- stock adjustment -> PUT /api/v1/inventory/:id */

/**
 * Quick +/- stock adjustment -> PUT /api/v1/inventory/:id
 * The on-hand quantity is validated locally first (unchanged business rule),
 * then persisted, then applied to the cache.
 */
export async function adjustStock(idx, qtyChange) {
    if (!requireStoreAdmin('Adjusting stock')) return;

    let item = store.getInventory()[idx];
    if (!item) return;

    let newQty = Number(item.qty) + qtyChange;
    if (newQty < 0) return alert("Stock cannot go below 0!");

    try {
        await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', item), 'PUT', Object.assign({}, item, { qty: newQty }));

        store.patchWhere('inventory', i => i === item, { qty: newQty });
        emit(EVENTS.STORE_CHANGED, { code: item.code, qty: newQty });
        window.showToast?.('Stock Adjusted', `${item.code}: qty changed by ${qtyChange > 0 ? '+' : ''}${qtyChange} (now ${newQty})`, qtyChange > 0 ? 'success' : 'warning');
    } catch (error) {
        notifyApiFailure(`Adjusting stock for [${item.code}]`, error);
    }
}

export function editStoreItem(idx) {
    let item = store.getInventory()[idx];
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
export async function deleteStoreItem(idx) {
    if (!requireStoreAdmin('Deleting a stock item')) return;

    let item = store.getInventory()[idx];
    if (!item) return;
    if (!confirm(`Delete item?`)) return;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.inventory, 'inventory', item), 'DELETE');

        store.removeWhere('inventory', i => i === item);
        emit(EVENTS.STORE_CHANGED, { code: item.code, deleted: true });
    } catch (error) {
        notifyApiFailure(`Deleting item [${item.code}]`, error);
    }
}

// ===========================================================================
// DEPARTMENT REQUISITIONS & STORE ISSUANCE
// ===========================================================================

/** POST /api/v1/requisitions */
export async function handleRequisitionSubmit(e) {
    e.preventDefault();
    const user = getCurrentUser();
    let requester = user ? user.username : document.getElementById('reqUser').value.trim();
    let dept = document.getElementById('reqDept').value;

    let inputCode = document.getElementById('searchItemCode') ? document.getElementById('searchItemCode').value.trim().toLowerCase() : "";
    let inputName = document.getElementById('searchItemName') ? document.getElementById('searchItemName').value.trim().toLowerCase() : "";

    if (!inputCode && !inputName) {
        alert("Please enter either an Item Code or Item Name to search!");
        return;
    }

    let stockItem = store.findWhere('inventory', i => {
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
        user: requester, dept, itemCode: stockItem.code, itemName: stockItem.sku, qty,
        // WORKFLOW: a department requisition ALWAYS starts at the Lab Head's
        // approval gate - the server forces this too, whatever is sent here.
        status: 'Pending_Head_Approval', departmentAccepted: false
    };

    try {
        const created = await apiCall(API_ENDPOINTS.requisitions, 'POST', reqObj);
        store.push('requisitions', (created && typeof created === 'object') ? created : reqObj);

        e.target.reset();
        emit(EVENTS.REQUISITIONS_CHANGED, { id: reqObj.id, status: reqObj.status });

        alert("Requisition submitted successfully!\nIt is now PENDING HEAD APPROVAL - the Lab Head (nadeem.tahir) must approve it before the Store can issue the items.");
    } catch (error) {
        notifyApiFailure('Submitting the requisition', error);
    }
}

/** Who may act on the head-approval gate: the Lab Head or a SUPERADMIN. */
function isHeadApprover() {
    return hasEditRight('lab_head');
}

/**
 * LAB HEAD APPROVAL GATE - PUT /api/v1/requisitions/:id/approve
 * Moves 'Pending_Head_Approval' (or legacy unapproved 'Pending Store
 * Issuance') to 'Approved_By_Head'. Only then does the Store see Issue.
 */
export async function approveDepartmentRequisition(reqId) {
    if (!requireLoggedIn('Approving a requisition')) return;
    if (!isHeadApprover()) {
        alert('SECURITY ALERT: Only the Lab Head can approve or reject requisitions.');
        return;
    }
    const req = store.findWhere('requisitions', r => r.id === reqId);
    if (!req) return;

    if (!window.confirm(`Approve requisition ${reqId}?\n${req.qty} x [${req.itemCode}] ${req.itemName} for ${req.dept}.\nThe Store will be notified to issue the items.`)) return;

    try {
        const updated = await apiCall(`${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/approve`, 'PUT', {});
        store.patchWhere('requisitions', r => r.id === reqId, updated);
        renderRequisitions();
        emit(EVENTS.REQUISITIONS_CHANGED, { id: reqId, status: updated.status });
        window.showToast?.('Requisition Approved', `${reqId} moved to the Store issuance queue.`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving requisition ${reqId}`, error);
    }
}

/** LAB HEAD REJECTION - PUT /api/v1/requisitions/:id/reject */
export async function rejectDepartmentRequisition(reqId) {
    if (!requireLoggedIn('Rejecting a requisition')) return;
    if (!isHeadApprover()) {
        alert('SECURITY ALERT: Only the Lab Head can approve or reject requisitions.');
        return;
    }
    const req = store.findWhere('requisitions', r => r.id === reqId);
    if (!req) return;

    const reason = window.prompt(`Reject requisition ${reqId}? Optional reason for ${req.user}:`) ;
    if (reason === null) return;   // cancelled

    try {
        const updated = await apiCall(`${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/reject`, 'PUT', { reason: reason || '' });
        store.patchWhere('requisitions', r => r.id === reqId, updated);
        renderRequisitions();
        emit(EVENTS.REQUISITIONS_CHANGED, { id: reqId, status: updated.status });
        window.showToast?.('Requisition Rejected', `${reqId} was rejected by the Lab Head.`, 'info');
    } catch (error) {
        notifyApiFailure(`Rejecting requisition ${reqId}`, error);
    }
}

export function renderRequisitions() {
    let tbody = document.getElementById('requisitionTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    let storeAdminFlag = isStoreAdmin();
    let headApproverFlag = isHeadApprover();
    const me = getCurrentUser();
    const myName = me ? me.username : '';
    const iAmSuper = me ? me.role === 'SUPERADMIN' : false;

    // Status vocabulary: 'Issued_Pending_Receipt' is the live handover state,
    // 'Issued' its legacy synonym, 'Completed_Received' the closed loop.
    const isIssuedPendingReceipt = (r) => r.status === 'Issued_Pending_Receipt' || (r.status === 'Issued' && !r.departmentAccepted);

    store.getRequisitions().forEach((r, idx) => {
        let actionHTML = '';

        // LEGACY REPAIR: requisitions created before the head-approval gate
        // may still sit unissued in 'Pending Store Issuance' - the Lab Head
        // must decide on those too before the Store can issue them.
        const awaitingHeadDecision = r.status === 'Pending_Head_Approval'
            || (r.status === 'Pending Store Issuance' && !r.issuedBy);

        const iAmRequester = r.user === myName || iAmSuper;
        const receivedBadge = (r.status === 'Completed_Received')
            ? `<span class="badge-tag badge-green" title="Receipt confirmed by ${r.receivedBy || r.user}">Received by ${r.receivedBy || r.user}</span>`
            : `<span class="badge-tag badge-green">Completed</span>`;

        if (awaitingHeadDecision && headApproverFlag) {
            // LAB HEAD QUEUE: green Approve / red Reject.
            actionHTML = `
                <div style="display:flex; gap:5px; justify-content:center;">
                    <button onclick="approveDepartmentRequisition('${r.id}')" class="btn-success" style="padding:4px 10px; font-size:11px; font-weight:800;"><i class="fa-solid fa-check"></i> Approve</button>
                    <button onclick="rejectDepartmentRequisition('${r.id}')" class="btn-secondary" style="padding:4px 10px; font-size:11px; font-weight:800; background:#dc2626; color:#fff; border-color:#dc2626;"><i class="fa-solid fa-xmark"></i> Reject</button>
                </div>`;
        } else if (r.status === 'Approved_By_Head' && storeAdminFlag) {
            // STORE: Issue appears ONLY after head approval. No Approve/Reject here.
            actionHTML = `<button onclick="issueRequisitionItem('${r.id}')" class="btn-primary" style="padding:4px 10px; font-size:11px; font-weight:800;"><i class="fa-solid fa-box-check"></i> Issue / Handover Items</button>`;
        } else if (isIssuedPendingReceipt(r) && iAmRequester) {
            // REQUESTER HANDOVER CHECKPOINT: prominent confirm / report buttons.
            actionHTML = `
                <div style="display:flex; gap:5px; justify-content:center; align-items:center;">
                    <button onclick="confirmDepartmentReceipt('${r.id}')" class="btn-success" style="padding:6px 12px; font-size:11px; font-weight:800; box-shadow:0 0 0 2px #16a34a55;"><i class="fa-solid fa-hand-holding-heart"></i> Confirm Received</button>
                    <button onclick="reportDepartmentIssue('${r.id}')" class="btn-secondary" style="padding:6px 10px; font-size:11px; font-weight:800; background:#dc2626; color:#fff; border-color:#dc2626;"><i class="fa-solid fa-triangle-exclamation"></i> Report Issue / Not Received</button>
                </div>`;
        } else if (r.status === 'Completed_Received' || (r.departmentAccepted && r.status === 'Completed & Verified')) {
            actionHTML = `
                <div style="display:flex; gap:5px; justify-content:center;">
                    <button onclick="printIssuanceSlip('${r.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#0284c7;"><i class="fa-solid fa-print"></i> Print Slip</button>
                </div>
            `;
        } else if (isIssuedPendingReceipt(r)) {
            // Store / others: the ball is in the requester's court.
            actionHTML = `
                <div style="display:flex; gap:5px; justify-content:center; align-items:center;">
                    <button onclick="printIssuanceSlip('${r.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#0284c7;"><i class="fa-solid fa-print"></i> Print Slip</button>
                    <span class="badge-tag badge-amber">Awaiting receipt confirmation by ${r.user}</span>
                </div>
            `;
        } else {
            actionHTML = `<span class="badge-tag ${r.status === 'Rejected_By_Head' ? 'badge-red' : r.status === 'Issue_Reported' ? 'badge-amber' : 'badge-blue'}">${r.status}</span>`;
        }

        // STATUS COLUMN: the Store Issuance log badge - "Received by rehan".
        let statusLabel = r.departmentAccepted && r.status === 'Completed & Verified' ? 'Completed' : r.status;
        let statusBadgeClass = r.status === 'Completed_Received' ? 'badge-green'
            : r.status === 'Approved_By_Head' ? 'badge-green'
            : r.status === 'Rejected_By_Head' ? 'badge-red'
            : r.status === 'Issued_Pending_Receipt' || r.status === 'Issued' ? 'badge-amber'
            : r.status === 'Issue_Reported' ? 'badge-amber'
            : r.departmentAccepted ? 'badge-green' : 'badge-blue';
        if (r.status === 'Completed_Received' && (storeAdminFlag || headApproverFlag || iAmSuper)) {
            statusLabel = `Received by ${r.receivedBy || r.user}`;
        }

        tbody.innerHTML += `
            <tr>
                <td><strong>${r.id}</strong></td>
                <td>${r.user}</td>
                <td><span class="badge-tag badge-purple">${r.dept}</span></td>
                <td><strong>[${r.itemCode}]</strong> ${r.itemName}</td>
                <td><strong>${r.qty}</strong></td>
                <td><span class="badge-tag ${statusBadgeClass}">${statusLabel}</span></td>
                <td style="text-align:center;">${actionHTML}</td>
            </tr>
        `;
    });
}

/**
 * LAB HEAD APPROVAL QUEUE rendered inside the Quality Control module
 * (called by qcController.renderQC). Same data + actions as the
 * "Requisitions & Store Issuance Logs" table, scoped to the head's desk.
 */
export function renderHeadApprovalQueue() {
    const panel = document.getElementById('qcHeadApprovalPanel');
    const tbody = document.getElementById('qcHeadApprovalBody');
    if (!panel || !tbody) return;

    if (!isHeadApprover()) {
        panel.style.display = 'none';
        return;
    }
    panel.style.display = 'block';

    const pending = store.getRequisitions().filter(r =>
        r.status === 'Pending_Head_Approval'
        || (r.status === 'Pending Store Issuance' && !r.issuedBy)
        || r.status === 'Approved_By_Head'
        || r.status === 'Rejected_By_Head');

    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No requisitions awaiting a head decision.</td></tr>`;
        return;
    }

    tbody.innerHTML = pending.map(r => {
        const awaiting = r.status === 'Pending_Head_Approval'
            || (r.status === 'Pending Store Issuance' && !r.issuedBy);
        const statusBadge = r.status === 'Approved_By_Head' ? 'badge-green'
            : r.status === 'Rejected_By_Head' ? 'badge-red' : 'badge-amber';
        const actions = awaiting
            ? `<div style="display:flex; gap:5px; justify-content:center;">
                   <button onclick="approveDepartmentRequisition('${r.id}')" class="btn-success" style="padding:4px 10px; font-size:11px; font-weight:800;"><i class="fa-solid fa-check"></i> Approve</button>
                   <button onclick="rejectDepartmentRequisition('${r.id}')" class="btn-secondary" style="padding:4px 10px; font-size:11px; font-weight:800; background:#dc2626; color:#fff; border-color:#dc2626;"><i class="fa-solid fa-xmark"></i> Reject</button>
               </div>`
            : `<span class="badge-tag ${statusBadge}">${r.status}</span>`;
        return `<tr>
            <td><strong>${r.id}</strong></td>
            <td>${r.user}</td>
            <td><span class="badge-tag badge-purple">${r.dept}</span></td>
            <td><strong>[${r.itemCode}]</strong> ${r.itemName}</td>
            <td><strong>${r.qty}</strong></td>
            <td><span class="badge-tag ${statusBadge}">${r.status}</span></td>
            <td style="text-align:center;">${actions}</td>
        </tr>`;
    }).join('');
}

/**
 * Issuing stock from the store is ONE server-side transaction:
 *   PUT /api/v1/requisition/:id/issue
 * The backend atomically deducts stock, flips the requisition to 'Issued',
 * writes the operational log for Maintenance / Production departments and
 * notifies the requesting department - a partial failure is impossible.
 */
export async function issueRequisitionItem(reqId) {
    // Any logged-in user may RAISE a requisition, but only Store Management may
    // release the stock - this check therefore sits here, not on the submit form.
    if (!requireStoreAdmin('Issuing stock from the store', 'SECURITY ALERT: Unauthorized! Only Store Management can issue stock.')) return;

    let req = store.findWhere('requisitions', r => r.id === reqId);
    if (!req) return;

    try {
        const outcome = await apiCall(
            `${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/issue`,
            'PUT',
            {}
        );

        // Commit the transaction's authoritative result into the local cache.
        if (outcome && outcome.item) {
            const cached = store.findWhere('inventory', i => i.code === outcome.item.code);
            if (cached) store.patchWhere('inventory', i => i === cached, { qty: Number(outcome.item.qty) });
        }
        if (outcome && outcome.requisition) {
            store.patchWhere('requisitions', r => r === req, outcome.requisition);
        }

        // The same transaction touched stock, the requisition and the
        // department operational log - the shell re-renders all of them.
        emit(EVENTS.REQUISITIONS_CHANGED, { id: req.id, status: 'Issued_Pending_Receipt', department: req.dept, issued: true });
        emit(EVENTS.LOGS_CHANGED);
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        alert(`Issued ${req.qty} units of [${req.itemCode}] successfully! The requisition is now in the department log.${(req.dept && /maintenance|production|lab|construction/i.test(req.dept)) ? '\nOperational log updated for ' + req.dept + '.' : ''}`);
    } catch (error) {
        notifyApiFailure(`Issuing stock for requisition [${req.id}]`, error);
    }
}

/** PUT /api/v1/requisitions/:id - department confirms it received the material. */
export async function acceptDepartmentItem(idx) {
    if (!requireLoggedIn('Confirming a requisition receipt')) return;

    let req = store.getRequisitions()[idx];
    if (!req) return;

    try {
        await apiCall(
            recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req),
            'PUT',
            Object.assign({}, req, { departmentAccepted: true, status: 'Completed & Verified' })
        );

        store.patchWhere('requisitions', r => r === req, { departmentAccepted: true, status: 'Completed & Verified' });
        emit(EVENTS.REQUISITIONS_CHANGED, { id: req.id, status: 'Completed & Verified' });

        alert("Receipt confirmed successfully!");
    } catch (error) {
        notifyApiFailure(`Confirming receipt of requisition [${req.id}]`, error);
    }
}

/**
 * REQUESTER RECEIPT CONFIRMATION - PUT /api/v1/requisitions/:id/confirm-receipt
 * The FINAL click of the loop: the requester (e.g. rehan) confirms the issued
 * material reached them -> 'Completed_Received' + "Received by <user>" badge
 * on the Store Manager's issuance log + a live bell notification for ali.
 */
export async function confirmDepartmentReceipt(reqId) {
    if (!requireLoggedIn('Confirming receipt of the issued material')) return;

    const req = store.findWhere('requisitions', r => r.id === reqId);
    if (!req) return;

    if (!window.confirm(`Confirm that you RECEIVED ${req.qty} x [${req.itemCode}] ${req.itemName} issued against ${reqId}?`)) return;

    try {
        const updated = await apiCall(`${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/confirm-receipt`, 'PUT', {});
        store.patchWhere('requisitions', r => r.id === reqId, updated);
        renderRequisitions();
        emit(EVENTS.REQUISITIONS_CHANGED, { id: reqId, status: updated.status, confirmed: true });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Receipt Confirmed', `${reqId} closed as Completed_Received - the Store Manager has been notified.`, 'success');
    } catch (error) {
        notifyApiFailure(`Confirming receipt of requisition ${reqId}`, error);
    }
}

/** REQUESTER ISSUE REPORT - PUT /api/v1/requisitions/:id/report-issue */
export async function reportDepartmentIssue(reqId) {
    if (!requireLoggedIn('Reporting an issue with the issued material')) return;

    const req = store.findWhere('requisitions', r => r.id === reqId);
    if (!req) return;

    const note = window.prompt(`Report a problem with ${reqId} (${req.qty} x [${req.itemCode}] ${req.itemName}).\nOptional note for the Store Manager:`);
    if (note === null) return;   // cancelled

    try {
        const updated = await apiCall(`${recordUrl(API_ENDPOINTS.requisitions, 'requisitions', req)}/report-issue`, 'PUT', { note: note || '' });
        store.patchWhere('requisitions', r => r.id === reqId, updated);
        renderRequisitions();
        emit(EVENTS.REQUISITIONS_CHANGED, { id: reqId, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Issue Reported', `${reqId} flagged 'Issue_Reported' - the Store Manager has been alerted.`, 'warning');
    } catch (error) {
        notifyApiFailure(`Reporting an issue on requisition ${reqId}`, error);
    }
}

export function printIssuanceSlip(reqId) {
    let req = store.findWhere('requisitions', r => r.id === reqId);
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

// ===========================================================================
// INTERNAL REQUISITIONS (Lab Department workflow - granular RBAC)
// -------------------------------------------------------------------------
// Step 3 of the 4-step workflow lives here: the Store sees requisitions that
// are 'Approved_By_Head' and issues them. ONE atomic transaction on the
// server deducts every requested quantity from the Main Store and flips the
// status to 'Issued_By_Store' - stock and status stand or fall together.
// ===========================================================================

/** Render the 'Approved_By_Head' queue with "Issue Items" buttons. */
export function renderInternalRequisitions() {
    const tbody = document.getElementById('internalRequisitionsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const rows = store.get('labRequisitions').filter(r =>
        r.status === 'Approved_By_Head' || r.status === 'Issued_Pending_Acceptance');

    if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">
            No approved requisitions waiting for issuance.
        </td></tr>`;
        return;
    }

    rows.forEach(r => {
        const items = (r.items || []).map(i => `${i.itemName || i.itemId} × ${i.qty}`).join(', ');
        const awaiting = r.status === 'Issued_Pending_Acceptance';
        const stockLine = (r.items || []).map(i => {
            const item = store.findWhere('inventory', inv => inv.code === i.itemId);
            const qty = item ? Number(item.qty) : 0;
            const ok = qty >= i.qty;
            return `<span style="color:${ok ? '#166534' : '#b91c1c'}; font-size:11px;">${i.itemId}: stock ${qty} / need ${i.qty} ${ok ? '✓' : '✗'}</span>`;
        }).join('<br>');

        const action = awaiting
            ? `<span class="badge-tag badge-purple" style="font-size:11px;" title="The Lab has not accepted the issued items yet.">
                   <i class="fa-solid fa-hourglass-half"></i> Awaiting Lab Acceptance
               </span>`
            : `<button onclick="issueLabRequisition('${r.id}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px;">
                   <i class="fa-solid fa-boxes-packing"></i> Issue Items
               </button>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${r.id}</strong></td>
                <td style="font-size:12px;">${items}</td>
                <td style="font-size:12px;">${r.requestedByName || ''}</td>
                <td>${stockLine}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/**
 * PUT /api/v1/lab/requisitions/:id/issue - ATOMIC issuance (Store Management).
 * The server deducts every item inside one transaction; any shortfall aborts
 * the whole request, so the store can never be half-issued.
 */
export async function issueLabRequisition(reqId) {
    if (!requireStoreAdmin('Issuing internal requisition stock', 'SECURITY ALERT: Only Store Management can issue stock.')) return;

    const req = store.findWhere('labRequisitions', r => r.id === reqId);
    if (!req) return;

    if (!confirm(`Issue requisition ${reqId} from the Main Store?\n\n${(req.items || []).map(i => `${i.itemName || i.itemId} × ${i.qty}`).join('\n')}\n\nStock will be deducted atomically.`)) return;

    try {
        const outcome = await apiCall(
            `${API_ENDPOINTS.labRequisitions}/${encodeURIComponent(reqId)}/issue`,
            'PUT',
            {}
        );

        // Commit the transaction's authoritative result into the cache.
        if (outcome && outcome.requisition) {
            store.replaceWhere('labRequisitions', r => r.id === reqId, outcome.requisition);
        }
        // Stock changed server-side: pull the fresh inventory list.
        try {
            const invPayload = await apiCall(API_ENDPOINTS.inventory, 'GET');
            const items = (invPayload && invPayload.data) || [];
            store.set('inventory', items.map(i => {
                if (i) {
                    i.qty = Number(i.qty) || 0;
                    i.minQty = Number(i.minQty) || 0;
                    i.price = Number(i.price) || 0;
                }
                return i;
            }));
        } catch (refreshErr) {
            console.warn('[Arsal ERP][STORE] Could not refresh stock after issuance:', refreshErr.message);
        }

        // One transaction, several dependent views: stock, lab portal, bell.
        emit(EVENTS.STORE_CHANGED, { scope: 'internal-issue', id: reqId });
        emit(EVENTS.LAB_REQUISITION_CHANGED, { id: reqId, status: 'Issued_Pending_Acceptance' });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        alert(`Requisition ${reqId} ISSUED successfully!\n\nStock deducted for ${(req.items || []).length} item(s).\nThe Lab has been notified to accept the receipt.`);
        window.showToast?.('Items Issued', `${reqId} issued from Main Store. Status: Issued_Pending_Acceptance.`, 'success');
    } catch (error) {
        notifyApiFailure(`Issuing internal requisition [${reqId}]`, error);
    }
}

/** Reload the lab requisition cache (used when the Store view is opened). */
export async function refreshLabRequisitionCache() {
    try {
        const payload = await apiCall(API_ENDPOINTS.labRequisitions, 'GET');
        store.set('labRequisitions', (payload && payload.data) || []);
    } catch (error) {
        console.warn('[Arsal ERP][STORE] Could not refresh lab requisitions:', error.message);
    }
    renderInternalRequisitions();
}

// ===========================================================================
// EXTERNAL INWARD WORKFLOW (MATCO: Gate -> conditional QC -> auto stock)
// -------------------------------------------------------------------------
//   "Pending Gate Arrivals (Awaiting QC)"  - deliveries sitting at the QC
//     checkpoint ('Pending_QC' / 'Sample_Accepted_Pending_QC'); the store only
//     watches them here, it cannot touch them yet.
//   "Gate Inward Live Feed"                - READ-ONLY feed of every gate
//     entry. General/Consumables are auto-stocked at the gate; Raw/Fuel are
//     auto-stocked on QC clearance. Cleared goods land in Inventory without
//     any manual store action.
// ===========================================================================

/** Deliveries currently held at the QC checkpoint - visibility only. */
// ===========================================================================
// STORE -> PROCUREMENT PURCHASE DEMAND BRIDGE
// Out-of-stock items the Store Manager must ask Procurement to buy.
// ===========================================================================

export async function loadStoreDemands() {
    const tbody = document.getElementById('storeDemandBody');
    if (!tbody) return;

    try {
        const payload = await apiCall(API_ENDPOINTS.storeDemands, 'GET');
        const rows = (payload && payload.data) || [];
        tbody.innerHTML = rows.length ? rows.map((d) => {
            const items = (d.items || []).map((i) => `${i.name} × ${i.qty}`).join(', ');
            const badge = d.status === 'Ordered_By_Procurement' ? 'badge-green'
                : d.status === 'Approved_By_Head' ? 'badge-purple' : 'badge-amber';
            const raised = d.createdAt ? new Date(d.createdAt).toLocaleDateString() : '—';
            return `<tr>
                <td><strong>${d.id}</strong></td>
                <td style="font-size:12px;">${items || '—'}</td>
                <td><span class="badge-tag ${badge}" style="font-size:11px;">${String(d.status).replace(/_/g, ' ')}</span></td>
                <td style="font-size:11px; color:#64748b;">${raised}</td>
            </tr>`;
        }).join('') : '<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:14px;">No store purchase demands yet.</td></tr>';
    } catch (error) {
        tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:14px;">Could not load store purchase demands.</td></tr>';
        console.warn('[Arsal ERP][STORE] Could not load purchase demands:', error.message);
    }
}

export async function submitStoreDemand(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!requireStoreAdmin('Raising a purchase demand')) return;

    const name = (document.getElementById('storeDemandItem')?.value || '').trim();
    const qty = Number(document.getElementById('storeDemandQty')?.value) || 0;
    const notes = (document.getElementById('storeDemandNotes')?.value || '').trim();
    if (!name || qty <= 0) {
        alert('Enter an item name and a quantity greater than zero.');
        return;
    }

    try {
        const created = await apiCall(API_ENDPOINTS.storeDemands, 'POST', { items: [{ name, qty }], notes });
        window.showToast?.('Purchase Demand Sent', `${created.id} is now in Procurement's Purchase Demands queue.`, 'success');
        if (e && e.target && e.target.reset) e.target.reset();
        await loadStoreDemands();
        emit(EVENTS.PROCUREMENTS_CHANGED, { scope: 'store-demand', id: created.id });
    } catch (error) {
        notifyApiFailure('Submitting the store purchase demand', error);
    }
}

// Part 4: Pending HR Exit Clearances - Store bridge banner.
// ===========================================================================
export async function renderPendingExitClearances() {
    const tbody = document.getElementById('exitClearanceBannerBody');
    const box = document.getElementById('exitClearanceBanner');
    if (!tbody) return;
    try {
        const payload = await apiCall(API_ENDPOINTS.disciplinaryExit, 'GET');
        const rows = (payload && payload.data) || [];
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:14px;">No pending HR exit clearances.</td></tr>';
            if (box) box.style.display = 'none';
            return;
        }
        let html = '';
        for (const r of rows) {
            html += `
            <tr>
                <td><strong>${r.recordId || ''}</strong></td>
                <td style="font-size:12px;">${r.empCode || '—'}</td>
                <td style="font-size:12px;">${r.employeeName || '—'}</td>
                <td style="font-size:12px;"><span class="badge-tag badge-amber" style="font-size:11px;">${String(r.status).replace(/_/g, ' ')}</span></td>
                <td style="font-size:12px;">${r.loanBalanceCleared ? 'Cleared' : 'Pending'}</td>
                <td style="text-align:center;">
                    <button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="storeClearExit('${r.recordId}')">Confirm Assets Returned</button>
                </td>
            </tr>`;
        }
        tbody.innerHTML = html;
        if (box) box.style.display = rows.length ? '' : 'none';
    } catch (error) {
        console.warn('[Arsal ERP][STORE] Could not load pending exit clearances:', error.message);
    }
}

export function renderPendingGateArrivals() {
    const tbody = document.getElementById('pendingGateArrivalsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const atQc = store.get('gateEntries').filter(g =>
        g.status === 'Pending_QC' || g.status === 'Sample_Accepted_Pending_QC');

    if (!atQc.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No deliveries waiting at the QC checkpoint.</td></tr>`;
        return;
    }

    atQc.forEach(g => {
        const stage = g.status === 'Pending_QC'
            ? '<span class="badge-tag badge-amber" style="font-size:11px;">Awaiting sample acceptance</span>'
            : `<span class="badge-tag badge-blue" style="font-size:11px;">Sample taken by ${g.sampleAcceptedBy || 'QC'} - under inspection</span>`;
        tbody.innerHTML += `
            <tr>
                <td><strong>${g.id}</strong></td>
                <td style="font-size:12px;">${g.supplier || '—'}</td>
                <td style="font-size:12px;"><strong>[${g.assignedCode || '—'}]</strong> ${g.itemName || ''}</td>
                <td style="font-weight:700;">${g.qty}</td>
                <td>${g.poNumber ? `<span class="badge-tag badge-teal" style="font-size:10px;">${g.poNumber}</span>` : '<span style="color:#94a3b8;">—</span>'}</td>
                <td>${stage}</td>
                <td style="text-align:center;">
                    <span class="badge-tag badge-amber" style="font-size:11px;" title="The material is held at the Quality Control checkpoint - the Lab/QC portal clears it.">
                        <i class="fa-solid fa-microscope"></i> Awaiting QC
                    </span>
                </td>
            </tr>`;
    });
}

/** READ-ONLY: every gate inward entry (the store's live gate feed). */
export function renderGateFeed() {
    const tbody = document.getElementById('gateFeedBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const passes = store.get('gateEntries');
    if (!passes.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:14px;">No gate entries logged yet.</td></tr>`;
        return;
    }

    const FEED_BADGE = {
        'Pending_QC': 'badge-amber',
        'Sample_Accepted_Pending_QC': 'badge-blue',
        'QC_Cleared_Pending_Store': 'badge-purple',
        'Completed': 'badge-green',
        'Accepted': 'badge-green'
    };

    passes.forEach(g => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${g.id}</strong></td>
                <td style="font-size:12px;">${g.supplier || '—'}</td>
                <td style="font-size:12px;"><strong>[${g.assignedCode || '—'}]</strong> ${g.itemName || ''}</td>
                <td style="font-weight:700; color:#166534;">${g.qty}</td>
                <td style="font-size:11px;">${g.poNumber ? `<span class="badge-tag badge-teal" style="font-size:10px;">${g.poNumber}</span>` : '<span style="color:#94a3b8;">—</span>'}</td>
                <td style="font-size:11px;">${g.materialType || 'General/Consumables'}</td>
                <td><span class="badge-tag ${FEED_BADGE[g.status] || 'badge-blue'}" style="font-size:11px;">${g.status}</span></td>
                <td style="font-size:11px; color:#64748b;">${g.requestedBy || g.acceptedBy || '—'}</td>
            </tr>`;
    });
}

/**
 * PUT /api/v1/gate/inward/:id/receive - ATOMIC store acceptance (legacy
 * fallback). The server adds the quantities to the Main Store's Inventory
 * (matching the assigned code, else the item name, else creating the item)
 * and marks the pass 'Completed' in the same transaction.
 */
export async function receiveGateEntry(idx) {
    if (!requireStoreAdmin('Receiving stock from the gate', 'SECURITY ALERT: Only Store Management can receive stock.')) return;

    const ready = store.get('gateEntries').filter(g => g.status === 'QC_Cleared_Pending_Store');
    const pass = ready[idx];
    if (!pass) return;

    const codeInput = document.getElementById(`rCode_${idx}`);
    const assignedCode = codeInput ? codeInput.value.trim() : (pass.assignedCode || '');

    if (!confirm(`Receive pass ${pass.id} to stock?\n\n${pass.qty} x ${pass.itemName || 'item'} from ${pass.supplier || 'the supplier'}\n\n${assignedCode ? `Merges into item code [${assignedCode}]` : 'A new stock item will be created'}\nQuantities are added atomically.`)) return;

    try {
        const outcome = await apiCall(
            `${API_ENDPOINTS.gateEntries}/${encodeURIComponent(pass.id)}/receive`,
            'PUT',
            { assignedCode, targetRack: 'Rack A-1', targetCategory: 'General Store' }
        );

        if (outcome && outcome.pass) {
            store.replaceWhere('gateEntries', g => g.id === pass.id, outcome.pass);
        }

        // Stock changed server-side: pull the fresh inventory list.
        try {
            const invPayload = await apiCall(API_ENDPOINTS.inventory, 'GET');
            const items = (invPayload && invPayload.data) || [];
            store.set('inventory', items.map(i => {
                if (i) {
                    i.qty = Number(i.qty) || 0;
                    i.minQty = Number(i.minQty) || 0;
                    i.price = Number(i.price) || 0;
                }
                return i;
            }));
        } catch (refreshErr) {
            console.warn('[Arsal ERP][STORE] Could not refresh stock after receiving:', refreshErr.message);
        }

        renderPendingGateArrivals();
        renderGateFeed();

        // One transaction, several dependent views: stock, gate log, bell.
        emit(EVENTS.STORE_CHANGED, { scope: 'gate-receive', id: pass.id });
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: pass.id });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        const item = outcome && outcome.item ? outcome.item : null;
        window.showToast?.('Received to Stock', `${pass.id}: ${pass.qty} x ${pass.itemName || 'item'} ${item ? `merged into [${item.code}]` : 'received'}${item && outcome.created ? ' (new item created)' : ''}. Status: Completed.`, 'success');
    } catch (error) {
        notifyApiFailure(`Receiving pass ${pass.id} to stock`, error);
    }
}
