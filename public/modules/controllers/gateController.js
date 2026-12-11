/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/gateController.js
 * --------------------------------------------------------------------------
 * Owns every DOM handler + renderer of the "Gatekeeper Logistics" module
 * (view #2 in index.html):
 *
 *   INWARD:  gate pass entry form, cross-department pending acceptance,
 *            transaction log sheet, store acceptance (accept + stock merge),
 *            printable inward receipt.
 *   OUTWARD: returnable / non-returnable passes, tracking log, mark-as-returned,
 *            printable outward pass.
 *
 * ATOMICITY NOTES carried over from the monolith:
 *   * acceptGateInward() is ONE server transaction (PUT /gate-entries/:id/accept)
 *     that flips the pass status AND merges goods into inventory AND books the
 *     vendor invoice. The client commits the server's authoritative result into
 *     the store only after the call succeeds.
 *   * After any gate mutation the controller emits GATE_CHANGED (with the
 *     affected scope) plus STORE_CHANGED / INVOICES_CHANGED when the transaction
 *     touched those caches - the app shell re-renders all dependent views.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, recordUrl, ApiError, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireGateAccess, requireStoreAdmin, requireLoggedIn, isSuperAdmin, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';

// ===========================================================================
// SUB-TAB NAVIGATION (inward / outward logistics engines)
// ===========================================================================

export function switchGateTab(tabName) {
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

// ===========================================================================
// INWARD: ITEM DUPLICATION HEURISTIC
// ===========================================================================

/** Live feedback while the user types the item name: is it already a stock item? */
export function checkGateItemExists(val) {
    let query = val.trim().toLowerCase();
    let matchMsg = document.getElementById('gateItemMatchMsg');
    let codeInput = document.getElementById('gateItemCode');
    if (!matchMsg || !codeInput) return;

    if (query === "") {
        matchMsg.innerText = "";
        return;
    }

    let found = store.findWhere('inventory', i => i.sku.toLowerCase().includes(query) || i.code.toLowerCase() === query);
    if (found) {
        codeInput.value = found.code;
        matchMsg.innerHTML = `<i class="fa-solid fa-circle-check"></i> Exists in Store! (Code: ${found.code})`;
    } else {
        matchMsg.innerHTML = `<i class="fa-solid fa-circle-plus"></i> New Item - Assign Code`;
    }
}

// ===========================================================================
// INWARD: PO-LINKED DELIVERY (Feature 3)
// ===========================================================================

/** Active POs (Approved_Issued / Partially_Received) for the inward dropdown. */
let gatePoOptions = [];

export async function loadGatePoOptions() {
    try {
        const payload = await apiCall(API_ENDPOINTS.gatePoOptions, 'GET');
        gatePoOptions = (payload && payload.data) || [];
    } catch (error) {
        gatePoOptions = [];
        console.warn('[Arsal ERP][GATE] Could not load purchase order options:', error.message);
    }
    renderGatePoOptions();
}

function renderGatePoOptions() {
    const select = document.getElementById('gatePoLink');
    if (!select) return;
    const current = select.value;
    select.innerHTML = '<option value="">No PO - direct / non-PO delivery</option>' + gatePoOptions.map((po) =>
        `<option value="${po.poNumber}">${po.poNumber} — ${po.vendorName} (Remaining ${po.remainingQty} / ${po.orderedQty})</option>`
    ).join('');
    select.value = gatePoOptions.some((po) => po.poNumber === current) ? current : '';
    onGatePoLinkChange();
}

/** Shows Ordered / Received / Remaining and pre-fills the delivery fields. */
export function onGatePoLinkChange() {
    const select = document.getElementById('gatePoLink');
    const info = document.getElementById('gatePoInfo');
    if (!select) return;

    const po = gatePoOptions.find((p) => p.poNumber === select.value);
    if (!po) {
        if (info) info.textContent = '';
        return;
    }

    const firstItem = (po.items || [])[0] || {};
    if (info) {
        info.innerHTML = `<i class="fa-solid fa-circle-info"></i> Ordered: <strong>${po.orderedQty}</strong> · ` +
            `Already Received: <strong>${po.receivedQty}</strong> · ` +
            `Remaining: <strong style="color:#b91c1c;">${po.remainingQty}</strong> — deliveries above the remaining quantity are BLOCKED.`;
    }

    const supplierEl = document.getElementById('gateSupplier');
    if (supplierEl && !supplierEl.value.trim()) supplierEl.value = po.vendorName || '';
    const itemEl = document.getElementById('gateItemName');
    if (itemEl && !itemEl.value.trim()) itemEl.value = firstItem.itemName || '';
    const codeEl = document.getElementById('gateItemCode');
    if (codeEl && !codeEl.value.trim()) codeEl.value = firstItem.itemCode || '';
    const qtyEl = document.getElementById('gateQty');
    if (qtyEl && !Number(qtyEl.value)) qtyEl.value = po.remainingQty;
}

// ===========================================================================
// INWARD: GATE PASS CREATION
// ===========================================================================

/**
 * POST /api/v1/gate-entries
 * The pass is generated on the server when possible; the legacy client-side
 * pass id is kept as a fallback so the printed slips keep working.
 */
export async function handleGateEntrySubmit(e) {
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
    // MATCO WORKFLOW - Stage 2: material type drives conditional QC on the
    // server (Raw/Fuel -> Pending_QC; General/Consumables -> auto-stocked).
    let materialTypeEl = document.getElementById('gateMaterialType');
    let materialType = materialTypeEl ? materialTypeEl.value : 'General/Consumables';
    let qty = parseInt(document.getElementById('gateQty').value) || 0;
    let price = parseFloat(document.getElementById('gatePrice').value) || 0;
    let timestamp = new Date().toLocaleString();
    // FEATURE 3: optional link to an issued PO (over-delivery is blocked server-side).
    let poLinkEl = document.getElementById('gatePoLink');
    let poNumber = poLinkEl ? poLinkEl.value : '';

    let passId = 'GIN-' + Math.floor(1000 + Math.random() * 9000);

    // MATCO - conditional QC is decided by the SERVER from materialType:
    //   Raw/Fuel (store-bound)        -> Pending_QC
    //   General/Consumables (store)   -> Completed + auto-stocked
    //   department-bound destinations -> Pending Dept Ack (legacy flow)
    let status = (destination === 'Main Store' || destination === 'Raw Warehouse')
        ? 'Pending_QC'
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
        materialType,
        assignedCode: itemCode,
        qty,
        price,
        status,
        poNumber: poNumber || undefined
    };

    try {
        // Persist first...
        const created = await apiCall(API_ENDPOINTS.gateEntries, 'POST', gateObj);
        // ...then commit to the in-memory cache and let the shell re-render.
        store.push('gateEntries', created && typeof created === 'object' ? created : gateObj);

        // GENERAL/CONSUMABLES: the server already auto-stocked the delivery -
        // pull the fresh inventory list so the store sees the new quantities.
        const isStoreBound = destination === 'Main Store' || destination === 'Raw Warehouse';
        if (created && typeof created === 'object' && isStoreBound && created.materialType === 'General/Consumables' && created.status === 'Completed') {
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
                emit(EVENTS.STORE_CHANGED, { scope: 'gate-auto-stock', id: passId });
                window.showToast?.('Auto-Stocked by Gate', `${passId}: General/Consumables skip QC - ${qty} x ${itemName || 'item'} landed in the Store Inventory automatically.`, 'success');
            } catch (refreshErr) {
                console.warn('[Arsal ERP][GATE] Could not refresh stock after auto-stocking:', refreshErr.message);
            }
        } else if (created && typeof created === 'object' && isStoreBound) {
            window.showToast?.('Sent to QC', `${passId}: ${created.materialType || materialType} - the delivery is waiting for Lab/QC inspection.`, 'info');
        }

        e.target.reset();
        let matchMsg = document.getElementById('gateItemMatchMsg');
        if (matchMsg) matchMsg.innerText = "";

        // Refresh the PO dropdown: remaining quantities (and statuses) changed.
        loadGatePoOptions();

        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: passId });

        alert(`Gate Inward Pass [${passId}] Generated Successfully!\nMaterial Type: ${created && created.materialType ? created.materialType : materialType}${poNumber ? `\nLinked PO: ${poNumber} (received qty updated)` : ''}`);
    } catch (error) {
        notifyApiFailure('Saving the gate inward pass', error);
    }
}

// ===========================================================================
// INWARD: RENDERING (log sheet + two acceptance queues)
// ===========================================================================

export function renderGateEntries() {
    let tbody = document.getElementById('gateTableBody');
    let pendingTbody = document.getElementById('gatePendingTableBody');
    let deptPendingTbody = document.getElementById('deptPendingTableBody');

    if (tbody) tbody.innerHTML = '';
    if (pendingTbody) pendingTbody.innerHTML = '';
    if (deptPendingTbody) deptPendingTbody.innerHTML = '';

    store.get('gateEntries').forEach((g, idx) => {
        // Render Inward Log Sheet
        if (tbody) {
            let statusBadge = 'badge-red';
            let statusLabel = g.status;
            if (g.status === 'Accepted' || (g.status && g.status.startsWith('Accepted by')) || g.status === 'Completed') {
                statusBadge = 'badge-green';
            } else if (g.status === 'QC_Cleared_Pending_Store') {
                statusBadge = 'badge-purple';
                statusLabel = 'QC Cleared - Ready for Store Acceptance';
            } else if (g.status === 'Sample_Accepted_Pending_QC') {
                statusBadge = 'badge-sky';
                statusLabel = 'Sample Accepted - Under QC';
            } else if (g.status === 'Pending_QC') {
                statusBadge = 'badge-amber';
                statusLabel = 'Pending QC';
            } else if (g.status && g.status.includes('Pending Store')) {
                // This exact status is the QC module's work queue: the material
                // is held at the Quality Control checkpoint, not yet accepted.
                statusBadge = 'badge-amber';
                statusLabel = 'Awaiting QC Inspection';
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
                    <td>${g.poNumber ? `<span class="badge-tag badge-teal" title="Linked Purchase Order">${g.poNumber}</span>` : '<span style="color:#94a3b8;">—</span>'}</td>
                    <td><span class="badge-tag badge-blue">${g.destination}</span></td>
                    <td><span class="badge-tag ${statusBadge}" ${statusLabel !== g.status ? `title="Held at the Quality Control checkpoint - inspect in the QC module before store acceptance"` : ''}>${statusLabel}</span></td>
                    <td style="text-align:center;">
                        <div style="display:flex; gap:5px; justify-content:center;">
                            <button onclick="printInwardSlip('${g.id}')" class="btn-secondary" style="padding:4px 8px; font-size:11px; background:#0284c7;">
                                <i class="fa-solid fa-print"></i> Print Slip
                            </button>
                            ${isSuperAdmin() ? `
                                <button onclick="openEditGateInward('${g.id}')" class="btn-secondary" title="Admin only: edit this historical transaction" style="padding:4px 8px; font-size:11px; background:#2563eb;">
                                    <i class="fa-solid fa-pen-to-square"></i> Edit
                                </button>
                                <button onclick="deleteGateInward('${g.id}')" class="btn-secondary" title="Admin only: delete this historical transaction" style="padding:4px 8px; font-size:11px; background:#dc2626;">
                                    <i class="fa-solid fa-trash"></i> Delete
                                </button>` : ''}
                        </div>
                    </td>
                </tr>
            `;
        }

        // Render Store Acceptance Queue (for Main Store / Raw Warehouse)
        if (pendingTbody && (g.destination === 'Main Store' || g.destination === 'Raw Warehouse') && g.status === 'Pending Store Acceptance') {
            let matchStoreItem = store.findWhere('inventory', i =>
                i.code.toLowerCase().trim() === g.assignedCode.toLowerCase().trim() ||
                i.sku.toLowerCase().trim() === g.itemName.toLowerCase().trim());
            let matchInfoHtml = matchStoreItem
                ? `<br><small style="color:#16a34a; font-weight:bold;"><i class="fa-solid fa-circle-check"></i> Exists: [${matchStoreItem.code}]</small>`
                : `<br><small style="color:#d97706;"><i class="fa-solid fa-circle-plus"></i> New Item</small>`;

            // Check whether this pass is already dispatched to the QC work
            // queue. If so, the material is physically held at the QC
            // checkpoint - the Store team must NOT accept it directly; only
            // the QC module's inspect transaction can clear it into inventory.
            const isInQcQueue = !!store.findWhere('qcTasks', t => String(t.id) === String(g.id));

            const actionCell = isInQcQueue
                ? `<div style="display:flex; flex-direction:column; align-items:center; gap:4px;">
                        <span class="badge-tag badge-amber"
                              style="font-size:12px; padding:6px 10px; display:inline-flex; align-items:center; gap:5px;"
                              title="This delivery is held at the Quality Control checkpoint. A QC officer must inspect it before it can enter the Main Store. Go to the QC module to process this pass.">
                            <i class="fa-solid fa-microscope"></i> Awaiting QC Inspection
                        </span>
                        <small style="color:#78350f; font-size:10px; text-align:center; max-width:160px;">
                            Cannot accept directly &mdash; material is at the QC checkpoint.
                        </small>
                   </div>`
                : `<div style="display:flex; flex-direction:column; align-items:center; gap:4px;">
                        <button onclick="acceptGateInward(${idx})" class="btn-success"
                                style="padding:4px 8px; font-size:11px;"
                                title="Direct acceptance books the merge + vendor invoice in one transaction - the QC checkpoint does the same for inspected passes">
                            <i class="fa-solid fa-circle-check"></i> Accept &amp; Merge
                        </button>
                   </div>`;

            pendingTbody.innerHTML += `
                <tr>
                    <td><strong>${g.id}</strong></td>
                    <td>${g.supplier}</td>
                    <td><strong>${g.itemName}</strong> ${matchInfoHtml}</td>
                    <td><strong>${g.qty}</strong></td>
                    <td><input type="text" id="code_${idx}" value="${g.assignedCode}" style="width:90px; padding:3px; font-weight:bold;" ${isInQcQueue ? 'disabled title="Locked - pass is under QC inspection"' : ''}></td>
                    <td><input type="text" id="rack_${idx}" value="${matchStoreItem ? matchStoreItem.rack : 'Rack A-1'}" style="width:90px; padding:3px;" ${isInQcQueue ? 'disabled' : ''}></td>
                    <td>
                        <select id="cat_${idx}" style="padding:3px;" ${isInQcQueue ? 'disabled' : ''}>
                            <option value="General Store" ${matchStoreItem && matchStoreItem.category==='General Store'?'selected':''}>General Store</option>
                            <option value="Raw Material" ${matchStoreItem && matchStoreItem.category==='Raw Material'?'selected':''}>Raw Material</option>
                            <option value="Spare Parts" ${matchStoreItem && matchStoreItem.category==='Spare Parts'?'selected':''}>Spare Parts</option>
                            <option value="Finished Goods" ${matchStoreItem && matchStoreItem.category==='Finished Goods'?'selected':''}>Finished Goods</option>
                            <option value="Packaging Material" ${matchStoreItem && matchStoreItem.category==='Packaging Material'?'selected':''}>Packaging Material</option>
                        </select>
                    </td>
                    <td style="text-align:center;">${actionCell}</td>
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

// ===========================================================================
// INWARD: STORE ACCEPTANCE + STOCK MERGE (single server transaction)
// ===========================================================================

/**
 * Accepting a gate inward pass touches THREE resources in ONE server-side
 * MongoDB transaction (PUT /api/v1/gate-entries/:id/accept):
 * the pass status, the inventory stock and the vendor invoice for Finance.
 *
 * SEPARATION OF DUTIES: the client requires the 'inventory' right (Store Admin)
 * and the server additionally requires the 'gate' right, because accepting a
 * pass is a gate operation that changes warehouse stock.
 */
export async function acceptGateInward(idx) {
    if (!requireStoreAdmin('Accepting a gate inward pass')) return;

    let gateItem = store.get('gateEntries')[idx];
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
        store.replaceWhere('gateEntries', g => g === gateItem, response.pass);

        const serverItem = response.item;
        const existing = store.findWhere('inventory', i =>
            (serverItem.code && i.code === serverItem.code) ||
            (serverItem.sku && i.sku && i.sku.toLowerCase() === serverItem.sku.toLowerCase())
        );
        if (existing) store.replaceWhere('inventory', i => i === existing, serverItem);
        else store.push('inventory', serverItem);

        // The accept transaction auto-books the vendor invoice and alerts
        // Finance - reflect that in the accounts view and the bell immediately.
        if (response.invoice) {
            const alreadyThere = store.findWhere('invoices', i => i.id === response.invoice.id);
            if (!alreadyThere) store.push('invoices', response.invoice);
        }

        // One transaction, four dependent views: passes, stock, finance, bell.
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: gateItem.id });
        emit(EVENTS.STORE_CHANGED, { code: serverItem.code });
        if (response.invoice) emit(EVENTS.INVOICES_CHANGED, { id: response.invoice.id });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        alert(`Gate entry accepted and stock updated successfully!${response.invoice ? `\n\nAuto invoice ${response.invoice.id} (PKR ${response.invoice.amount}) sent to Finance & Accounts for payment.` : ''}`);
        window.showToast?.('Gate Accepted', 'Gate pass accepted and stock updated.', 'success');

    } catch (error) {
        // The server rolled the transaction back, so nothing changed. The cache
        // was never touched and the views stay exactly as they were.
        notifyApiFailure(`Accepting gate pass [${gateItem.id}]`, error);
    } finally {
        if (acceptBtn) acceptBtn.disabled = false;
    }
}

/** PUT /api/v1/gate-entries/:id - cross department acknowledgement. */
export async function acceptDepartmentInward(idx) {
    if (!requireLoggedIn('Acknowledging a department inward pass')) return;

    let item = store.get('gateEntries')[idx];
    if (!item) return;

    let newStatus = `Accepted by ${item.destination}`;

    try {
        await apiCall(
            `${recordUrl(API_ENDPOINTS.gateEntries, 'gateEntries', item)}/ack`,
            'PUT',
            { status: newStatus }
        );

        store.patchWhere('gateEntries', g => g === item, { status: newStatus });
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: item.id });

        alert(`Material pass [${item.id}] successfully accepted & acknowledged by ${item.destination}!`);
    } catch (error) {
        notifyApiFailure(`Accepting material pass [${item.id}]`, error);
    }
}

// ===========================================================================
// OUTWARD: FORM BEHAVIOUR + PASS CREATION
// ===========================================================================

export function toggleOutwardReturnDate(passType) {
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
export async function handleOutwardSubmit(e) {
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
        store.push('gateOutward', created && typeof created === 'object' ? created : outwardObj);

        e.target.reset();
        emit(EVENTS.GATE_CHANGED, { scope: 'outward', id: passId });

        alert(`Outward Gate Pass [${passId}] Issued Successfully!`);
    } catch (error) {
        notifyApiFailure(`Issuing outward gate pass [${passId}]`, error);
    }
}

// ===========================================================================
// OUTWARD: RENDERING + RETURN HANDLING
// ===========================================================================

export function renderOutwardEntries() {
    let tbody = document.getElementById('outwardTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    store.get('gateOutward').forEach((o) => {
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

        if (isSuperAdmin()) {
            actionHTML += `
                <button onclick="openEditGateOutward('${o.id}')" class="btn-secondary" title="Admin only: edit this historical dispatch" style="padding:4px 8px; font-size:11px; background:#2563eb;">
                    <i class="fa-solid fa-pen-to-square"></i> Edit
                </button>
                <button onclick="deleteGateOutward('${o.id}')" class="btn-secondary" title="Admin only: delete this historical dispatch" style="padding:4px 8px; font-size:11px; background:#dc2626;">
                    <i class="fa-solid fa-trash"></i> Delete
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

    if (store.count('gateOutward') === 0) {
        tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; color:#64748b; padding:15px;">No outward gate passes recorded.</td></tr>`;
    }
}

/** PUT /api/v1/gate-outward/:id - flag a returnable pass as received back. */
export async function markOutwardReturned(passId) {
    if (!requireGateAccess('Marking an outward pass as returned')) return;

    let pass = store.findWhere('gateOutward', o => o.id === passId);
    if (!pass) return;

    let returnedTimestamp = new Date().toLocaleString();

    try {
        await apiCall(
            `${recordUrl(API_ENDPOINTS.gateOutward, 'gateOutward', pass)}/return`,
            'PUT',
            { status: 'Returned & Verified', returnedTimestamp: returnedTimestamp }
        );

        store.patchWhere('gateOutward', o => o === pass, { status: 'Returned & Verified', returnedTimestamp: returnedTimestamp });
        emit(EVENTS.GATE_CHANGED, { scope: 'outward', id: passId });

        alert(`Outward Pass [${passId}] marked as Returned & Verified! Log sheet updated.`);
    } catch (error) {
        notifyApiFailure(`Marking outward pass [${passId}] as returned`, error);
    }
}

// ===========================================================================
// ADMIN-ONLY: EDIT + DELETE HISTORICAL TRANSACTIONS (data governance)
// -------------------------------------------------------------------------
// The backend re-guards every one of these endpoints with a strict
// req.user.role === 'SUPERADMIN' check (403 for anyone else), so the buttons
// below are a convenience, never the actual security boundary.
// ===========================================================================

/** Confirm the actor really is the Admin before showing/acting on anything. */
function requireGateAdmin(actionLabel) {
    const user = getCurrentUser();
    if (!user || user.role !== 'SUPERADMIN') {
        alert(`SECURITY ALERT: ${actionLabel} is reserved for the Admin (SUPERADMIN) only.`);
        return false;
    }
    return true;
}

// ---- INWARD ---------------------------------------------------------------

/** Opens the Admin edit modal pre-filled from the cached inward pass. */
export function openEditGateInward(passId) {
    if (!requireGateAdmin('Editing a historical gate inward transaction')) return;

    const g = store.findWhere('gateEntries', entry => entry.id === passId);
    if (!g) { alert('Gate inward pass not found.'); return; }

    document.getElementById('editGateInwardId').textContent = `(${g.id})`;
    document.getElementById('egiSupplier').value = g.supplier || '';
    document.getElementById('egiDriverName').value = g.driverName || '';
    document.getElementById('egiDriverPhone').value = g.driverPhone || '';
    document.getElementById('egiVehicleNo').value = g.vehicleNo || '';
    document.getElementById('egiPurpose').value = g.purpose || '';
    document.getElementById('egiItemName').value = g.itemName || '';
    document.getElementById('egiQty').value = Number(g.qty) || 0;
    document.getElementById('egiPrice').value = Number(g.price) || 0;
    document.getElementById('egiDestination').value = g.destination || 'Main Store';

    const modal = document.getElementById('editGateInwardModal');
    modal.style.display = 'flex';
}

export function closeEditGateInward() {
    const modal = document.getElementById('editGateInwardModal');
    if (modal) modal.style.display = 'none';
}

/** PUT /api/v1/gate/inward/:id - Admin saves the edited inward transaction. */
export async function saveGateInwardEdit(e) {
    e.preventDefault();
    if (!requireGateAdmin('Saving a historical gate inward edit')) return;

    const passId = document.getElementById('editGateInwardId').textContent.replace(/[()]/g, '').trim();
    const pass = store.findWhere('gateEntries', g => g.id === passId);
    if (!pass) { alert('Gate inward pass not found.'); return; }

    const updates = {
        supplier: document.getElementById('egiSupplier').value.trim(),
        driverName: document.getElementById('egiDriverName').value.trim(),
        driverPhone: document.getElementById('egiDriverPhone').value.trim(),
        vehicleNo: document.getElementById('egiVehicleNo').value.trim(),
        purpose: document.getElementById('egiPurpose').value.trim(),
        itemName: document.getElementById('egiItemName').value.trim(),
        qty: Number(document.getElementById('egiQty').value) || 0,
        price: Number(document.getElementById('egiPrice').value) || 0,
        destination: document.getElementById('egiDestination').value
    };

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.gateEntries}/${encodeURIComponent(passId)}`, 'PUT', updates);
        const updated = (outcome && outcome.pass) ? outcome.pass : outcome;

        store.replaceWhere('gateEntries', g => g.id === passId, updated);
        closeEditGateInward();

        // The stock may have been reconciled server-side - pull fresh inventory.
        try {
            const invPayload = await apiCall(API_ENDPOINTS.inventory, 'GET');
            const items = (invPayload && invPayload.data) || [];
            store.set('inventory', items.map(i => {
                if (i) { i.qty = Number(i.qty) || 0; i.minQty = Number(i.minQty) || 0; i.price = Number(i.price) || 0; }
                return i;
            }));
        } catch (refreshErr) {
            console.warn('[Arsal ERP][GATE] Could not refresh stock after admin edit:', refreshErr.message);
        }

        renderGateEntries();
        renderOutwardEntries();
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: passId });
        emit(EVENTS.STORE_CHANGED, { scope: 'gate-admin-edit', id: passId });
        window.showToast?.('Transaction Updated', `Gate inward pass ${passId} was edited by the Admin. Stock reconciled where needed.`, 'success');
    } catch (error) {
        notifyApiFailure(`Editing gate inward pass ${passId}`, error);
    }
}

/** DELETE /api/v1/gate/inward/:id - Admin removes a historical inward entry. */
export async function deleteGateInward(passId) {
    if (!requireGateAdmin('Deleting a historical gate inward transaction')) return;
    if (!confirm('Delete this transaction log?')) return;

    try {
        await apiCall(`${API_ENDPOINTS.gateEntries}/${encodeURIComponent(passId)}`, 'DELETE');

        store.removeWhere('gateEntries', g => g.id === passId);
        try {
            const invPayload = await apiCall(API_ENDPOINTS.inventory, 'GET');
            const items = (invPayload && invPayload.data) || [];
            store.set('inventory', items.map(i => {
                if (i) { i.qty = Number(i.qty) || 0; i.minQty = Number(i.minQty) || 0; i.price = Number(i.price) || 0; }
                return i;
            }));
        } catch (refreshErr) {
            console.warn('[Arsal ERP][GATE] Could not refresh stock after admin delete:', refreshErr.message);
        }

        renderGateEntries();
        emit(EVENTS.GATE_CHANGED, { scope: 'inward', id: passId });
        emit(EVENTS.STORE_CHANGED, { scope: 'gate-admin-delete', id: passId });
        window.showToast?.('Transaction Deleted', `Gate inward pass ${passId} removed by the Admin. Stock contribution reversed where needed.`, 'success');
    } catch (error) {
        notifyApiFailure(`Deleting gate inward pass ${passId}`, error);
    }
}

// ---- OUTWARD --------------------------------------------------------------

/** Opens the Admin edit modal pre-filled from the cached outward pass. */
export function openEditGateOutward(passId) {
    if (!requireGateAdmin('Editing a historical outward/dispatch transaction')) return;

    const o = store.findWhere('gateOutward', entry => entry.id === passId);
    if (!o) { alert('Outward pass not found.'); return; }

    document.getElementById('editGateOutwardId').textContent = `(${o.id})`;
    document.getElementById('egoReceiverName').value = o.receiverName || '';
    document.getElementById('egoDispatchDept').value = o.dispatchDept || '';
    document.getElementById('egoCarrierName').value = o.carrierName || '';
    document.getElementById('egoTrackingNo').value = o.trackingNo || '';
    document.getElementById('egoItemName').value = o.itemName || '';
    document.getElementById('egoItemCode').value = o.itemCode || '';
    document.getElementById('egoQty').value = Number(o.qty) || 0;
    document.getElementById('egoPurpose').value = o.purpose || '';

    const modal = document.getElementById('editGateOutwardModal');
    modal.style.display = 'flex';
}

export function closeEditGateOutward() {
    const modal = document.getElementById('editGateOutwardModal');
    if (modal) modal.style.display = 'none';
}

/** PUT /api/v1/gate-outward/:id - Admin saves the edited outward transaction. */
export async function saveGateOutwardEdit(e) {
    e.preventDefault();
    if (!requireGateAdmin('Saving a historical outward/dispatch edit')) return;

    const passId = document.getElementById('editGateOutwardId').textContent.replace(/[()]/g, '').trim();
    const pass = store.findWhere('gateOutward', o => o.id === passId);
    if (!pass) { alert('Outward pass not found.'); return; }

    const updates = {
        receiverName: document.getElementById('egoReceiverName').value.trim(),
        dispatchDept: document.getElementById('egoDispatchDept').value.trim(),
        carrierName: document.getElementById('egoCarrierName').value.trim(),
        trackingNo: document.getElementById('egoTrackingNo').value.trim(),
        itemName: document.getElementById('egoItemName').value.trim(),
        itemCode: document.getElementById('egoItemCode').value.trim(),
        qty: Number(document.getElementById('egoQty').value) || 0,
        purpose: document.getElementById('egoPurpose').value.trim()
    };

    try {
        const updated = await apiCall(`${API_ENDPOINTS.gateOutward}/${encodeURIComponent(passId)}`, 'PUT', updates);

        store.replaceWhere('gateOutward', o => o.id === passId, updated);
        closeEditGateOutward();

        renderOutwardEntries();
        emit(EVENTS.GATE_CHANGED, { scope: 'outward', id: passId });
        window.showToast?.('Dispatch Updated', `Outward pass ${passId} was edited by the Admin.`, 'success');
    } catch (error) {
        notifyApiFailure(`Editing outward pass ${passId}`, error);
    }
}

/** DELETE /api/v1/gate-outward/:id - Admin removes a historical outward entry. */
export async function deleteGateOutward(passId) {
    if (!requireGateAdmin('Deleting a historical outward/dispatch transaction')) return;
    if (!confirm('Delete this transaction log?')) return;

    try {
        await apiCall(`${API_ENDPOINTS.gateOutward}/${encodeURIComponent(passId)}`, 'DELETE');

        store.removeWhere('gateOutward', o => o.id === passId);
        renderOutwardEntries();
        emit(EVENTS.GATE_CHANGED, { scope: 'outward', id: passId });
        window.showToast?.('Dispatch Deleted', `Outward pass ${passId} removed by the Admin.`, 'success');
    } catch (error) {
        notifyApiFailure(`Deleting outward pass ${passId}`, error);
    }
}

// ===========================================================================
// PRINT SLIP GENERATORS
// ===========================================================================

export function printInwardSlip(passId) {
    let g = store.findWhere('gateEntries', entry => entry.id === passId);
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

export function printOutwardSlip(passId) {
    let o = store.findWhere('gateOutward', entry => entry.id === passId);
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
