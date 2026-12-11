/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/procurementController.js
 * --------------------------------------------------------------------------
 * PROCUREMENT COMMAND CENTER (5 sub-tabs):
 *   1. Purchase Demands & 3-Vendor Comparative Statements (RFQ)
 *   2. Purchase Orders with the TIERED approval engine + printable PO
 *   3. Daily Corn / Patay-Husk / Corn-Shells Mandi Rate Board
 *   4. Approved Vendor Master & Quality Scorecard
 *   5. GRN & Billing Readiness (3-Way Match bridge to Finance)
 *
 * RBAC is enforced twice: these helpers hide/disable actions the caller's
 * granular rights do not allow, and the backend re-guards every write.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import { getCurrentUser, hasRight } from '../auth.js';
import { emit, EVENTS } from '../events.js';

// ---------------------------------------------------------------------------
// RBAC
// ---------------------------------------------------------------------------

function currentUser() { return getCurrentUser(); }

function can(right) {
    const user = currentUser();
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    return Array.isArray(user.rights) && user.rights.includes(right);
}

const isHead = () => can('procurement_head');
const canCreatePO = () => can('po_create') || isHead();
const canRFQ = () => can('rfq_manage') || isHead();
const canRates = () => can('commodity_rates') || isHead();
const canOnboardVendor = () => can('vendor_onboard') || can('vendor_manage') || isHead();
const canDecideVendor = () => can('vendor_manage') || isHead();
const canVerifyGrn = () => can('grn_verify') || isHead();
const isSuperAdmin = () => { const u = currentUser(); return !!u && u.role === 'SUPERADMIN'; };

function guard(allowed, message) {
    if (allowed) return true;
    alert(`SECURITY ALERT: ${message}`);
    return false;
}

// ---------------------------------------------------------------------------
// MODULE STATE
// ---------------------------------------------------------------------------

let procVendors = [];
let procRates = [];
let procStatements = [];
let procOrders = [];
let procDemands = [];
let procGrn = [];
let procPoLines = [];
let procLoadedOnce = false;
let procActiveTab = 'demands';

const money = (n) => 'PKR ' + (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const VENDOR_STATUS_BADGE = {
    Pending_Approval: 'badge-amber',
    Approved: 'badge-green',
    High_Risk_Warning: 'badge-orange',
    Blacklisted: 'badge-red'
};
const CS_STATUS_BADGE = {
    Pending_Head_Approval: 'badge-amber',
    Approved: 'badge-green',
    Rejected: 'badge-red'
};
const PO_STATUS_BADGE = {
    Pending: 'badge-amber',
    Approved: 'badge-blue',
    Received: 'badge-green',
    Pending_Head_Approval: 'badge-amber',
    Pending_SuperAdmin_Approval: 'badge-orange',
    Approved_Issued: 'badge-green',
    Partially_Received: 'badge-blue',
    Completed_GRN: 'badge-green',
    Rejected: 'badge-red'
};
const DEMAND_STATUS_BADGE = {
    Pending_Head_Approval: 'badge-amber',
    Approved_By_Head: 'badge-blue',
    Ordered_By_Procurement: 'badge-green'
};

// ---------------------------------------------------------------------------
// LOAD / RENDER
// ---------------------------------------------------------------------------

function unwrap(payload) {
    if (Array.isArray(payload)) return payload;
    if (payload && Array.isArray(payload.data)) return payload.data;
    return [];
}

export async function loadProcurementData() {
    const results = await Promise.allSettled([
        apiCall(API_ENDPOINTS.procVendors, 'GET'),
        apiCall(API_ENDPOINTS.procRates, 'GET'),
        apiCall(API_ENDPOINTS.procCS, 'GET'),
        apiCall(API_ENDPOINTS.procOrders, 'GET'),
        apiCall(API_ENDPOINTS.procDemands, 'GET'),
        apiCall(API_ENDPOINTS.procGrn, 'GET')
    ]);

    if (results[0].status === 'fulfilled') procVendors = unwrap(results[0].value);
    if (results[1].status === 'fulfilled') procRates = unwrap(results[1].value);
    if (results[2].status === 'fulfilled') procStatements = unwrap(results[2].value);
    if (results[3].status === 'fulfilled') procOrders = unwrap(results[3].value);
    if (results[4].status === 'fulfilled') procDemands = unwrap(results[4].value);
    if (results[5].status === 'fulfilled') procGrn = unwrap(results[5].value);

    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) {
        console.warn('[Arsal ERP][PROCUREMENT] Some command-center feeds failed:', failed.map((f) => f.reason && f.reason.message));
    }
    procLoadedOnce = true;
    renderProcurement();
    return { vendors: procVendors, rates: procRates, statements: procStatements, orders: procOrders, grn: procGrn };
}

/** Main renderer - called on every PROCUREMENTS_CHANGED / module open. */
export function renderProcurement() {
    renderRoleBanner();
    renderProcurementDemands();
    renderCSBuilderVendors();
    recalcCS();
    renderStatements();
    renderPOSelectors();
    renderPoDraft();
    renderProcurementOrders();
    renderRateBoard();
    renderVendorTable();
    renderGrnTable();
    applyProcurementPermissions();
}

/** Hide every action the caller's granular rights do not allow. */
function applyProcurementPermissions() {
    const setVisible = (id, visible) => {
        const el = document.getElementById(id);
        if (el) el.style.display = visible ? '' : 'none';
    };
    setVisible('procRateFormWrap', canRates());
    setVisible('procVendorOnboardCard', canOnboardVendor());
    setVisible('csSubmitBtn', canRFQ());
    setVisible('poSubmitBtn', canCreatePO());
}

function renderRoleBanner() {
    const user = currentUser();
    if (!user) return;
    const nameEl = document.getElementById('procRoleUser');
    const titleEl = document.getElementById('procRoleTitle');
    const rightsEl = document.getElementById('procRoleRights');
    if (nameEl) nameEl.textContent = user.username;
    if (titleEl) titleEl.textContent = user.jobTitle || (isHead() ? 'Head of Procurement' : 'Procurement Team');
    if (rightsEl) {
        const granular = ['procurement_head', 'po_create', 'rfq_manage', 'commodity_rates', 'vendor_manage', 'vendor_onboard', 'grn_verify']
            .filter((r) => can(r));
        rightsEl.textContent = granular.length ? `Rights: ${granular.join(' · ')}` : 'View-only procurement access';
    }
}

/** Sub-tab switcher (5 tabs). */
export function switchProcTab(tabName) {
    procActiveTab = tabName;
    const tabs = {
        demands: ['procPanelDemands', 'procTabBtnDemands', '#0f766e'],
        orders: ['procPanelOrders', 'procTabBtnOrders', '#0f766e'],
        rates: ['procPanelRates', 'procTabBtnRates', '#0f766e'],
        vendors: ['procPanelVendors', 'procTabBtnVendors', '#0f766e'],
        grn: ['procPanelGrn', 'procTabBtnGrn', '#0f766e']
    };
    Object.keys(tabs).forEach((key) => {
        const [panelId, btnId] = tabs[key];
        const panel = document.getElementById(panelId);
        const btn = document.getElementById(btnId);
        if (panel) panel.style.display = key === tabName ? 'block' : 'none';
        if (btn) btn.style.background = key === tabName ? tabs[key][2] : '#475569';
    });
}

// ---------------------------------------------------------------------------
// TAB 1 - PURCHASE DEMANDS + 3-VENDOR COMPARATIVE STATEMENT
// ---------------------------------------------------------------------------

function renderProcurementDemands() {
    const tbody = document.getElementById('procDemandBody');
    const select = document.getElementById('csDemandSelect');
    if (!tbody) return;

    const demands = procDemands
        .filter((d) => d && ['Pending_Head_Approval', 'Approved_By_Head', 'Ordered_By_Procurement'].includes(d.status))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    tbody.innerHTML = demands.length ? demands.map((demand) => {
        const items = (demand.items || []).map((i) => `${i.name} × ${i.qty}`).join(', ');
        const deptLabel = demand.department === 'store' ? 'Store' : 'Lab';
        const action = (canRFQ() && demand.status === 'Approved_By_Head')
            ? `<button type="button" class="badge-tag badge-purple" style="cursor:pointer; border:none; font-size:11px; padding:5px 10px; font-weight:800;" onclick="buildCSFromDemand('${demand.id}')"><i class="fa-solid fa-scale-balanced"></i> Build 3-Vendor CS</button>`
            : (demand.status === 'Pending_Head_Approval'
                ? `<span style="color:#b45309; font-size:11px; font-weight:700;">Awaiting ${deptLabel} Head</span>`
                : '<span style="color:#94a3b8; font-size:11px;">—</span>');
        return `<tr>
            <td><strong>${demand.id}</strong></td>
            <td><span class="badge-tag ${demand.department === 'store' ? 'badge-teal' : 'badge-blue'}" style="font-size:10px;">${deptLabel}</span></td>
            <td style="font-size:12px;">${items || '—'}</td>
            <td style="font-size:11px; color:#64748b;">${demand.requestedByName || demand.requestedBy || '—'}</td>
            <td style="font-size:11px; color:#64748b;">${demand.approvedByName || demand.approvedBy || '—'}</td>
            <td><span class="badge-tag ${DEMAND_STATUS_BADGE[demand.status] || 'badge-blue'}" style="font-size:11px;">${String(demand.status).replace(/_/g, ' ')}</span></td>
            <td style="text-align:center;">${action}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No purchase demands waiting.</td></tr>';

    if (select) {
        const current = select.value;
        select.innerHTML = '<option value="">— Free item (no demand) —</option>' + demands
            .filter((d) => d.status === 'Approved_By_Head')
            .map((d) => `<option value="${d.id}">${d.id} — ${(d.items || []).map((i) => i.name).join(', ')}</option>`)
            .join('');
        select.value = current;
    }
}

export function buildCSFromDemand(demandId) {
    if (!guard(canRFQ(), 'Only the Senior Procurement Officer or the Head can build a Comparative Statement.')) return;
    const select = document.getElementById('csDemandSelect');
    if (select) select.value = demandId;
    onCSDemandChange();
    switchProcTab('demands');
    document.getElementById('csDemandSelect')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

export function onCSDemandChange() {
    const select = document.getElementById('csDemandSelect');
    if (!select || !select.value) return;
    const demand = procDemands.find((d) => d.id === select.value);
    if (!demand) return;
    const first = (demand.items || [])[0] || {};
    const itemEl = document.getElementById('csItemName');
    const qtyEl = document.getElementById('csQty');
    if (itemEl) itemEl.value = (demand.items || []).map((i) => i.name).join(', ');
    if (qtyEl) qtyEl.value = Number(first.qty) || 0;
    recalcCS();
}

function renderCSBuilderVendors() {
    const quoteVendors = procVendors.filter((v) => ['Approved', 'High_Risk_Warning'].includes(v.status));
    for (let i = 1; i <= 3; i++) {
        const select = document.getElementById(`csVendor${i}`);
        if (!select) continue;
        const current = select.value;
        select.innerHTML = '<option value="">— Select vendor —</option>' + quoteVendors.map((v) =>
            `<option value="${v._id}" data-name="${v.name}">${v.name} (${v.vendorCode})</option>`
        ).join('');
        select.value = current;
    }
}

function csQuoteRow(i) {
    const vendorEl = document.getElementById(`csVendor${i}`);
    const priceEl = document.getElementById(`csPrice${i}`);
    const daysEl = document.getElementById(`csDays${i}`);
    const termsEl = document.getElementById(`csTerms${i}`);
    const vendor = procVendors.find((v) => String(v._id) === String(vendorEl?.value || ''));
    return {
        vendorId: vendorEl?.value || '',
        vendorName: vendor ? vendor.name : '',
        unitPrice: Number(priceEl?.value) || 0,
        deliveryDays: Number(daysEl?.value) || 0,
        paymentTerms: termsEl?.value.trim() || ''
    };
}

export function recalcCS() {
    const qty = Number(document.getElementById('csQty')?.value) || 0;
    const rows = [1, 2, 3].map(csQuoteRow);
    const totals = rows.map((q) => Math.round(q.unitPrice * qty * 100) / 100);
    const valid = totals.filter((t) => t > 0);
    const lowest = valid.length ? Math.min(...valid) : null;

    totals.forEach((total, idx) => {
        const cell = document.getElementById(`csTotal${idx + 1}`);
        const row = document.getElementById(`csQuoteRow${idx + 1}`);
        if (cell) cell.textContent = money(total);
        if (row) {
            const isLowest = lowest != null && total === lowest && total > 0;
            row.style.background = isLowest ? '#dcfce7' : '';
            row.style.fontWeight = isLowest ? '800' : '';
        }
    });

    const recommendation = document.getElementById('csRecommendation');
    if (recommendation) {
        if (lowest == null) {
            recommendation.textContent = 'Enter three quotes to see the lowest bidder.';
            recommendation.style.color = '#475569';
        } else {
            const winnerIdx = totals.indexOf(lowest);
            const winner = rows[winnerIdx];
            recommendation.innerHTML = `<span style="color:#166534; font-weight:800;"><i class="fa-solid fa-circle-check"></i> Lowest bidder: ${winner.vendorName || 'Vendor #' + (winnerIdx + 1)} — ${money(lowest)}</span>`;
        }
    }
}

export async function submitComparativeStatement() {
    if (!guard(canRFQ(), 'Only the Senior Procurement Officer or the Head can submit a Comparative Statement.')) return;

    const demandId = document.getElementById('csDemandSelect')?.value || '';
    const itemName = document.getElementById('csItemName')?.value.trim() || '';
    const qty = Number(document.getElementById('csQty')?.value) || 0;
    const quotes = [1, 2, 3].map(csQuoteRow);

    if (!itemName) return alert('Enter the item / description.');
    if (qty <= 0) return alert('Quantity must be greater than zero.');
    if (quotes.some((q) => !q.vendorName)) return alert('Select a vendor for all three quote rows.');
    if (quotes.some((q) => q.unitPrice <= 0)) return alert('Every quote needs a unit price greater than zero.');
    if (new Set(quotes.map((q) => q.vendorName.toLowerCase())).size !== 3) {
        return alert('The three quotes must come from three DIFFERENT vendors.');
    }

    const btn = document.getElementById('csSubmitBtn');
    if (btn) btn.disabled = true;
    try {
        const created = await apiCall(API_ENDPOINTS.procCS, 'POST', {
            sourceDemandId: demandId || undefined,
            itemName,
            qty,
            quotes
        });
        procStatements.unshift(created);
        renderStatements();
        renderProcurementDemands();
        emit(EVENTS.PURCHASE_DEMAND_CHANGED, { id: created.csNumber });
        window.showToast?.('CS Submitted', `${created.csNumber} sent to the Head of Procurement for approval.`, 'success');
    } catch (error) {
        notifyApiFailure('Submitting the Comparative Statement', error);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function renderStatements() {
    const tbody = document.getElementById('csTableBody');
    if (!tbody) return;
    const rows = procStatements.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    tbody.innerHTML = rows.length ? rows.map((cs) => {
        let decision = '<span style="color:#94a3b8; font-size:11px;">—</span>';
        if (cs.status === 'Pending_Head_Approval' && isHead()) {
            decision = `<div style="display:flex; gap:5px; justify-content:center;">
                <button type="button" class="btn-primary" style="padding:4px 10px; font-size:11px; background:#166534;" onclick="approveCS('${cs.csNumber}')"><i class="fa-solid fa-check"></i> Approve</button>
                <button type="button" class="btn-secondary" style="padding:4px 10px; font-size:11px; background:#b91c1c; color:#fff;" onclick="rejectCS('${cs.csNumber}')"><i class="fa-solid fa-xmark"></i> Reject</button>
            </div>`;
        } else if (cs.status === 'Approved' && canCreatePO()) {
            decision = `<button type="button" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:5px 10px; font-weight:800;" onclick="createPOFromCS('${cs.csNumber}')"><i class="fa-solid fa-cart-plus"></i> Create PO</button>`;
        }
        return `<tr>
            <td><strong>${cs.csNumber}</strong><br><small style="color:#64748b;">by ${cs.createdBy || '—'}</small></td>
            <td style="font-size:12px;">${cs.itemName}</td>
            <td>${cs.qty}</td>
            <td style="font-size:12px;"><strong style="color:#166534;">${cs.recommendedVendorName || '—'}</strong></td>
            <td><strong>${money(cs.recommendedAmount)}</strong></td>
            <td><span class="badge-tag ${CS_STATUS_BADGE[cs.status] || 'badge-blue'}" style="font-size:11px;">${String(cs.status).replace(/_/g, ' ')}</span></td>
            <td style="text-align:center;">${decision}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No Comparative Statements yet.</td></tr>';
}

export async function approveCS(csNumber) {
    if (!guard(isHead(), 'Only the Head of Procurement can approve a Comparative Statement.')) return;
    if (!confirm(`Approve ${csNumber}? The recommended lowest bidder becomes available for PO creation.`)) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procCS}/${encodeURIComponent(csNumber)}/approve`, 'PUT', {});
        procStatements = procStatements.map((c) => (c.csNumber === csNumber ? updated : c));
        renderProcurement();
        window.showToast?.('CS Approved', `${csNumber} approved.`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving ${csNumber}`, error);
    }
}

export async function rejectCS(csNumber) {
    if (!guard(isHead(), 'Only the Head of Procurement can reject a Comparative Statement.')) return;
    const reason = prompt(`Reason for rejecting ${csNumber}:`);
    if (reason === null) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procCS}/${encodeURIComponent(csNumber)}/reject`, 'PUT', { reason });
        procStatements = procStatements.map((c) => (c.csNumber === csNumber ? updated : c));
        renderProcurement();
    } catch (error) {
        notifyApiFailure(`Rejecting ${csNumber}`, error);
    }
}

// ---------------------------------------------------------------------------
// TAB 2 - TIERED PURCHASE ORDERS
// ---------------------------------------------------------------------------

function renderPOSelectors() {
    const csSelect = document.getElementById('poCsSelect');
    const vendorSelect = document.getElementById('poVendor');
    if (!csSelect || !vendorSelect) return;

    const csCurrent = csSelect.value;
    csSelect.innerHTML = '<option value="">— Direct PO (no CS) —</option>' + procStatements
        .filter((c) => c.status === 'Approved')
        .map((c) => `<option value="${c.csNumber}">${c.csNumber} — ${c.itemName} (${money(c.recommendedAmount)})</option>`)
        .join('');
    csSelect.value = csCurrent;

    const vendorCurrent = vendorSelect.value;
    vendorSelect.innerHTML = '<option value="">— Select approved vendor —</option>' + procVendors
        .filter((v) => v.status === 'Approved')
        .map((v) => `<option value="${v._id}" data-name="${v.name}">${v.name} (${v.vendorCode})</option>`)
        .join('');
    vendorSelect.value = vendorCurrent;
}

export function onPOSelectCS() {
    const csNumber = document.getElementById('poCsSelect')?.value || '';
    if (!csNumber) return;
    const cs = procStatements.find((c) => c.csNumber === csNumber);
    if (!cs) return;

    const vendorSelect = document.getElementById('poVendor');
    if (vendorSelect) {
        const match = procVendors.find((v) => v.name.toLowerCase() === String(cs.recommendedVendorName || '').toLowerCase());
        if (match) vendorSelect.value = match._id;
    }
    const quote = (cs.quotes || []).find((q) => q.vendorName === cs.recommendedVendorName) || (cs.quotes || [])[0] || {};
    procPoLines = [{
        itemCode: '',
        itemName: cs.itemName,
        orderedQty: Number(cs.qty) || 0,
        unitPrice: Number(quote.unitPrice) || 0,
        taxPercent: 0
    }];
    renderPoDraft();
}

export function addProcPoLine() {
    if (!guard(canCreatePO(), 'Only the Senior Procurement Officer or the Head can compose purchase orders.')) return;
    const code = document.getElementById('poItemCode')?.value.trim() || '';
    const name = document.getElementById('poItemName')?.value.trim() || '';
    const qty = Number(document.getElementById('poItemQty')?.value) || 0;
    const price = Number(document.getElementById('poItemPrice')?.value) || 0;
    const tax = Number(document.getElementById('poItemTax')?.value) || 0;

    if (!code && !name) return alert('Enter an item code or name.');
    if (qty <= 0) return alert('Ordered quantity must be greater than zero.');
    if (price < 0) return alert('Unit price cannot be negative.');

    procPoLines.push({ itemCode: code, itemName: name, orderedQty: qty, unitPrice: price, taxPercent: tax });
    ['poItemCode', 'poItemName', 'poItemQty', 'poItemPrice'].forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    const taxEl = document.getElementById('poItemTax');
    if (taxEl) taxEl.value = '0';
    renderPoDraft();
}

export function removeProcPoLine(index) {
    if (!guard(canCreatePO(), 'Only procurement officers can edit purchase order lines.')) return;
    procPoLines.splice(index, 1);
    renderPoDraft();
}

function lineTotal(line) {
    return Math.round(Number(line.orderedQty) * Number(line.unitPrice) * (1 + (Number(line.taxPercent) || 0) / 100) * 100) / 100;
}

function renderPoDraft() {
    const tbody = document.getElementById('procPoLineBody');
    if (!tbody) return;
    tbody.innerHTML = procPoLines.length ? procPoLines.map((line, idx) => `<tr>
        <td>${line.itemCode || '—'}</td>
        <td>${line.itemName || '—'}</td>
        <td>${line.orderedQty}</td>
        <td>${money(line.unitPrice)}</td>
        <td>${line.taxPercent || 0}%</td>
        <td><strong>${money(lineTotal(line))}</strong></td>
        <td style="text-align:center;"><button type="button" class="badge-tag badge-red" style="cursor:pointer; border:none;" onclick="removeProcPoLine(${idx})"><i class="fa-solid fa-xmark"></i></button></td>
    </tr>`).join('') : '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:10px;">No lines added yet.</td></tr>';

    const total = Math.round(procPoLines.reduce((sum, l) => sum + lineTotal(l), 0) * 100) / 100;
    const hint = document.getElementById('poTierHint');
    if (hint) {
        let tier;
        if (total <= 100000) tier = 'Approved_Issued immediately (≤ PKR 100,000)';
        else if (total <= 500000) tier = 'Pending_Head_Approval (PKR 100,001–500,000)';
        else tier = 'Pending_SuperAdmin_Approval (> PKR 500,000)';
        hint.innerHTML = `Total: <strong>${money(total)}</strong> — ${tier}`;
    }
}

export async function submitProcurementPO() {
    if (!guard(canCreatePO(), 'Only the Senior Procurement Officer or the Head can create purchase orders.')) return;
    const vendorId = document.getElementById('poVendor')?.value || '';
    const vendor = procVendors.find((v) => String(v._id) === String(vendorId));
    if (!vendor) return alert('Select an approved vendor from the Vendor Master.');
    if (vendor.status === 'Blacklisted') return alert(`Vendor "${vendor.name}" is BLACKLISTED - PO creation is blocked.`);
    if (!procPoLines.length) return alert('Add at least one line item.');

    const csNumber = document.getElementById('poCsSelect')?.value || '';
    const paymentTerms = document.getElementById('poPaymentTerms')?.value.trim() || '30 Days';
    const deliveryDeadline = document.getElementById('poDeliveryDeadline')?.value || '';

    const total = Math.round(procPoLines.reduce((sum, l) => sum + lineTotal(l), 0) * 100) / 100;
    if (!confirm(`Generate PO for ${vendor.name}\nTotal: ${money(total)}\n\nApproval tier: ${total <= 100000 ? 'issued immediately' : total <= 500000 ? 'Head approval required' : 'Super Admin approval required'}.`)) return;

    const btn = document.getElementById('poSubmitBtn');
    if (btn) btn.disabled = true;
    try {
        const created = await apiCall(API_ENDPOINTS.procOrders, 'POST', {
            vendorId,
            vendorName: vendor.name,
            csNumber: csNumber || undefined,
            paymentTerms,
            deliveryDeadline,
            items: procPoLines.map((l) => ({
                itemCode: l.itemCode,
                itemName: l.itemName,
                orderedQty: l.orderedQty,
                unitPrice: l.unitPrice,
                taxPercent: l.taxPercent
            }))
        });

        procOrders.unshift(created);
        procPoLines = [];
        renderPoDraft();
        renderProcurementOrders();
        renderStatements();
        emit(EVENTS.PROCUREMENTS_CHANGED, { id: created.poNumber, status: created.status });
        window.showToast?.('PO Created', `${created.poNumber} — ${created.status.replace(/_/g, ' ')}.`, 'success');
        if (created.status === 'Pending_Head_Approval') {
            alert(`${created.poNumber} created and locked as Pending_Head_Approval (> PKR 100,000). The Head of Procurement must approve it.`);
        } else if (created.status === 'Pending_SuperAdmin_Approval') {
            alert(`${created.poNumber} created and locked as Pending_SuperAdmin_Approval (> PKR 500,000). Super Admin approval is required.`);
        }
    } catch (error) {
        notifyApiFailure('Creating the purchase order', error);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function renderProcurementOrders() {
    const tbody = document.getElementById('procOrderBody');
    const summary = document.getElementById('procPoSummary');
    if (!tbody) return;

    const orders = procOrders.slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    if (summary) {
        const openValue = orders
            .filter((o) => !['Rejected', 'Received', 'Completed_GRN'].includes(o.status))
            .reduce((sum, o) => sum + (Number(o.totalAmount || o.totalCost) || 0), 0);
        summary.innerHTML =
            `<span class="badge-tag badge-amber">Head: ${orders.filter((o) => o.status === 'Pending_Head_Approval').length}</span>` +
            `<span class="badge-tag badge-orange">Admin: ${orders.filter((o) => o.status === 'Pending_SuperAdmin_Approval').length}</span>` +
            `<span class="badge-tag badge-green">Issued: ${orders.filter((o) => o.status === 'Approved_Issued').length}</span>` +
            `<span class="badge-tag badge-blue">GRN: ${orders.filter((o) => ['Partially_Received', 'Completed_GRN'].includes(o.status)).length}</span>` +
            `<span class="badge-tag badge-purple">Open: ${money(openValue)}</span>`;
    }

    tbody.innerHTML = orders.length ? orders.map((order) => {
        const poNumber = order.poNumber || order.id;
        const ordered = (order.items || []).reduce((s, i) => s + (Number(i.orderedQty != null ? i.orderedQty : i.qty) || 0), 0);
        const received = (order.items || []).reduce((s, i) => s + (Number(i.receivedQty) || 0), 0);

        let actions = '<div style="display:flex; gap:5px; justify-content:center; flex-wrap:wrap;">';
        if (order.status === 'Pending_Head_Approval' && isHead()) {
            actions += `<button type="button" class="btn-primary" style="padding:4px 10px; font-size:11px; background:#166534;" onclick="approvePOHead('${poNumber}')"><i class="fa-solid fa-check-double"></i> Approve (Head)</button>`;
        }
        if (order.status === 'Pending_SuperAdmin_Approval' && isSuperAdmin()) {
            actions += `<button type="button" class="btn-primary" style="padding:4px 10px; font-size:11px; background:#7c3aed;" onclick="approvePOSuperAdmin('${poNumber}')"><i class="fa-solid fa-user-shield"></i> Approve (Admin)</button>`;
        }
        if (['Pending_Head_Approval', 'Pending_SuperAdmin_Approval', 'Pending'].includes(order.status) && isHead()) {
            actions += `<button type="button" class="btn-secondary" style="padding:4px 10px; font-size:11px; background:#b91c1c; color:#fff;" onclick="rejectPO('${poNumber}')"><i class="fa-solid fa-xmark"></i> Reject</button>`;
        }
        if (order.status !== 'Rejected') {
            actions += `<button type="button" class="btn-secondary" style="padding:4px 10px; font-size:11px; background:#0f766e; color:#fff;" onclick="printProcurementPO('${poNumber}')"><i class="fa-solid fa-print"></i> PO</button>`;
        }
        actions += '</div>';

        return `<tr>
            <td><strong>${poNumber}</strong><br><small style="color:#64748b;">${order.createdBy || order.requestedBy || ''}</small></td>
            <td><strong>${order.vendorName || order.supplier}</strong></td>
            <td style="font-size:11px;">${order.csNumber || '—'}</td>
            <td><strong>${money(order.totalAmount || order.totalCost)}</strong></td>
            <td>${received} / ${ordered}</td>
            <td><span class="badge-tag ${PO_STATUS_BADGE[order.status] || 'badge-blue'}" style="font-size:11px;">${String(order.status).replace(/_/g, ' ')}</span></td>
            <td style="text-align:center;">${actions}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No purchase orders yet.</td></tr>';
}

export function createPOFromCS(csNumber) {
    if (!guard(canCreatePO(), 'Only the Senior Procurement Officer or the Head can create purchase orders.')) return;
    switchProcTab('orders');
    const select = document.getElementById('poCsSelect');
    if (select) select.value = csNumber;
    onPOSelectCS();
    document.getElementById('poCsSelect')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

export async function approvePOHead(poNumber) {
    if (!guard(isHead(), 'Only the Head of Procurement can approve this purchase order.')) return;
    if (!confirm(`Approve PO ${poNumber} as Head of Procurement?`)) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procOrders}/${encodeURIComponent(poNumber)}/approve-head`, 'PUT', {});
        procOrders = procOrders.map((o) => ((o.poNumber || o.id) === poNumber ? updated : o));
        renderProcurementOrders();
        emit(EVENTS.PROCUREMENTS_CHANGED, { id: poNumber, status: updated.status });
        window.showToast?.('PO Approved', `${poNumber} → ${updated.status.replace(/_/g, ' ')}.`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving PO ${poNumber}`, error);
    }
}

export async function approvePOSuperAdmin(poNumber) {
    if (!guard(isSuperAdmin(), 'Only the Super Admin can approve POs above PKR 500,000.')) return;
    if (!confirm(`Approve PO ${poNumber} as Super Admin?`)) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procOrders}/${encodeURIComponent(poNumber)}/approve-superadmin`, 'PUT', {});
        procOrders = procOrders.map((o) => ((o.poNumber || o.id) === poNumber ? updated : o));
        renderProcurementOrders();
        emit(EVENTS.PROCUREMENTS_CHANGED, { id: poNumber, status: updated.status });
        window.showToast?.('PO Approved', `${poNumber} issued by Super Admin.`, 'success');
    } catch (error) {
        notifyApiFailure(`Approving PO ${poNumber}`, error);
    }
}

export async function rejectPO(poNumber) {
    if (!guard(isHead(), 'Only the Head of Procurement can reject a purchase order.')) return;
    const reason = prompt(`Reason for rejecting ${poNumber}:`);
    if (reason === null) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procOrders}/${encodeURIComponent(poNumber)}/reject`, 'PUT', { reason });
        procOrders = procOrders.map((o) => ((o.poNumber || o.id) === poNumber ? updated : o));
        renderProcurementOrders();
        emit(EVENTS.PROCUREMENTS_CHANGED, { id: poNumber, status: updated.status });
    } catch (error) {
        notifyApiFailure(`Rejecting PO ${poNumber}`, error);
    }
}

/** Printable PO document with GST breakdown + authorization stamps. */
export function printProcurementPO(poNumber) {
    const order = procOrders.find((o) => (o.poNumber || o.id) === poNumber);
    if (!order) return alert('Purchase order not found in the current list.');
    const modal = document.getElementById('poPrintModal');
    const content = document.getElementById('poPrintContent');
    if (!modal || !content) return;

    const items = order.items || [];
    const subtotal = items.reduce((s, i) => s + (Number(i.orderedQty != null ? i.orderedQty : i.qty) || 0) * (Number(i.unitPrice != null ? i.unitPrice : i.price) || 0), 0);
    const gst = items.reduce((s, i) => {
        const qty = Number(i.orderedQty != null ? i.orderedQty : i.qty) || 0;
        const price = Number(i.unitPrice != null ? i.unitPrice : i.price) || 0;
        return s + qty * price * ((Number(i.taxPercent) || 0) / 100);
    }, 0);
    const grand = Math.round((subtotal + gst) * 100) / 100;

    const stamp = (label, value, color) => `
        <div style="border:1.5px solid ${color}; border-radius:6px; padding:8px 12px; min-width:180px;">
            <div style="font-size:10px; text-transform:uppercase; letter-spacing:0.5px; color:#64748b;">${label}</div>
            <div style="font-weight:800; color:${color};">${value || 'Pending'}</div>
        </div>`;

    content.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:flex-start; border-bottom:3px solid #0f766e; padding-bottom:12px;">
            <div>
                <div style="font-size:22px; font-weight:900; color:#0f766e;">MATCO FOODS</div>
                <div style="font-size:11px; color:#475569;">Starch Division — Procurement Department</div>
                <div style="font-size:11px; color:#475569;">Enterprise ERP v4.0</div>
            </div>
            <div style="text-align:right;">
                <div style="font-size:18px; font-weight:900;">PURCHASE ORDER</div>
                <div style="font-size:13px; font-weight:800; color:#0f766e;">${order.poNumber || order.id}</div>
                <div style="font-size:11px; color:#475569;">${new Date(order.createdAt || Date.now()).toLocaleString()}</div>
            </div>
        </div>
        <div style="display:grid; grid-template-columns:1fr 1fr; gap:10px; margin:14px 0;">
            <div><strong>Vendor:</strong> ${order.vendorName || order.supplier}<br>
                 <strong>CS Ref:</strong> ${order.csNumber || '—'}<br>
                 <strong>Payment Terms:</strong> ${order.paymentTerms || '—'}</div>
            <div><strong>Delivery Deadline:</strong> ${order.deliveryDeadline || '—'}<br>
                 <strong>Raised By:</strong> ${order.createdBy || order.requestedBy || '—'}<br>
                 <strong>Status:</strong> ${String(order.status).replace(/_/g, ' ')}</div>
        </div>
        <table style="width:100%; border-collapse:collapse; font-size:12px;">
            <thead>
                <tr style="background:#f1f5f9;">
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:left;">Code</th>
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:left;">Item</th>
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:right;">Qty</th>
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:right;">Unit Price</th>
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:right;">GST %</th>
                    <th style="border:1px solid #cbd5e1; padding:6px; text-align:right;">Line Total</th>
                </tr>
            </thead>
            <tbody>
                ${items.map((i) => {
                    const qty = Number(i.orderedQty != null ? i.orderedQty : i.qty) || 0;
                    const price = Number(i.unitPrice != null ? i.unitPrice : i.price) || 0;
                    const tax = Number(i.taxPercent) || 0;
                    return `<tr>
                        <td style="border:1px solid #cbd5e1; padding:6px;">${i.itemCode || i.code || '—'}</td>
                        <td style="border:1px solid #cbd5e1; padding:6px;">${i.itemName || i.name || '—'}</td>
                        <td style="border:1px solid #cbd5e1; padding:6px; text-align:right;">${qty}</td>
                        <td style="border:1px solid #cbd5e1; padding:6px; text-align:right;">${price.toFixed(2)}</td>
                        <td style="border:1px solid #cbd5e1; padding:6px; text-align:right;">${tax}%</td>
                        <td style="border:1px solid #cbd5e1; padding:6px; text-align:right;">${(qty * price * (1 + tax / 100)).toFixed(2)}</td>
                    </tr>`;
                }).join('')}
            </tbody>
        </table>
        <div style="display:flex; justify-content:flex-end; margin-top:12px;">
            <table style="font-size:12px; min-width:280px;">
                <tr><td style="padding:4px 8px; text-align:right;">Subtotal:</td><td style="padding:4px 8px; text-align:right; font-weight:700;">${money(subtotal)}</td></tr>
                <tr><td style="padding:4px 8px; text-align:right;">GST:</td><td style="padding:4px 8px; text-align:right; font-weight:700;">${money(gst)}</td></tr>
                <tr style="border-top:2px solid #0f766e;"><td style="padding:6px 8px; text-align:right; font-weight:900;">Grand Total:</td><td style="padding:6px 8px; text-align:right; font-weight:900; color:#0f766e;">${money(grand)}</td></tr>
            </table>
        </div>
        <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:22px;">
            ${stamp('Prepared By', order.createdBy || order.requestedBy, '#0369a1')}
            ${stamp('Head of Procurement', order.headApprovedBy || (order.status === 'Approved_Issued' && order.approvalTier === 'AUTO' ? 'Auto-issued' : ''), '#166534')}
            ${stamp('Super Admin', order.superAdminApprovedBy, '#7c3aed')}
        </div>
        <p style="font-size:10px; color:#64748b; margin-top:18px; border-top:1px dashed #cbd5e1; padding-top:8px;">
            This is a system-generated purchase order. Tiered authorization: ≤ PKR 100,000 auto-issued · PKR 100,001–500,000 Head approval · &gt; PKR 500,000 Super Admin approval.
        </p>`;

    modal.style.display = 'block';
}

export function closePoPrint() {
    const modal = document.getElementById('poPrintModal');
    if (modal) modal.style.display = 'none';
}

export function printPoDocument() {
    const content = document.getElementById('poPrintContent');
    if (!content) return;
    const win = window.open('', '_blank', 'width=900,height=760');
    if (!win) return alert('Allow pop-ups to print the purchase order.');
    win.document.write(`<html><head><title>Purchase Order</title><style>body{font-family:'Segoe UI',Tahoma,sans-serif;padding:24px;}</style></head><body>${content.innerHTML}</body></html>`);
    win.document.close();
    win.focus();
    win.print();
}

// ---------------------------------------------------------------------------
// TAB 3 - DAILY MANDI RATE BOARD
// ---------------------------------------------------------------------------

export function deriveCornTon() {
    const maund = Number(document.getElementById('procRateCornMaund')?.value) || 0;
    const tonEl = document.getElementById('procRateCornTon');
    if (tonEl && maund > 0 && !tonEl.dataset.manual) tonEl.value = Math.round(maund * 25 * 100) / 100;
}

function renderRateBoard() {
    const historyBody = document.getElementById('procRateHistoryBody');
    const dateEl = document.getElementById('procRateDate');
    if (dateEl && !dateEl.value) dateEl.value = new Date().toISOString().slice(0, 10);

    if (!historyBody) return;
    const rows = procRates.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    historyBody.innerHTML = rows.length ? rows.map((r) => `<tr>
        <td><strong>${r.date}</strong></td>
        <td>${money(r.cornRatePerMaund)}</td>
        <td>${money(r.cornRatePerTon)}</td>
        <td>${money(r.patayHuskRatePerTon)}</td>
        <td>${money(r.cornShellsRatePerTon)}</td>
        <td>${r.lockedBy}</td>
        <td><span class="badge-tag ${r.status === 'Active' ? 'badge-green' : 'badge-blue'}" style="font-size:11px;">${r.status}</span></td>
    </tr>`).join('') : '<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No rates locked yet.</td></tr>';
}

export async function lockDailyRates() {
    if (!guard(canRates(), 'Only the Grain & Commodity Buyer or the Head of Procurement can lock mandi rates.')) return;
    const date = document.getElementById('procRateDate')?.value || '';
    const payload = {
        date: date || undefined,
        cornRatePerMaund: Number(document.getElementById('procRateCornMaund')?.value) || 0,
        cornRatePerTon: Number(document.getElementById('procRateCornTon')?.value) || 0,
        patayHuskRatePerTon: Number(document.getElementById('procRatePatay')?.value) || 0,
        cornShellsRatePerTon: Number(document.getElementById('procRateShells')?.value) || 0,
        notes: document.getElementById('procRateNotes')?.value.trim() || ''
    };
    if (!payload.cornRatePerMaund && !payload.cornRatePerTon && !payload.patayHuskRatePerTon && !payload.cornShellsRatePerTon) {
        return alert('Enter at least one spot rate before locking the day.');
    }
    try {
        const saved = await apiCall(API_ENDPOINTS.procRates, 'POST', payload);
        procRates = [saved, ...procRates.filter((r) => r.date !== saved.date)];
        renderRateBoard();
        window.showToast?.('Rates Locked', `Mandi rates for ${saved.date} locked by ${saved.lockedBy}.`, 'success');
    } catch (error) {
        notifyApiFailure('Locking the daily mandi rates', error);
    }
}

// ---------------------------------------------------------------------------
// TAB 4 - VENDOR MASTER & QUALITY SCORECARD
// ---------------------------------------------------------------------------

function renderVendorTable() {
    const tbody = document.getElementById('procVendorBody');
    if (!tbody) return;
    const rows = procVendors.slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));

    tbody.innerHTML = rows.length ? rows.map((v) => {
        let actions = '<span style="color:#94a3b8; font-size:11px;">—</span>';
        if (canDecideVendor()) {
            if (v.status === 'Pending_Approval') {
                actions = `<div style="display:flex; gap:5px; justify-content:center;">
                    <button type="button" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:5px 9px; font-weight:800;" onclick="setVendorStatus('${v._id}','Approved')"><i class="fa-solid fa-check"></i> Approve</button>
                    <button type="button" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:5px 9px; font-weight:800;" onclick="setVendorStatus('${v._id}','Blacklisted')"><i class="fa-solid fa-ban"></i> Blacklist</button>
                </div>`;
            } else if (v.status === 'Approved' || v.status === 'High_Risk_Warning') {
                actions = `<button type="button" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:5px 9px; font-weight:800;" onclick="setVendorStatus('${v._id}','Blacklisted')"><i class="fa-solid fa-ban"></i> Blacklist</button>`;
            } else if (v.status === 'Blacklisted') {
                actions = `<button type="button" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:5px 9px; font-weight:800;" onclick="setVendorStatus('${v._id}','Approved')"><i class="fa-solid fa-rotate-left"></i> Restore</button>`;
            }
        }

        const scoreColor = v.qualityScore >= 85 ? '#166534' : v.qualityScore >= 60 ? '#b45309' : '#b91c1c';
        return `<tr>
            <td style="font-weight:800;">${v.vendorCode}</td>
            <td><strong>${v.name}</strong><br><small style="color:#64748b;">${v.bankDetails || ''}</small></td>
            <td>${v.category}</td>
            <td style="font-size:11px;">${v.contactPerson || '—'}<br>${v.phone || ''}</td>
            <td>${v.totalDeliveries || 0}</td>
            <td>${v.rejectionsCount || 0}</td>
            <td><strong style="color:${scoreColor};">${Number(v.qualityScore || 0).toFixed(1)}%</strong></td>
            <td><span class="badge-tag ${VENDOR_STATUS_BADGE[v.status] || 'badge-blue'}" style="font-size:11px;">${String(v.status).replace(/_/g, ' ')}</span></td>
            <td style="text-align:center;">${actions}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="9" style="text-align:center; color:#94a3b8; padding:14px;">No vendors onboarded yet.</td></tr>';
}

export async function onboardProcurementVendor() {
    if (!guard(canOnboardVendor(), 'Only the Vendor & GRN Coordinator or the Head can onboard vendors.')) return;
    const name = document.getElementById('procVendorName')?.value.trim() || '';
    if (!name) return alert('Vendor name is required.');
    const payload = {
        name,
        category: document.getElementById('procVendorCategory')?.value || 'General',
        ntnNumber: document.getElementById('procVendorNtn')?.value.trim() || '',
        strnNumber: document.getElementById('procVendorStrn')?.value.trim() || '',
        contactPerson: document.getElementById('procVendorContact')?.value.trim() || '',
        phone: document.getElementById('procVendorPhone')?.value.trim() || '',
        bankDetails: document.getElementById('procVendorBank')?.value.trim() || ''
    };
    try {
        const created = await apiCall(API_ENDPOINTS.procVendors, 'POST', payload);
        procVendors.push(created);
        renderVendorTable();
        renderCSBuilderVendors();
        renderPOSelectors();
        ['procVendorName', 'procVendorNtn', 'procVendorStrn', 'procVendorContact', 'procVendorPhone', 'procVendorBank'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });
        window.showToast?.('Vendor Registered', `${created.vendorCode} — ${created.name} (${created.status.replace(/_/g, ' ')}).`, 'success');
    } catch (error) {
        notifyApiFailure(`Onboarding vendor "${name}"`, error);
    }
}

export async function setVendorStatus(vendorId, status) {
    if (!guard(canDecideVendor(), 'Only the Head of Procurement can approve, warn or blacklist vendors.')) return;
    let note = '';
    if (status === 'Blacklisted') {
        note = prompt('Blacklist reason (required):') || '';
        if (!note.trim()) return alert('A blacklist reason is required.');
    }
    if (!confirm(`Set vendor to ${status.replace(/_/g, ' ')}?`)) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procVendors}/${encodeURIComponent(vendorId)}/status`, 'PUT', { status, note });
        procVendors = procVendors.map((v) => (String(v._id) === String(vendorId) ? updated : v));
        renderVendorTable();
        renderPOSelectors();
        renderCSBuilderVendors();
        window.showToast?.('Vendor Updated', `${updated.name} → ${updated.status.replace(/_/g, ' ')}.`, 'success');
    } catch (error) {
        notifyApiFailure('Updating the vendor status', error);
    }
}

// ---------------------------------------------------------------------------
// TAB 5 - GRN & BILLING READINESS
// ---------------------------------------------------------------------------

function renderGrnTable() {
    const tbody = document.getElementById('procGrnBody');
    if (!tbody) return;
    const rows = procGrn.slice();

    tbody.innerHTML = rows.length ? rows.map((r) => {
        const ready = r.billingStatus === 'Ready for Finance Billing';
        const verify = canVerifyGrn()
            ? (ready
                ? `<button type="button" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:5px 9px; font-weight:800;" onclick="verifyGrn('${r.poNumber}')"><i class="fa-solid fa-clipboard-check"></i> Verify GRN</button>`
                : '<span style="color:#b45309; font-size:11px; font-weight:700;">Awaiting QC</span>')
            : '<span style="color:#94a3b8; font-size:11px;">—</span>';

        return `<tr style="${ready ? 'background:#f0fdf4;' : ''}">
            <td><strong>${r.poNumber}</strong>${r.grnVerifiedBy ? `<br><small style="color:#166534;">verified by ${r.grnVerifiedBy}</small>` : ''}</td>
            <td>${r.vendorName}</td>
            <td><span class="badge-tag ${PO_STATUS_BADGE[r.status] || 'badge-blue'}" style="font-size:11px;">${String(r.status).replace(/_/g, ' ')}</span></td>
            <td>${r.orderedQty}</td>
            <td>${r.receivedQty}</td>
            <td>${r.remainingQty}</td>
            <td>${r.gatePasses}${r.pendingQcPasses && r.pendingQcPasses.length ? `<br><small style="color:#b45309;">QC: ${r.pendingQcPasses.join(', ')}</small>` : ''}</td>
            <td>${r.labQcCleared ? '<span class="badge-tag badge-green" style="font-size:10px;">CLEARED</span>' : '<span class="badge-tag badge-amber" style="font-size:10px;">PENDING</span>'}</td>
            <td><strong style="color:${ready ? '#166534' : '#b45309'};">${r.billingStatus}</strong></td>
            <td style="text-align:center;">${verify}</td>
        </tr>`;
    }).join('') : '<tr><td colspan="10" style="text-align:center; color:#94a3b8; padding:14px;">No goods received against POs yet.</td></tr>';
}

export async function verifyGrn(poNumber) {
    if (!guard(canVerifyGrn(), 'Only the Vendor & GRN Coordinator or the Head can verify a GRN.')) return;
    try {
        const updated = await apiCall(`${API_ENDPOINTS.procGrn}/${encodeURIComponent(poNumber)}/verify`, 'PUT', {});
        procGrn = procGrn.map((r) => (r.poNumber === poNumber ? { ...r, grnVerifiedBy: updated.grnVerifiedBy, grnVerifiedAt: updated.grnVerifiedAt } : r));
        renderGrnTable();
        window.showToast?.('GRN Verified', `${poNumber} verified for Finance billing.`, 'success');
    } catch (error) {
        notifyApiFailure(`Verifying GRN ${poNumber}`, error);
    }
}

// ---------------------------------------------------------------------------
// LEGACY COMPATIBILITY (old purchase-demand section / external callers)
// ---------------------------------------------------------------------------

export async function loadPurchaseDemands() {
    const payload = await apiCall(API_ENDPOINTS.labDemands, 'GET').catch(() => null);
    procDemands = unwrap(payload);
    return procDemands;
}

export function renderPurchaseDemands() {
    renderProcurementDemands();
}

export async function orderPurchaseDemand(demandId) {
    if (!guard(canRFQ() || canCreatePO(), 'Only Procurement staff can process purchase demands.')) return;
    try {
        await apiCall(`${API_ENDPOINTS.labDemands}/${encodeURIComponent(demandId)}/order`, 'PUT', {});
        await loadProcurementData();
    } catch (error) {
        notifyApiFailure(`Marking demand ${demandId} as ordered`, error);
    }
}

/** Ensures the command center has data on first open. */
export async function openProcurementCommandCenter() {
    switchProcTab(procActiveTab || 'demands');
    if (!procLoadedOnce) {
        await loadProcurementData();
    } else {
        renderProcurement();
        loadProcurementData();
    }
}
