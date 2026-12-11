/* ==========================================================================
 * MATCO FOODS ERP - controllers/cornController.js
 * --------------------------------------------------------------------------
 * The Corn Procurement, 2-Stage QC & Weighbridge workflow (Starch Division):
 *
 *   Sample Man (editRights 'corn_sample', sampleman)
 *     - log incoming truck + 3kg Sample 1 -> token TKN-####
 *     - monitor unloading, red HOLD / STOP UNLOADING button
 *   Lab (rehan 'lab_requisition' / nadeem.tahir 'lab_head')
 *     - Sample 1 test queue (moisture / mold / heated / broken)
 *     - the ONLY holders of Approve & Continue / Reject & Stop on a hold
 *   Weighbridge / Gate (ahmad 'gate')
 *     - gross weight entry, tare weight entry (net auto + Finance voucher),
 *       Gate Out
 *   Warehouse Manager (bilal 'warehouse')
 *     - unloading spot allocation (Silo 1 / Silo 2 / Platform / Stacks + #),
 *       finish unloading
 *
 * The backend re-guards every transition (routes/cornRoutes.js); the buttons
 * here are role-driven conveniences. All state lives in GET /corn/tokens.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { getCurrentUser, hasEditRight, hasRight } from '../auth.js';
import { emit, EVENTS } from '../events.js';

// ---------------------------------------------------------------------------
// STEP A - SAMPLE MAN: LOG INCOMING TRUCK + 3kg SAMPLE 1 -> TOKEN
// ---------------------------------------------------------------------------

/** Sample Man logs an incoming truck and generates the weighbridge token. */
export async function logCornTruck(e) {
    e.preventDefault();
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!hasEditRight('corn_sample')) {
        alert('SECURITY ALERT: Only the Sample Man can log trucks and generate tokens.');
        return;
    }

    const val = (id) => document.getElementById(id);
    const payload = {
        vehicleNumber: val('cornVehicleNo').value.trim(),
        supplierName: val('cornSupplierName').value.trim(),
        driverName: val('cornDriverName').value.trim(),
        driverPhone: val('cornDriverPhone').value.trim()
    };

    try {
        const created = await apiCall(API_ENDPOINTS.cornTokens, 'POST', payload);

        store.push('cornTokens', created);
        renderCornLedger();
        renderCornLabQueue();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: created.tokenNumber, status: created.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        e.target.reset();
        window.showToast?.('Token Generated', `${created.tokenNumber} for truck ${created.vehicleNumber} - 3kg Sample 1 recorded, awaiting the Lab test.`, 'success');
        alert(`Corn Token [${created.tokenNumber}] generated!\nTruck: ${created.vehicleNumber} (${created.supplierName})\n3kg Sample 1 recorded - waiting for Lab testing.`);
    } catch (error) {
        notifyApiFailure('Logging corn truck', error);
    }
}

// ---------------------------------------------------------------------------
// LOAD + RENDER
// ---------------------------------------------------------------------------

/** Fresh fetch of the whole corn token workflow. */
export async function loadCornTokens() {
    try {
        const payload = await apiCall(API_ENDPOINTS.cornTokens, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('cornTokens', list);
        return list;
    } catch (error) {
        console.warn('[Matco ERP][CORN] Could not load corn tokens:', error.message);
        return [];
    }
}

// ---------------------------------------------------------------------------
// LIVE WAREHOUSE STORAGE & CAPACITY GAUGES
// ---------------------------------------------------------------------------

/** Fresh fetch of the storage units (caps, stock, reservations). */
export async function loadCornStorage() {
    try {
        const payload = await apiCall(API_ENDPOINTS.cornStorage, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('warehouseStorage', list);
        return list;
    } catch (error) {
        console.warn('[Matco ERP][CORN] Could not load storage units:', error.message);
        return [];
    }
}

/**
 * Visual capacity cards: Location, Current Tons / Max Tons, Remaining Space,
 * % filled - the progress bar turns RED once the unit is > 90% full.
 */
export function renderCornStorage() {
    const grid = document.getElementById('cornStorageGauges');
    if (!grid) return;

    const units = (store.get('warehouseStorage') || []).slice().sort((a, b) => a.location.localeCompare(b.location));
    if (!units.length) {
        grid.innerHTML = `<div style="color:#94a3b8; font-size:12px; padding:8px;">Storage units initialize on first server boot.</div>`;
        return;
    }

    grid.innerHTML = units.map(u => {
        const stock = Number(u.currentStockKg || 0);
        const reserved = Number(u.reservedKg || 0);
        const cap = Number(u.maxCapacityKg || 0);
        const stockTons = stock / 1000;
        const reservedTons = reserved / 1000;
        const capTons = cap / 1000;
        const remainingTons = Math.max(0, capTons - stockTons);
        const pct = cap > 0 ? Math.min(100, Math.round((stock / cap) * 1000) / 10) : 0;
        const pctWithReserved = cap > 0 ? Math.min(100, Math.round(((stock + reserved) / cap) * 1000) / 10) : 0;
        const critical = pct > 90;
        const barColor = critical ? '#dc2626' : (pct > 70 ? '#d97706' : '#16a34a');
        const icon = u.unitType === 'Silo' ? 'fa-jar' : (u.unitType === 'Stack' ? 'fa-layer-group' : 'fa-warehouse');
        return `
            <div style="border:2px solid ${critical ? '#dc2626' : '#cbd5e1'}; border-radius:10px; padding:12px; background:${critical ? '#fef2f2' : '#fff'};">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                    <strong style="font-size:13px;"><i class="fa-solid ${icon}" style="color:#b45309;"></i> ${u.location}</strong>
                    <span class="badge-tag ${critical ? 'badge-red' : 'badge-green'}" style="font-size:10px; font-weight:800;">${pct}% FULL</span>
                </div>
                <div style="font-size:12px; color:#334155; margin-bottom:4px;"><strong>${stockTons.toLocaleString(undefined, { maximumFractionDigits: 1 })}</strong> / ${capTons.toLocaleString()} Tons</div>
                <div style="position:relative; height:14px; background:#e2e8f0; border-radius:7px; overflow:hidden; margin-bottom:6px;">
                    <div style="position:absolute; inset:0 auto 0 0; width:${pct}%; background:${barColor}; border-radius:7px;"></div>
                    ${reserved > 0 ? `<div style="position:absolute; top:0; bottom:0; left:${pct}%; width:${Math.max(0, pctWithReserved - pct)}%; background:repeating-linear-gradient(45deg, #f59e0b, #f59e0b 4px, #fbbf24 4px, #fbbf24 8px); opacity:0.85;"></div>` : ''}
                </div>
                <div style="font-size:11px; color:#64748b; display:flex; justify-content:space-between;">
                    <span>Remaining: <strong>${remainingTons.toLocaleString(undefined, { maximumFractionDigits: 1 })} Tons</strong></span>
                    ${reserved > 0 ? `<span style="color:#b45309; font-weight:700;">Loading: ${reservedTons.toLocaleString(undefined, { maximumFractionDigits: 1 })} T</span>` : ''}
                </div>
            </div>`;
    }).join('');
}

const CORN_STATUS_BADGE = {    'Sample1_Pending_Lab': 'badge-amber',
    'Initial_Rejected': 'badge-red',
    'Passed_For_Gross_Weight': 'badge-sky',
    'Pending_Warehouse_Allocation': 'badge-amber',
    'Unloading_In_Progress': 'badge-blue',
    'HOLD_PENDING_LAB': 'badge-red',
    'Partial_Rejected_To_Tare': 'badge-amber',
    'Ready_For_Tare_Weight': 'badge-purple',
    'Completed_Gate_Out': 'badge-green'
};

function statusBadge(status) {
    return `<span class="badge-tag ${CORN_STATUS_BADGE[status] || 'badge-blue'}" style="font-size:11px;">${status}</span>`;
}

/** Can the current user see the corn module at all? */
function cornStakeholder() {
    const user = getCurrentUser();
    if (!user) return false;
    return user.role === 'SUPERADMIN'
        || hasEditRight('corn_sample') || hasEditRight('warehouse')
        || hasEditRight('lab_requisition') || hasEditRight('lab_head')
        || hasRight('gate');
}

export async function renderCorn() {
    if (!cornStakeholder()) return;
    // Role-driven panels.
    const sample = document.getElementById('cornSampleManPanel');
    const monitor = document.getElementById('cornUnloadMonitorPanel');
    const lab = document.getElementById('cornLabPanel');
    const holdResolve = document.getElementById('cornHoldResolvePanel');
    const weighbridge = document.getElementById('cornWeighbridgePanel');
    const gateOut = document.getElementById('cornGateOutPanel');
    const warehouse = document.getElementById('cornWarehousePanel');
    if (sample) sample.style.display = hasEditRight('corn_sample') ? 'block' : 'none';
    if (monitor) monitor.style.display = hasEditRight('corn_sample') ? 'block' : 'none';
    // The Sample 1 test queue: rehan ('lab_requisition') OR nadeem.tahir
    // ('lab_head') - the Lab Head has full override authority on corn tokens.
    if (lab) lab.style.display = (hasEditRight('lab_requisition') || hasEditRight('lab_head')) ? 'block' : 'none';
    // Hold resolution: rehan ('lab_requisition') OR nadeem.tahir ('lab_head') ONLY.
    if (holdResolve) holdResolve.style.display = (hasEditRight('lab_requisition') || hasEditRight('lab_head')) ? 'block' : 'none';
    if (weighbridge) weighbridge.style.display = hasRight('gate') ? 'block' : 'none';
    if (gateOut) gateOut.style.display = hasRight('gate') ? 'block' : 'none';
    if (warehouse) warehouse.style.display = hasRight('warehouse') ? 'block' : 'none';

    await loadCornTokens();
    await loadCornStorage();
    await loadCornLots();
    renderCornStorage();
    renderCornLots();
    await renderSupplierScorecard();
    renderCornHoldAlert();
    renderSamplemanGateQueue();
    renderGateBulkArrivals();
    renderCornLabQueue();
    renderCornHoldResolve();
    renderCornWeighbridge();
    renderCornGateOut();
    renderCornWarehouse();
    renderCornUnloadMonitor();
    renderCornLedger();
}

// ===========================================================================
// BULK ARRIVAL TOKEN (Gatekeeper fast entry: Corn / Patay-Husk / Corn Shells)
// ===========================================================================

/** Open the fast 4-field Bulk Arrival Token modal (Gate / SUPERADMIN only). */
export function openBulkArrivalModal() {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (getCurrentUser().role !== 'SUPERADMIN' && !hasRight('gate')) {
        alert('SECURITY ALERT: Only the Gatekeeper can issue Bulk Arrival Tokens.');
        return;
    }
    const modal = document.getElementById('bulkArrivalModal');
    if (!modal) return;
    const err = document.getElementById('bulkArrivalError');
    if (err) err.style.display = 'none';
    modal.style.display = 'flex';
    const cat = document.getElementById('bulkMaterialCategory');
    if (cat) cat.focus();
}

export function closeBulkArrivalModal() {
    const modal = document.getElementById('bulkArrivalModal');
    if (modal) modal.style.display = 'none';
}

/** Submit the bulk token: POST /corn/tokens/bulk-arrival -> Awaiting_Sample_Collection. */
export async function submitBulkArrival(e) {
    e.preventDefault();
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (getCurrentUser().role !== 'SUPERADMIN' && !hasRight('gate')) {
        alert('SECURITY ALERT: Only the Gatekeeper can issue Bulk Arrival Tokens.');
        return;
    }

    const val = (id) => document.getElementById(id);
    const err = document.getElementById('bulkArrivalError');
    if (err) err.style.display = 'none';

    const payload = {
        materialCategory: val('bulkMaterialCategory').value,
        vehicleNumber: val('bulkVehicleNumber').value.trim().toUpperCase(),
        driverName: val('bulkDriverName').value.trim(),
        supplierName: val('bulkSupplierName').value.trim()
    };

    try {
        const created = await apiCall(`${API_ENDPOINTS.cornTokens}/bulk-arrival`, 'POST', payload);

        store.push('cornTokens', created);
        closeBulkArrivalModal();
        e.target.reset();
        renderGateBulkArrivals();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: created.tokenNumber, status: created.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        window.showToast?.('Bulk Token Issued', `${created.tokenNumber} (${created.materialCategory}) - truck ${created.vehicleNumber}, driver ${created.driverName}. The Sample Man has been alerted to collect the 3kg sample.`, 'success');
        alert(`Bulk Arrival Token [${created.tokenNumber}] issued!\nMaterial: ${created.materialCategory}\nVehicle: ${created.vehicleNumber} | Driver: ${created.driverName}\nThe Sample Man's screen has been alerted to collect the 3kg sample.`);
    } catch (error) {
        if (err) {
            err.textContent = error.message || 'Could not issue the bulk arrival token.';
            err.style.display = 'block';
        }
        notifyApiFailure('Issuing bulk arrival token', error);
    }
}

/** Gate's bulk-arrivals overview table (latest tokens by material category). */
export function renderGateBulkArrivals() {
    const tbody = document.getElementById('gateBulkArrivalBody');
    const badge = document.getElementById('gateBulkWaitingBadge');
    const card = document.getElementById('gateBulkArrivalCard');
    if (!tbody || !card) return;

    const user = getCurrentUser();
    const canSee = user && (user.role === 'SUPERADMIN' || hasRight('gate'));
    card.style.display = canSee ? 'block' : 'none';
    if (!canSee) return;

    const bulk = store.get('cornTokens')
        .filter(t => t.notes && String(t.notes).startsWith('Bulk arrival logged by gate')
            || t.status === 'Awaiting_Sample_Collection'
            || (t.materialCategory && t.materialCategory !== 'Corn (Raw Material)'))
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
        .slice(0, 12);

    if (badge) {
        const waiting = store.get('cornTokens').filter(t => t.status === 'Awaiting_Sample_Collection').length;
        badge.style.display = waiting ? 'inline-block' : 'none';
        badge.textContent = waiting ? `${waiting} truck(s) awaiting 3kg sample collection` : '';
    }

    if (!bulk.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:14px;">No bulk arrivals logged yet. Use the button above for fast Corn / Boiler Fuel token entry.</td></tr>`;
        return;
    }

    tbody.innerHTML = bulk.map(t => {
        const statusColor = t.status === 'Awaiting_Sample_Collection' ? '#d97706'
            : t.status === 'Completed_Gate_Out' ? '#16a34a'
            : '#0284c7';
        return `<tr>
            <td style="font-weight:800; color:#0f766e;">${t.tokenNumber}</td>
            <td>${t.materialCategory || 'Corn (Raw Material)'}</td>
            <td style="font-weight:700;">${t.vehicleNumber}</td>
            <td>${t.driverName || '—'}</td>
            <td>${t.supplierName || '—'}</td>
            <td style="color:${statusColor}; font-weight:700;">${String(t.status).replace(/_/g, ' ')}</td>
        </tr>`;
    }).join('');
}

// ===========================================================================
// SAMPLE MAN: VEHICLES WAITING AT GATE FOR SAMPLE (+ live popup banner)
// ===========================================================================

/**
 * Sample Man's live gate queue: every token in 'Awaiting_Sample_Collection'
 * needs the 3kg sample logged. Also drives the blinking "NEW VEHICLE AT
 * GATE" banner text.
 */
export function renderSamplemanGateQueue() {
    const panel = document.getElementById('cornSamplemanGateQueuePanel');
    const banner = document.getElementById('cornBulkArrivalAlert');
    const bannerText = document.getElementById('cornBulkArrivalAlertText');
    const tbody = document.getElementById('cornSamplemanGateQueueBody');
    if (!panel || !tbody) return;

    const isSampleMan = hasEditRight('corn_sample');
    const user = getCurrentUser();
    if (!isSampleMan || !user) {
        panel.style.display = 'none';
        if (banner) banner.style.display = 'none';
        return;
    }
    panel.style.display = 'block';

    const waiting = store.get('cornTokens')
        .filter(t => t.status === 'Awaiting_Sample_Collection')
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    // Live popup banner - most recent waiting vehicle first.
    if (banner) {
        if (waiting.length) {
            const t = waiting[0];
            if (bannerText) {
                bannerText.textContent = `NEW GATE ARRIVAL: Token #${t.tokenNumber} - ${t.materialCategory || 'Corn (Raw Material)'} - Vehicle ${t.vehicleNumber} - Driver ${t.driverName || 'n/a'}. Proceed to Gate to collect sample.`;
            }
            banner.style.display = 'block';
        } else {
            banner.style.display = 'none';
        }
    }

    if (!waiting.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No vehicles waiting at the gate right now. You will be alerted live when the Gatekeeper logs a bulk arrival.</td></tr>`;
        return;
    }

    tbody.innerHTML = waiting.map(t => `<tr>
        <td style="font-weight:800; color:#92400e;">${t.tokenNumber}</td>
        <td>${t.materialCategory || 'Corn (Raw Material)'}</td>
        <td style="font-weight:700;">${t.vehicleNumber}</td>
        <td>${t.driverName || '—'}</td>
        <td>${t.supplierName || 'Not Provided'}</td>
        <td>${t.createdAt ? new Date(t.createdAt).toLocaleString() : '—'}</td>
        <td style="text-align:center;">
            <button onclick="collectSampleForLab('${t.tokenNumber}')" class="badge-tag" style="cursor:pointer; background:#0d9488; color:#fff; border:none; border-radius:6px; padding:7px 12px; font-weight:800;">
                <i class="fa-solid fa-flask"></i> Log Sample &amp; Send to Lab
            </button>
        </td>
    </tr>`).join('');
}

// ---------------------------------------------------------------------------
// SAMPLE MAN LIVE POLL - gate arrivals pop up WITHOUT any manual refresh.
// The bell poll (30 s) delivers the GATE_BULK_ARRIVAL toast; this faster
// poll keeps the "Pending Gate Samples" queue and the blinking banner in
// sync seconds after the Gatekeeper logs the truck.
// ---------------------------------------------------------------------------
let cornGatePollHandle = null;

/** TRUE for corn-only sessions (sampleman): no store/lab rights at all. */
function isCornOnlySession() {
    const user = getCurrentUser();
    if (!user || user.role === 'SUPERADMIN') return false;
    const rights = user.rights || [];
    return rights.length > 0 && rights.every((r) => r === 'corn_sample');
}

export function startCornGatePolling() {
    if (!isCornOnlySession()) return;
    stopCornGatePolling();
    cornGatePollHandle = setInterval(async () => {
        if (!getCurrentUser()) return;
        try {
            await loadCornTokens();
            renderSamplemanGateQueue();
            renderSampleTracker();
        } catch (error) {
            console.warn('[Matco ERP][CORN] Gate-arrival poll failed:', error.message);
        }
    }, 10000);
}

export function stopCornGatePolling() {
    if (cornGatePollHandle) clearInterval(cornGatePollHandle);
    cornGatePollHandle = null;
}

// ---------------------------------------------------------------------------
// LIVE VEHICLE & SAMPLE TRACKING COMMAND BOARD (multi-sampler dashboard)
// ---------------------------------------------------------------------------

/** Live stage badge for every corn-token status. */
const TRACKER_STAGE = {
    Awaiting_Sample_Collection:   { label: 'At Gate',                color: '#92400e', bg: '#fef3c7' },
    Sample1_Pending_Lab:          { label: 'In Lab QC',              color: '#6d28d9', bg: '#f5f3ff' },
    Passed_For_Gross_Weight:      { label: 'At Weighbridge',         color: '#0369a1', bg: '#e0f2fe' },
    Pending_Warehouse_Allocation: { label: 'At Weighbridge',         color: '#0369a1', bg: '#e0f2fe' },
    Unloading_In_Progress:        { label: 'Unloading at Silo/Stack',color: '#0f766e', bg: '#ccfbf1' },
    HOLD_PENDING_LAB:             { label: 'STOPPED / ON HOLD',      color: '#991b1b', bg: '#fee2e2' },
    Partial_Rejected_To_Tare:     { label: 'At Weighbridge (Partial)', color: '#b45309', bg: '#ffedd5' },
    Ready_For_Tare_Weight:        { label: 'At Weighbridge (Tare)',  color: '#0369a1', bg: '#e0f2fe' },
    Initial_Rejected:             { label: 'REJECTED',               color: '#991b1b', bg: '#fee2e2' },
    Completed_Gate_Out:           { label: 'Completed',              color: '#166534', bg: '#dcfce7' }
};

const STOPPED_STATUSES = ['HOLD_PENDING_LAB', 'Initial_Rejected', 'Partial_Rejected_To_Tare'];

function trackerStamp(who, when) {
    if (!who) return '<span style="color:#94a3b8;">—</span>';
    const time = when ? `<br><small style="color:#64748b;">${new Date(when).toLocaleString()}</small>` : '';
    return `<strong>${who}</strong>${time}`;
}

/**
 * Multi-sampler "Live Vehicle & Sample Tracking Command Board".
 *   4 KPI cards -> Section A (actionable gate queue) -> Section B (every truck
 *   in the mill with its live stage, sample-man accountability and hold
 *   transparency). Visible to corn_sample holders (and read-only stakeholders).
 */
export function renderSampleTracker() {
    const kpiGate = document.getElementById('stKpiGate');
    if (!kpiGate) return;   // tracker view not in the DOM

    const user = getCurrentUser();
    const canCollect = user && (user.role === 'SUPERADMIN' || hasEditRight('corn_sample'));
    const tokens = store.get('cornTokens') || [];

    const atGate = tokens.filter(t => t.status === 'Awaiting_Sample_Collection')
        .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const inLab = tokens.filter(t => t.status === 'Sample1_Pending_Lab');
    const active = tokens.filter(t => ['Unloading_In_Progress', 'Passed_For_Gross_Weight',
        'Pending_Warehouse_Allocation', 'Ready_For_Tare_Weight'].includes(t.status));
    const stopped = tokens.filter(t => STOPPED_STATUSES.includes(t.status));

    // ---- 4 LIVE KPI CARDS ------------------------------------------------
    kpiGate.textContent = atGate.length;
    document.getElementById('stKpiLab').textContent = inLab.length;
    document.getElementById('stKpiUnload').textContent = active.length;
    document.getElementById('stKpiHold').textContent = stopped.length;

    // ---- LIVE BANNERS ----------------------------------------------------
    const gateAlert = document.getElementById('trackerGateAlert');
    const gateText = document.getElementById('trackerGateAlertText');
    if (gateAlert && gateText) {
        if (atGate.length) {
            const t = atGate[0];
            gateText.textContent = `NEW GATE ARRIVAL: Token #${t.tokenNumber} - ${t.materialCategory || 'Corn (Raw Material)'} - Vehicle ${t.vehicleNumber} - Driver ${t.driverName || 'n/a'}. Proceed to Gate to collect sample.`;
            gateAlert.style.display = 'block';
        } else {
            gateAlert.style.display = 'none';
        }
    }

    const holdAlert = document.getElementById('trackerHoldAlert');
    const holdText = document.getElementById('trackerHoldAlertText');
    if (holdAlert && holdText) {
        if (stopped.length) {
            holdText.textContent = stopped.map(t => {
                const reason = t.holdReason || (t.sample2Hold && t.sample2Hold.holdReason) || 'No reason recorded';
                const who = t.heldBy || (t.sample2Hold && t.sample2Hold.heldBy) || 'unknown';
                return `${t.tokenNumber} (truck ${t.vehicleNumber}): "${reason}" - stopped by ${who}`;
            }).join(' | ');
            holdAlert.style.display = 'block';
        } else {
            holdAlert.style.display = 'none';
        }
    }

    // ---- SECTION A: ACTIONABLE GATE QUEUE --------------------------------
    const gateBody = document.getElementById('trackerGateQueueBody');
    if (gateBody) {
        if (!atGate.length) {
            gateBody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:14px;">No trucks waiting at the gate right now. You will be alerted the moment the Gatekeeper logs a bulk arrival.</td></tr>`;
        } else {
            gateBody.innerHTML = atGate.map(t => `<tr>
                <td style="font-weight:800; color:#92400e;">${t.tokenNumber}</td>
                <td>${t.materialCategory || 'Corn (Raw Material)'}</td>
                <td style="font-weight:700;">${t.vehicleNumber}</td>
                <td>${t.driverName || '—'}</td>
                <td style="font-size:12px;">${t.createdAt ? new Date(t.createdAt).toLocaleString() : '—'}</td>
                <td style="text-align:center;">
                    ${canCollect
                        ? `<button onclick="collectSampleForLab('${t.tokenNumber}')" class="badge-tag" style="cursor:pointer; background:#0d9488; color:#fff; border:none; border-radius:6px; padding:8px 14px; font-weight:800;"><i class="fa-solid fa-flask"></i> Collect 3kg Sample &amp; Send to Lab</button>`
                        : '<span class="badge-tag badge-blue">Sample Man only</span>'}
                </td>
            </tr>`).join('');
        }
    }

    // ---- SECTION B: LIVE PLANT VEHICLE TRACKER ---------------------------
    const vehicleBody = document.getElementById('trackerVehicleBody');
    if (vehicleBody) {
        const all = tokens.slice()
            .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
            .slice(0, 60);
        if (!all.length) {
            vehicleBody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:14px;">No trucks in the mill yet.</td></tr>`;
        } else {
            vehicleBody.innerHTML = all.map(t => {
                const stage = TRACKER_STAGE[t.status] || { label: t.status, color: '#475569', bg: '#f8fafc' };
                const isStopped = STOPPED_STATUSES.includes(t.status);
                const rowStyle = isStopped ? 'background:#fef2f2; border-left:4px solid #dc2626;' : '';
                const s1 = trackerStamp(t.sample1CollectedBy || t.sampleCollectedBy, t.sample1CollectedAt || t.sampleCollectedAt);
                const s2 = trackerStamp(t.sample2CollectedBy, t.sample2CollectedAt);
                const reason = t.holdReason || (t.sample2Hold && t.sample2Hold.holdReason) || '';
                const who = t.heldBy || (t.sample2Hold && t.sample2Hold.heldBy) || '';
                const holdCell = (reason || who)
                    ? `<span style="color:#991b1b; font-weight:700;">${reason || 'No reason recorded'}</span>${who ? `<br><small style="color:#7f1d1d;">Stopped by ${who}</small>` : ''}`
                    : '<span style="color:#94a3b8;">—</span>';
                return `<tr style="${rowStyle}">
                    <td style="font-weight:800;">${t.tokenNumber}</td>
                    <td style="font-size:12px;">${t.materialCategory || 'Corn (Raw Material)'}</td>
                    <td style="font-size:12px;">${t.vehicleNumber}<br><small style="color:#64748b;">${t.driverName || '—'}</small></td>
                    <td style="font-size:12px;">${t.supplierName || '—'}</td>
                    <td><span class="badge-tag" style="background:${stage.bg}; color:${stage.color}; font-weight:800; font-size:11px;">${stage.label}</span></td>
                    <td style="font-size:12px;">${s1}</td>
                    <td style="font-size:12px;">${s2}</td>
                    <td style="font-size:12px;">${holdCell}</td>
                </tr>`;
            }).join('');
        }
    }
}

/**
 * "Log 3kg Sample & Send to Lab": PUT /corn/tokens/:id/collect-sample ->
 * status Sample1_Pending_Lab, which drops the truck into rehan /
 * nadeem.tahir's Lab Testing queue immediately.
 */export async function collectSampleForLab(tokenNumber) {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!hasEditRight('corn_sample')) {
        alert('SECURITY ALERT: Only the Sample Man can log the 3kg gate sample.');
        return;
    }
    if (!window.confirm(`Confirm the 3kg sample has been collected at the gate for token ${tokenNumber}? It will be sent to the Lab testing queue.`)) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/collect-sample`, 'PUT', {});

        const idx = store.get('cornTokens').findIndex(t => t.tokenNumber === tokenNumber);
        if (idx >= 0) store.get('cornTokens')[idx] = updated;

        renderSamplemanGateQueue();
        renderSampleTracker();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: updated.tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        window.showToast?.('Sample Sent to Lab', `${updated.tokenNumber} (${updated.materialCategory}) - truck ${updated.vehicleNumber}. The Lab testing queue has been notified.`, 'success');
    } catch (error) {
        notifyApiFailure('Logging 3kg sample for ' + tokenNumber, error);
    }
}

/** Blinking "PENDING HOLD" banner for all five corn stakeholders. */
function renderCornHoldAlert() {
    const alert = document.getElementById('cornHoldAlert');
    if (!alert) return;

    const user = getCurrentUser();
    const canSee = user && (
        user.role === 'SUPERADMIN'
        || hasEditRight('corn_sample') || hasEditRight('lab_requisition') || hasEditRight('lab_head')
        || hasRight('warehouse') || hasRight('gate')
    );

    const held = store.get('cornTokens').filter(t => t.status === 'HOLD_PENDING_LAB');
    if (!canSee || !held.length) {
        alert.style.display = 'none';
        return;
    }

    alert.style.display = 'block';
    document.getElementById('cornHoldAlertText').textContent = held.map(t =>
        `${t.tokenNumber} - truck ${t.vehicleNumber} (${t.supplierName}): "${t.sample2Hold && t.sample2Hold.holdReason ? t.sample2Hold.holdReason : 'No reason recorded'}" - held by ${t.sample2Hold ? t.sample2Hold.heldBy : '?'}`
    ).join(' | ');
}

/** Step B - Lab Sample 1 test queue. */
function renderCornLabQueue() {
    const tbody = document.getElementById('cornLabQueueBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const pending = store.get('cornTokens').filter(t => t.status === 'Sample1_Pending_Lab');
    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No corn samples awaiting the Sample 1 test.</td></tr>`;
        return;
    }

    pending.forEach(t => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}</td>
                <td style="font-size:12px;">${t.supplierName}</td>
                <td style="font-size:12px; color:#7c3aed;"><i class="fa-solid fa-flask"></i> 3kg sample taken at the gate</td>
                <td style="text-align:center;">
                    <div style="display:grid; grid-template-columns: repeat(4, 1fr); gap:4px; max-width:340px; margin:0 auto 6px auto; font-size:11px;">
                        <input type="number" id="s1m_${t.tokenNumber}" placeholder="Moisture %" min="0" max="100" step="0.1" style="padding:4px;">
                        <input type="number" id="s1mo_${t.tokenNumber}" placeholder="Mold %" min="0" max="100" step="0.1" style="padding:4px;">
                        <select id="s1h_${t.tokenNumber}" style="padding:4px;">
                            <option value="false">Not Heated</option>
                            <option value="true">Heated</option>
                        </select>
                        <input type="number" id="s1b_${t.tokenNumber}" placeholder="Broken %" min="0" max="100" step="0.1" style="padding:4px;">
                    </div>
                    <button onclick="testCornSample1('${t.tokenNumber}', 'Passed')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                        <i class="fa-solid fa-check"></i> Approve
                    </button>
                    <button onclick="testCornSample1('${t.tokenNumber}', 'Rejected')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">
                        <i class="fa-solid fa-xmark"></i> Reject
                    </button>
                </td>
            </tr>`;
    });
}

/** "Approved by Lab Head (nadeem.tahir)" vs assistant badge for a token. */
function labApprovalBadge(t, stage) {
    const lab = stage === 'hold' ? (t.sample2Hold || {}) : (t.sample1Lab || {});
    if (!lab.approvedBy) return '';
    const isHead = lab.approvedByRole === 'lab_head';
    const roleLabel = isHead ? 'Lab Head' : 'Lab Assistant';
    return `<div style="margin-top:3px;"><span class="badge-tag ${isHead ? 'badge-purple' : 'badge-blue'}" style="font-size:10px; font-weight:800;">
                <i class="fa-solid fa-stamp"></i> Approved by ${roleLabel} (${lab.approvedBy})
            </span></div>`;
}

/** Step B - Lab submits the Sample 1 result (rehan OR nadeem.tahir override). */
export async function testCornSample1(tokenNumber, decision, idPrefix = 's1') {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!hasEditRight('lab_requisition') && !hasEditRight('lab_head')) {
        alert('SECURITY ALERT: Only the Lab Assistant or Lab Head can test corn samples.');
        return;
    }

    const val = (id) => document.getElementById(id);
    const payload = {
        moisture: Number(val(`${idPrefix}m_${tokenNumber}`) ? val(`${idPrefix}m_${tokenNumber}`).value : NaN),
        mold: Number(val(`${idPrefix}mo_${tokenNumber}`) ? val(`${idPrefix}mo_${tokenNumber}`).value : NaN),
        heated: val(`${idPrefix}h_${tokenNumber}`) ? val(`${idPrefix}h_${tokenNumber}`).value === 'true' : false,
        broken: Number(val(`${idPrefix}b_${tokenNumber}`) ? val(`${idPrefix}b_${tokenNumber}`).value : NaN),
        decision
    };
    if ([payload.moisture, payload.mold, payload.broken].some(v => !Number.isFinite(v) || v < 0)) {
        alert('Enter Moisture, Mold and Broken percentages (0-100) before deciding.');
        return;
    }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/sample1`, 'PUT', payload);
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornLabQueue();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        const approverLabel = hasEditRight('lab_head') ? 'Lab Head' : 'Lab Assistant';
        window.showToast?.(decision === 'Passed' ? `Sample 1 Approved by ${approverLabel}` : 'Sample 1 Rejected',
            `${tokenNumber}: approved by ${approverLabel} (${getCurrentUser().username}) - ${decision === 'Passed' ? 'sent to the Weighbridge for the gross weight' : 'truck rejected at the first stage (Gate Out)'}.`, 'success');
    } catch (error) {
        notifyApiFailure(`Testing Sample 1 for ${tokenNumber}`, error);
    }
}

/** Step C1 - Weighbridge (Gate) records the GROSS weight. */
export async function enterCornGrossWeight(tokenNumber) {
    if (!hasRight('gate')) {
        alert('SECURITY ALERT: Only the Weighbridge/Gate can record weights.');
        return;
    }
    const weight = prompt(`GROSS weight (kg) for token ${tokenNumber}:`);
    if (weight === null) return;
    const w = Number(weight);
    if (!Number.isFinite(w) || w <= 0) { alert('Enter a valid gross weight in kg.'); return; }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/gross-weight`, 'PUT', { weight: w });
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornWeighbridge();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Gross Weight Recorded', `${tokenNumber}: ${w} kg - the Warehouse Manager will allocate an unloading spot.`, 'success');
    } catch (error) {
        notifyApiFailure(`Recording gross weight for ${tokenNumber}`, error);
    }
}

/** Step D - Warehouse Manager allocates the unloading spot and starts. */
export async function allocateCornSpot(tokenNumber) {
    if (!hasRight('warehouse')) {
        alert('SECURITY ALERT: Only the Warehouse Manager can allocate unloading spots.');
        return;
    }
    const spot = prompt(`Unloading spot for ${tokenNumber}?\nType exactly one of: Silo 1, Silo 2, Platform, Stacks`);
    if (spot === null) return;
    const location = spot.trim();
    if (!['Silo 1', 'Silo 2', 'Platform', 'Stacks'].includes(location)) {
        alert('Invalid spot. Choose: Silo 1, Silo 2, Platform or Stacks.');
        return;
    }
    let stackNumber = '';
    if (location === 'Stacks') {
        stackNumber = prompt('Stack number (required for Stacks):');
        if (stackNumber === null) return;
        stackNumber = stackNumber.trim();
        if (!stackNumber) { alert('A stack number is required when unloading onto Stacks.'); return; }
    }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/allocate`, 'PUT', { location, stackNumber });
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornWarehouse();
        renderCornUnloadMonitor();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Unloading Started', `${tokenNumber}: ${location}${stackNumber ? ` (Stack ${stackNumber})` : ''} - Sample Man is monitoring with Sample 2.`, 'success');
    } catch (error) {
        notifyApiFailure(`Allocating spot for ${tokenNumber}`, error);
    }
}

/** Step D - Warehouse finishes unloading -> Ready_For_Tare_Weight. */
export async function completeCornUnloading(tokenNumber) {
    if (!hasRight('warehouse')) {
        alert('SECURITY ALERT: Only the Warehouse Manager can complete unloading.');
        return;
    }
    if (!confirm(`Confirm unloading COMPLETE for ${tokenNumber}? The truck goes to the weighbridge for the tare weight.`)) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/unloading-complete`, 'PUT', {});
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornWarehouse();
        renderCornWeighbridge();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Unloading Complete', `${tokenNumber} is ready for the tare weight.`, 'success');
    } catch (error) {
        notifyApiFailure(`Completing unloading for ${tokenNumber}`, error);
    }
}

/** Step E - Sample Man's red HOLD / STOP UNLOADING button (requires a reason). */
export async function triggerCornHold(tokenNumber) {
    if (!hasEditRight('corn_sample')) {
        alert('SECURITY ALERT: Only the Sample Man can trigger a unloading hold.');
        return;
    }
    const reason = prompt(`HOLD / STOP UNLOADING for ${tokenNumber}\nEnter the Sample 2 failure reason (required):`);
    if (reason === null) return;
    if (!reason.trim()) { alert('A hold reason is required.'); return; }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/hold`, 'PUT', { holdReason: reason.trim() });
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornUnloadMonitor();
        renderCornHoldAlert();
        renderCornHoldResolve();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('HOLD TRIGGERED', `${tokenNumber}: unloading STOPPED - the Lab must Approve & Continue or Reject & Stop.`, 'error');
    } catch (error) {
        notifyApiFailure(`Triggering hold for ${tokenNumber}`, error);
    }
}

/** Step F - Lab resolution (rehan / nadeem.tahir ONLY), with optional Sample 2 moisture. */
export async function resolveCornHold(tokenNumber, resolution) {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!hasEditRight('lab_requisition') && !hasEditRight('lab_head')) {
        alert('SECURITY ALERT: Only the Lab (Assistant or Head) can resolve a hold.');
        return;
    }
    const label = resolution === 'Approved_Continue' ? 'APPROVE & CONTINUE unloading' : 'REJECT & STOP (partially unloaded truck goes to tare)';
    // Optional Sample 2 moisture, entered by the Lab during its hold inspection.
    // Above 18.0% only Reject & Stop is allowed (mandatory rejection, enforced
    // server-side too).
    const moistureRaw = prompt(`Sample 2 moisture % for ${tokenNumber} (optional - press Cancel/OK empty to skip):\nStandard limit 14.0% - above 18.0% only Reject & Stop is allowed.`);
    let moisture = null;
    if (moistureRaw !== null && moistureRaw.trim() !== '') {
        moisture = Number(moistureRaw.trim());
        if (!Number.isFinite(moisture) || moisture < 0 || moisture > 100) {
            alert('Sample 2 moisture must be a number between 0 and 100.');
            return;
        }
        if (resolution === 'Approved_Continue' && moisture > 18) {
            alert(`Sample 2 moisture ${moisture}% exceeds the 18.0% reject limit - you can only REJECT & STOP this load.`);
            return;
        }
    }
    if (!confirm(`${label} for ${tokenNumber}?${moisture != null ? `\nSample 2 moisture: ${moisture}%` : ''}`)) return;

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/hold-resolve`, 'PUT', moisture != null ? { resolution, moisture } : { resolution });
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornHoldAlert();
        renderCornHoldResolve();
        renderCornUnloadMonitor();
        renderCornWeighbridge();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Hold Resolved', `${tokenNumber}: ${label}.`, 'success');
    } catch (error) {
        notifyApiFailure(`Resolving hold for ${tokenNumber}`, error);
    }
}

/** Step C2 - Weighbridge records the TARE weight (net auto + Finance voucher). */
export async function enterCornTareWeight(tokenNumber) {
    if (!hasRight('gate')) {
        alert('SECURITY ALERT: Only the Weighbridge/Gate can record weights.');
        return;
    }
    const weight = prompt(`TARE weight (kg) for token ${tokenNumber}:\n(Net = Gross - Tare is computed automatically and the Finance payment voucher is booked.)`);
    if (weight === null) return;
    const w = Number(weight);
    if (!Number.isFinite(w) || w < 0) { alert('Enter a valid tare weight in kg.'); return; }

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/tare-weight`, 'PUT', { weight: w });
        const updated = (outcome && outcome.token) ? outcome.token : outcome;
        store.replaceWhere('cornTokens', t => t.tokenNumber === tokenNumber, updated);

        renderCornWeighbridge();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        const w = updated.weights || {};
        const moistureNote = w.moisturePct != null ? ` | Moisture ${w.moisturePct}% -> deduction ${w.moistureDeductionWeight} kg, final payable ${w.finalPayableWeight} kg` : '';
        window.showToast?.('Tare Recorded - Net Calculated',
            `${tokenNumber}: net ${updated.weights.netWeight} kg (gross ${updated.weights.grossWeight} - tare ${w}). Finance voucher ${outcome.voucher ? outcome.voucher.id : updated.voucherId} booked.${moistureNote}`, 'success');
    } catch (error) {
        notifyApiFailure(`Recording tare weight for ${tokenNumber}`, error);
    }
}

// ---------------------------------------------------------------------------
// DIGITAL WEIGHBRIDGE SLIP (KANTA PARCHI) + QR GATE-OUT VERIFICATION
// ---------------------------------------------------------------------------

/** Build the printable Kanta Parchi HTML for a slip payload. */
function buildCornSlipHtml(slip) {
    const lab = slip.labClearance || {};
    const stamp = (lab.sample1 === 'Passed')
        ? `<div style="text-align:center; margin:10px 0 0 0;">
               <span style="display:inline-block; border:3px double #16a34a; color:#16a34a; padding:6px 16px; border-radius:6px; font-weight:900; letter-spacing:1px; transform:rotate(-4deg);">LAB CLEARED</span>
               <div style="font-size:10px; color:#166534; margin-top:3px;">Sample 1 by ${lab.sample1By || 'Lab'}${lab.sample2Resolution ? ` | Sample 2: ${lab.sample2Resolution === 'Approved_Continue' ? 'Approved' : 'Rejected &amp; Stopped'} by ${lab.sample2By || 'Lab'}` : ''}</div>
           </div>`
        : `<div style="text-align:center; margin:10px 0 0 0;">
               <span style="display:inline-block; border:3px double #dc2626; color:#dc2626; padding:6px 16px; border-radius:6px; font-weight:900; letter-spacing:1px; transform:rotate(-4deg);">REJECTED AT INITIAL SAMPLE</span>
           </div>`;

    let qrSvg = '<div style="color:#dc2626; font-size:11px;">QR library unavailable</div>';
    if (typeof window.qrcode === 'function') {
        try {
            const qr = window.qrcode(0, 'M'); // typeNumber 0 = auto-size
            qr.addData(slip.qrPayload);
            qr.make();
            qrSvg = qr.createSvgTag({ cellSize: 3, margin: 4, scalable: true });
        } catch (e) {
            qrSvg = `<div style="color:#dc2626; font-size:11px;">QR error: ${String(e && e.message || e)}</div>`;
        }
    }

    const row = (k, v, strong) => `<tr>
            <td style="padding:5px 8px; border-bottom:1px dashed #cbd5e1; font-size:12px; color:#334155; font-weight:600;">${k}</td>
            <td style="padding:5px 8px; border-bottom:1px dashed #cbd5e1; font-size:12px; text-align:right; ${strong ? 'font-weight:900;' : ''}">${v}</td>
        </tr>`;

    return `
    <div style="font-family:'Segoe UI',Tahoma,sans-serif; border:2px solid #0f172a; border-radius:10px; padding:16px; background:#fff;">
        <div style="text-align:center; border-bottom:2px solid #0f172a; padding-bottom:8px;">
            <h2 style="margin:0; font-size:19px; color:#0f172a;">MATCO FOODS ERP</h2>
            <p style="margin:2px 0 0 0; font-size:12px; font-weight:800; color:#0284c7; text-transform:uppercase;">Starch Division &mdash; Digital Weighbridge Slip (Kanta Parchi)</p>
            <p style="margin:2px 0 0 0; font-size:11px; color:#64748b;">Slip # <strong>${slip.slipNumber}</strong> &bull; Token <strong>${slip.tokenNumber}</strong></p>
        </div>
        <table style="width:100%; border-collapse:collapse; margin-top:8px;">
            ${row('Vehicle #', slip.vehicleNumber, true)}
            ${row('Supplier', slip.supplierName, true)}
            ${slip.driverName ? row('Driver', slip.driverName) : ''}
            ${row('Warehouse / Silo Location', `${slip.location || '&mdash;'}${slip.stackNumber ? ` (Stack ${slip.stackNumber})` : ''}`)}
            ${row('Gross Weight', `${slip.grossWeight != null ? slip.grossWeight + ' kg' : '—'}`, true)}
            ${row('Tare Weight', `${slip.tareWeight != null ? slip.tareWeight + ' kg' : '—'}`, true)}
            ${row('Net Weight', `${slip.netWeight != null ? slip.netWeight + ' kg' : '—'}`, true)}
            ${row('Moisture', slip.moisturePct != null ? slip.moisturePct + '%' : '—')}
            ${row('Moisture Deduction', slip.moistureDeductionWeight != null ? `- ${slip.moistureDeductionWeight} kg` : '—')}
            ${row('FINAL PAYABLE WEIGHT', slip.finalPayableWeight != null ? slip.finalPayableWeight + ' kg' : '—', true)}
            ${slip.lotId ? row('Corn Lot', slip.lotId) : ''}
            ${slip.voucherId ? row('Finance Voucher', slip.voucherId) : ''}
            ${row('Status', slip.status)}
        </table>
        <div style="display:flex; gap:16px; align-items:center; margin-top:12px; border-top:2px solid #0f172a; padding-top:12px;">
            <div style="flex:0 0 auto;">${qrSvg}</div>
            <div style="flex:1; font-size:10.5px; color:#475569; line-height:1.6;">
                <strong>Verification QR</strong><br>Scan at the gate to verify this truck before
                <strong>GATE OUT</strong>.<br>
                <span style="font-family:monospace; font-size:10px;">${slip.qrPayload}</span><br>
                <span style="color:#94a3b8;">Generated: ${new Date().toLocaleString()}</span>
            </div>
        </div>
        ${stamp}
        <div style="display:flex; justify-content:space-between; margin-top:22px; font-size:10.5px; color:#475569;">
            <div style="text-align:center; border-top:1px solid #94a3b8; width:140px; padding-top:5px;">Weighbridge Operator</div>
            <div style="text-align:center; border-top:1px solid #94a3b8; width:140px; padding-top:5px;">Driver Signature</div>
            <div style="text-align:center; border-top:1px solid #94a3b8; width:140px; padding-top:5px;">Security Gate</div>
        </div>
    </div>`;
}

/** Open the printable Kanta Parchi modal for a tare-finalized token. */
export async function printCornSlip(tokenNumber) {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    try {
        const payload = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(tokenNumber)}/slip`, 'GET');
        const slip = payload && payload.data ? payload.data : payload;

        document.getElementById('cornSlipContent').innerHTML = buildCornSlipHtml(slip);
        document.getElementById('cornSlipModal').style.display = 'flex';
        window.showToast?.('Kanta Parchi Ready', `${slip.slipNumber} generated - print it for the gate.`, 'success');
    } catch (error) {
        notifyApiFailure(`Generating the weighbridge slip for ${tokenNumber}`, error);
    }
}

export function closeCornSlipModal() {
    const m = document.getElementById('cornSlipModal');
    if (m) m.style.display = 'none';
}

/** Print action from inside the slip modal (standalone print window). */
export function printCornSlipWindow() {
    const content = document.getElementById('cornSlipContent');
    if (!content) return;
    const printWindow = window.open('', '', 'height=760,width=640');
    if (!printWindow) { alert('Pop-up blocked - allow pop-ups to print the slip.'); return; }
    printWindow.document.write('<html><head><title>Matco Foods - Weighbridge Slip (Kanta Parchi)</title>');
    printWindow.document.write('<style>body{font-family:Arial;padding:16px;} @page{size:A5;margin:10mm;}</style>');
    printWindow.document.write('</head><body>');
    printWindow.document.write(content.innerHTML);
    printWindow.document.write('</body></html>');
    printWindow.document.close();
    printWindow.focus();
    setTimeout(() => { printWindow.print(); }, 400);
}

// ---------------------------------------------------------------------------
// STRICT QR / TOKEN GATE-OUT VERIFICATION (gatekeeper)
// ---------------------------------------------------------------------------

let cornGateOutPending = null;

/** Open the strict verification modal for a token ready to leave. */
export function cornGateOut(tokenNumber) {
    if (!hasRight('gate')) {
        alert('SECURITY ALERT: Only the Weighbridge/Gate can perform Gate Out.');
        return;
    }
    const t = store.findWhere('cornTokens', x => x.tokenNumber === tokenNumber);
    const w = (t && t.weights) || {};
    const info = document.getElementById('cornGateOutInfo');
    if (info) {
        info.innerHTML = `
            <div style="font-weight:900; font-size:14px; color:#0f172a;">${tokenNumber}</div>
            <div>Truck: <strong>${t ? t.vehicleNumber : '?'}</strong> &bull; Supplier: <strong>${t ? t.supplierName : '?'}</strong></div>
            <div>Net: <strong>${w.netWeight != null ? w.netWeight + ' kg' : '—'}</strong> &bull; Final payable: <strong>${w.finalPayableWeight != null ? w.finalPayableWeight + ' kg' : '—'}</strong></div>
            <div style="margin-top:6px; color:#b45309;">Confirm the printed Kanta Parchi QR code, then scan/type the Token Number below.</div>`;
    }
    const err = document.getElementById('cornGateOutError');
    if (err) err.style.display = 'none';
    const input = document.getElementById('cornGateOutVerifyInput');
    if (input) { input.value = ''; input.focus(); }
    cornGateOutPending = tokenNumber;
    document.getElementById('cornGateOutModal').style.display = 'flex';
}

export function closeCornGateOutModal() {
    const m = document.getElementById('cornGateOutModal');
    if (m) m.style.display = 'none';
    cornGateOutPending = null;
}

/** Submit the verification: strict token match + eligibility enforced server-side. */
export async function cornVerifyGateOut(event) {
    if (event) event.preventDefault();
    if (!hasRight('gate')) {
        alert('SECURITY ALERT: Only the Weighbridge/Gate can perform Gate Out.');
        return;
    }
    const input = document.getElementById('cornGateOutVerifyInput');
    const errEl = document.getElementById('cornGateOutError');
    const verifiedToken = input ? input.value.trim() : '';
    if (!cornGateOutPending || !verifiedToken) {
        if (errEl) { errEl.textContent = 'Scan/type the Token Number from the slip QR code.'; errEl.style.display = 'block'; }
        return;
    }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(cornGateOutPending)}/gate-out`, 'PUT', { verifiedToken });
        store.replaceWhere('cornTokens', t => t.tokenNumber === cornGateOutPending, updated);
        closeCornGateOutModal();

        renderCornWeighbridge();
        renderCornGateOut();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: updated.tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        const exitAt = updated.gateOutAt ? new Date(updated.gateOutAt).toLocaleString() : 'now';
        window.showToast?.('Gate Out Verified & Complete', `${updated.tokenNumber}: truck left with ${updated.weights.netWeight} kg net corn. Exit recorded at ${exitAt}.`, 'success');
    } catch (error) {
        if (errEl) {
            errEl.textContent = (error && error.message) ? error.message : `Gate Out verification failed for ${cornGateOutPending}.`;
            errEl.style.display = 'block';
        }
        notifyApiFailure(`Gate out verification for ${cornGateOutPending}`, error);
    }
}

/** Quick verify box on the Gate Out tab: token typed/scanned -> gate out. */
export async function cornVerifyGateOutByToken() {
    const input = document.getElementById('cornGateOutTokenInput');
    const msg = document.getElementById('cornGateOutVerifyMsg');
    const verifiedToken = input ? input.value.trim() : '';
    if (!verifiedToken) {
        if (msg) { msg.style.color = '#dc2626'; msg.textContent = 'Scan/type the Token Number first.'; }
        return;
    }
    if (!hasRight('gate')) {
        alert('SECURITY ALERT: Only the Weighbridge/Gate can perform Gate Out.');
        return;
    }

    try {
        const updated = await apiCall(`${API_ENDPOINTS.cornTokens}/${encodeURIComponent(verifiedToken)}/gate-out`, 'PUT', { verifiedToken });
        store.replaceWhere('cornTokens', t => t.tokenNumber === updated.tokenNumber, updated);
        if (input) input.value = '';
        if (msg) { msg.style.color = '#166534'; msg.textContent = `${updated.tokenNumber}: GATE OUT at ${new Date(updated.gateOutAt).toLocaleString()} (by ${updated.gateOutBy}).`; }

        renderCornWeighbridge();
        renderCornGateOut();
        renderCornLedger();
        emit(EVENTS.CORN_TOKEN_CHANGED, { id: updated.tokenNumber, status: updated.status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Gate Out Verified & Complete', `${updated.tokenNumber}: exit timestamp recorded (${new Date(updated.gateOutAt).toLocaleString()}).`, 'success');
    } catch (error) {
        if (msg) { msg.style.color = '#dc2626'; msg.textContent = (error && error.message) ? error.message : 'Verification failed.'; }
        notifyApiFailure(`Gate out verification for ${verifiedToken}`, error);
    }
}

/** Gate Out tab queue: tare-finalized trucks awaiting verified exit. */
function renderCornGateOut() {
    const tbody = document.getElementById('cornGateOutBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const queue = store.get('cornTokens').filter(t =>
        (t.weights && t.weights.netWeight != null &&
            (t.status === 'Ready_For_Tare_Weight' || t.status === 'Partial_Rejected_To_Tare')) ||
        t.status === 'Initial_Rejected');

    if (!queue.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:14px;">No trucks waiting at the gate - all exits verified.</td></tr>`;
        return;
    }

    queue.forEach(t => {
        const w = t.weights || {};
        const slipCell = w.netWeight != null
            ? `<button onclick="printCornSlip('${t.tokenNumber}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:11px; padding:3px 8px; font-weight:800;"><i class="fa-solid fa-receipt"></i> Print Slip</button>`
            : '<span style="color:#94a3b8; font-size:11px;">—</span>';
        const action = `<button onclick="cornGateOut('${t.tokenNumber}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-qr"></i> Verify &amp; Gate Out</button>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}<br><small style="color:#64748b;">${t.supplierName}</small></td>
                <td>${statusBadge(t.status)}</td>
                <td style="font-weight:700;">${w.netWeight != null ? w.netWeight : '—'}</td>
                <td style="font-weight:800; color:#166534;">${w.finalPayableWeight != null ? w.finalPayableWeight + ' kg' : '—'}</td>
                <td style="text-align:center;">${slipCell}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

// ---------------------------------------------------------------------------
// LOT GENERATION + FIFO ISSUANCE + TRACEABILITY
// ---------------------------------------------------------------------------

/** Fresh fetch of the corn lots in FIFO order (oldest first). */
export async function loadCornLots() {
    try {
        const payload = await apiCall(API_ENDPOINTS.cornLots, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('cornLots', list);
        return list;
    } catch (error) {
        console.warn('[Matco ERP][CORN] Could not load corn lots:', error.message);
        return [];
    }
}

/** FIFO lot ledger table + issuance panel visibility (warehouse right only). */
export function renderCornLots() {
    const panel = document.getElementById('cornFifoPanel');
    if (panel) panel.style.display = hasRight('warehouse') ? 'block' : 'none';

    const tbody = document.getElementById('cornLotsBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const lots = store.get('cornLots') || [];
    if (!lots.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:14px;">No corn lots yet - lots are generated automatically when a truck's tare weight is recorded.</td></tr>`;
        return;
    }

    lots.forEach((lot, idx) => {
        const active = lot.status === 'Active' && lot.availableQuantity > 0;
        const isOldest = idx === 0 && active;
        const unloadDate = lot.unloadedDate ? new Date(lot.unloadedDate).toISOString().slice(0, 10) : '—';
        const statusCell = active
            ? `<span class="badge-tag ${isOldest ? 'badge-green' : 'badge-amber'}" style="font-size:11px;">${isOldest ? 'NEXT OUT (FIFO)' : 'Active - waiting'}</span>`
            : `<span class="badge-tag badge-red" style="font-size:11px;">Exhausted</span>`;
        const action = active
            ? `<button onclick="issueCornFifo(null, '${lot.lotId}')" class="badge-tag ${isOldest ? 'badge-green' : 'badge-amber'}" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">${isOldest ? 'Issue (oldest - allowed)' : 'Issue (FIFO check)'}</button>`
            : '<span style="color:#94a3b8; font-size:11px;">—</span>';

        tbody.innerHTML += `
            <tr>
                <td><strong>${lot.lotId}</strong><br><small style="color:#64748b; font-size:10px;">${lot.tokenNumber}</small></td>
                <td style="font-size:12px;">${unloadDate}</td>
                <td style="font-size:12px;">${lot.siloOrStackLocation || '—'}</td>
                <td style="font-size:12px;">${lot.supplierName || '—'}</td>
                <td>${lot.labMoisture != null ? `<span class="badge-tag ${lot.labMoisture > 18 ? 'badge-red' : (lot.labMoisture > 14 ? 'badge-amber' : 'badge-green')}" style="font-size:11px;">${lot.labMoisture}%</span>` : '—'}</td>
                <td style="font-weight:700;">${lot.availableQuantity} kg</td>
                <td>${statusCell}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/**
 * FIFO issuance to production. Called from the form (auto-FIFO) or from a lot
 * row button (manual pick - server enforces the strict FIFO warning/block).
 */
export async function issueCornFifo(e, lotId) {
    if (e && e.preventDefault) e.preventDefault();
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!hasRight('warehouse')) {
        alert('SECURITY ALERT: Only the Warehouse Manager can issue corn to production.');
        return;
    }

    const qtyEl = document.getElementById('cornIssueQty');
    const refEl = document.getElementById('cornIssueRef');
    const quantity = Number(qtyEl ? qtyEl.value : 0);
    if (!Number.isFinite(quantity) || quantity <= 0) { alert('Enter the corn quantity in kg to issue.'); return; }
    const productionRef = refEl ? refEl.value.trim() : '';

    if (lotId) {
        const oldest = (store.get('cornLots') || []).find(l => l.status === 'Active' && l.availableQuantity > 0);
        if (oldest && oldest.lotId !== lotId) {
            if (!confirm(`FIFO WARNING!\n${oldest.lotId} (unloaded ${new Date(oldest.unloadedDate).toISOString().slice(0, 10)}) still has ${oldest.availableQuantity} kg available.\nThe server will BLOCK this issuance - continue anyway to see the strict FIFO warning?`)) return;
        }
    }
    if (!confirm(`Issue ${quantity} kg of corn to production${lotId ? ` from ${lotId}` : ' (automatic FIFO - oldest lot first)'}?`)) return;

    try {
        const body = { quantityKg: quantity };
        if (lotId) body.lotId = lotId;
        if (productionRef) body.productionRef = productionRef;
        const outcome = await apiCall(`${API_ENDPOINTS.cornLots}/issue`, 'POST', body);

        await loadCornLots();
        await loadCornStorage();
        renderCornLots();
        renderCornStorage();
        emit(EVENTS.CORN_TOKEN_CHANGED, { issued: outcome.issued });
        emit(EVENTS.NOTIFICATIONS_REFRESH);

        const result = document.getElementById('cornFifoResult');
        if (result) {
            result.style.display = 'block';
            result.innerHTML = `<strong style="color:#166534;"><i class="fa-solid fa-circle-check"></i> Issued ${outcome.issued} kg to production${outcome.productionRef ? ` for ${outcome.productionRef}` : ''} - FIFO breakdown:</strong>
                <table class="custom-table" style="margin-top:6px;">
                    <thead><tr><th>Lot</th><th>Silo / Stack</th><th>Taken (kg)</th><th>Left in Lot</th><th>Lot Status</th></tr></thead>
                    <tbody>${outcome.breakdown.map(b => `<tr><td><strong>${b.lotId}</strong></td><td>${b.location}</td><td>${b.quantityKg} kg</td><td>${b.remainingInLot} kg</td><td>${b.lotStatus}</td></tr>`).join('')}</tbody>
                </table>`;
        }
        if (qtyEl) qtyEl.value = '';
        window.showToast?.('Corn Issued (FIFO)', `${outcome.issued} kg issued from ${outcome.breakdown.map(b => b.lotId).join(' + ')}.`, 'success');
    } catch (error) {
        notifyApiFailure('Issuing corn to production', error);
    }
}

/** Lot Traceability lookup - by Lot ID or Token Number. */
export async function lookupCornLot(idOverride) {
    const input = document.getElementById('cornTraceInput');
    const result = document.getElementById('cornTraceResult');
    if (!input || !result) return;
    const id = (idOverride || input.value || '').trim();
    if (!id) { alert('Enter a Lot ID (LOT-2026-001) or Token Number (TKN-1001).'); return; }

    try {
        const payload = await apiCall(`${API_ENDPOINTS.cornLots}/lookup/${encodeURIComponent(id)}`, 'GET');
        const { lot, token } = payload.data || {};
        if (!lot) { result.innerHTML = `<p style="color:#dc2626; font-weight:700;">No corn lot found for "${id}".</p>`; return; }

        const s1 = token && token.sample1Lab && token.sample1Lab.result
            ? `Moisture ${token.sample1Lab.moisture}% | Mold ${token.sample1Lab.mold}% | Heated: ${token.sample1Lab.heated ? 'Yes' : 'No'} | Broken ${token.sample1Lab.broken}% - <strong>${token.sample1Lab.result}</strong> by ${token.sample1Lab.testedBy}`
            : 'No Sample 1 test recorded';
        const consumed = (lot.consumptions || []);
        const consumptionRows = consumed.length
            ? consumed.map(c => `<tr><td>${c.productionRef || '—'}</td><td>${c.quantityKg} kg</td><td>${c.consumedBy}</td><td>${c.consumedAt ? new Date(c.consumedAt).toISOString().slice(0, 10) : '—'}</td></tr>`).join('')
            : `<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:10px;">Not yet consumed by any production batch.</td></tr>`;

        result.innerHTML = `
            <div style="border:2px solid #7c3aed; border-radius:10px; padding:14px; background:#fff;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; flex-wrap:wrap; gap:6px;">
                    <strong style="font-size:15px;"><i class="fa-solid fa-barcode" style="color:#7c3aed;"></i> ${lot.lotId} <small style="color:#64748b;">(${lot.tokenNumber})</small></strong>
                    <span class="badge-tag ${lot.status === 'Active' ? 'badge-green' : 'badge-red'}" style="font-size:11px;">${lot.status} - ${lot.availableQuantity} kg left of ${lot.initialQuantity} kg</span>
                </div>
                <table class="custom-table" style="margin-bottom:10px;">
                    <tbody>
                        <tr><td style="width:180px; color:#64748b;">Supplier</td><td><strong>${lot.supplierName || '—'}</strong></td></tr>
                        <tr><td style="color:#64748b;">Vehicle</td><td>${(token && token.vehicleNumber) || lot.vehicleNumber || '—'}</td></tr>
                        <tr><td style="color:#64748b;">Lab Test Report (Sample 1)</td><td>${s1}</td></tr>
                        <tr><td style="color:#64748b;">Lab Moisture (lot)</td><td>${lot.labMoisture != null ? lot.labMoisture + '%' : '—'}</td></tr>
                        <tr><td style="color:#64748b;">Stored In (Silo / Stack)</td><td><strong>${lot.siloOrStackLocation || '—'}</strong></td></tr>
                        <tr><td style="color:#64748b;">Unloaded Date</td><td>${lot.unloadedDate ? new Date(lot.unloadedDate).toISOString().slice(0, 10) : '—'}</td></tr>
                        <tr><td style="color:#64748b;">Weights (kg)</td><td>Gross ${token && token.weights && token.weights.grossWeight != null ? token.weights.grossWeight : '—'} | Tare ${token && token.weights && token.weights.tareWeight != null ? token.weights.tareWeight : '—'} | Net ${token && token.weights && token.weights.netWeight != null ? token.weights.netWeight : '—'}${token && token.weights && token.weights.finalPayableWeight != null ? ` | Final Payable ${token.weights.finalPayableWeight}` : ''}</td></tr>
                        <tr><td style="color:#64748b;">Finance Voucher</td><td>${(token && token.voucherId) || '—'}</td></tr>
                    </tbody>
                </table>
                <strong style="font-size:12px; color:#7c3aed;">Consumed by Production:</strong>
                <table class="custom-table" style="margin-top:6px;">
                    <thead><tr><th>Production Batch Ref</th><th>Quantity</th><th>Issued By</th><th>Date</th></tr></thead>
                    <tbody>${consumptionRows}</tbody>
                </table>
            </div>`;
    } catch (error) {
        result.innerHTML = `<p style="color:#dc2626; font-weight:700;"><i class="fa-solid fa-triangle-exclamation"></i> ${error.message || 'Lookup failed.'}</p>`;
    }
}

// ---------------------------------------------------------------------------
// SUPPLIER QUALITY SCORECARD & RISK RATING
// ---------------------------------------------------------------------------

/** Fresh fetch of the supplier scorecard (metrics + persisted risk status). */
export async function loadSupplierScorecards() {
    try {
        const payload = await apiCall(API_ENDPOINTS.cornScorecard, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('supplierScorecards', list);
        return list;
    } catch (error) {
        console.warn('[Matco ERP][CORN] Could not load supplier scorecard:', error.message);
        return [];
    }
}

/** Can the current user toggle risk status? (Admin or Lab Head) */
function canManageSupplierStatus() {
    const user = getCurrentUser();
    if (!user) return false;
    return user.role === 'SUPERADMIN' || hasEditRight('lab_head');
}

/**
 * Renders the scorecard table into EVERY container with id
 * supplierScorecardBody (Procurement dashboard + Admin Panel) and updates the
 * blacklisted-supplier warning banner on the Procurement dashboard.
 */
export async function renderSupplierScorecard() {
    await loadSupplierScorecards();
    const rows = store.get('supplierScorecards') || [];

    // Blacklist warning banner (Adeel's Procurement dashboard + everywhere rendered).
    document.querySelectorAll('[id="procurementBlacklistAlert"]').forEach(alert => {
        const blacklisted = rows.filter(r => r.status === 'Blacklisted');
        if (!alert) return;
        if (blacklisted.length) {
            alert.style.display = 'block';
            const text = document.getElementById('procurementBlacklistAlertText');
            if (text) {
                text.textContent = blacklisted.map(r =>
                    `${r.supplierName} (blacklisted by ${r.statusBy || 'admin'})`).join(' | ')
                    + ' - no purchase orders and no gate tokens for these suppliers.';
            }
        } else {
            alert.style.display = 'none';
        }
    });

    const canManage = canManageSupplierStatus();
    document.querySelectorAll('[id="supplierScorecardBody"]').forEach(tbody => {
        if (!tbody) return;
        tbody.innerHTML = '';

        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; color:#94a3b8; padding:14px;">No supplier history yet - metrics appear after corn trucks are logged.</td></tr>`;
            return;
        }

        rows.forEach(r => {
            const badge = r.status === 'Blacklisted'
                ? '<span class="badge-tag badge-red" style="font-size:11px; font-weight:800;">Blacklisted</span>'
                : (r.status === 'High_Risk_Warning'
                    ? '<span class="badge-tag badge-amber" style="font-size:11px; font-weight:800;">High_Risk_Warning</span>'
                    : '<span class="badge-tag badge-green" style="font-size:11px; font-weight:800;">Preferred</span>');
            const barColor = r.score >= 80 ? '#16a34a' : (r.score >= 50 ? '#d97706' : '#dc2626');
            const scoreCell = `
                <div style="min-width:120px;">
                    <div style="position:relative; height:10px; background:#e2e8f0; border-radius:5px; overflow:hidden;">
                        <div style="position:absolute; inset:0 auto 0 0; width:${r.score}%; background:${barColor};"></div>
                    </div>
                    <span style="font-size:11px; font-weight:800; color:${barColor};">${r.score}%</span>
                </div>`;
            const action = canManage
                ? (r.status === 'Blacklisted'
                    ? `<button onclick="toggleSupplierStatus('${r.supplierName.replace(/'/g, "\\'")}', 'Preferred')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">Restore Preferred</button>`
                    : `<button onclick="toggleSupplierStatus('${r.supplierName.replace(/'/g, "\\'")}', 'Blacklisted')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;">Blacklist</button>`)
                : '<span style="color:#94a3b8; font-size:11px;">—</span>';

            tbody.innerHTML += `
                <tr>
                    <td><strong>${r.supplierName}</strong></td>
                    <td style="font-weight:700;">${r.totalTrucks}</td>
                    <td style="color:${r.sample1Rejections > 0 ? '#dc2626' : 'inherit'}; font-weight:${r.sample1Rejections > 0 ? 700 : 400};">${r.sample1Rejections}</td>
                    <td>${r.sample2Holds}</td>
                    <td style="color:${r.sample2HoldRejections > 0 ? '#dc2626' : 'inherit'}; font-weight:${r.sample2HoldRejections > 0 ? 700 : 400};">${r.sample2HoldRejections}</td>
                    <td>${r.avgMoisture != null ? r.avgMoisture + '%' : '—'}</td>
                    <td>${scoreCell}</td>
                    <td>${badge}</td>
                    <td style="text-align:center;">${action}</td>
                </tr>`;
        });
    });
}

/** Admin / Lab Head: toggle a supplier between Blacklisted and Preferred. */
export async function toggleSupplierStatus(supplierName, status) {
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    if (!canManageSupplierStatus()) {
        alert('SECURITY ALERT: Only the Admin or the Lab Head can change a supplier risk status.');
        return;
    }
    const label = status === 'Blacklisted'
        ? `BLACKLIST supplier "${supplierName}"? No new gate tokens will be accepted for them.`
        : `Restore supplier "${supplierName}" to Preferred?`;
    if (!confirm(label)) return;

    try {
        await apiCall(`${API_ENDPOINTS.cornScorecard}/suppliers/${encodeURIComponent(supplierName)}/status`, 'PUT', { status });
        await renderSupplierScorecard();
        emit(EVENTS.CORN_TOKEN_CHANGED, { supplier: supplierName, status });
        emit(EVENTS.NOTIFICATIONS_REFRESH);
        window.showToast?.('Supplier Status Updated', `${supplierName} is now ${status}.`, status === 'Blacklisted' ? 'error' : 'success');
    } catch (error) {
        notifyApiFailure(`Updating status for supplier "${supplierName}"`, error);
    }
}

// ---------------------------------------------------------------------------
// SUPPLIER RATE AGREEMENTS (3-Way Match leg 1 - Procurement / Admin)
// ---------------------------------------------------------------------------

/** Fresh fetch of supplier rate agreements. */
export async function loadSupplierRates() {
    try {
        const payload = await apiCall(API_ENDPOINTS.cornRates, 'GET');
        const list = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('cornRateAgreements', list);
        return list;
    } catch (error) {
        console.warn('[Matco ERP][CORN] Could not load rate agreements:', error.message);
        return [];
    }
}

/** Render the Procurement rate agreement card (rates + outstanding dues). */
export async function renderSupplierRates() {
    const tbody = document.getElementById('procRateBody');
    if (!tbody) return;
    await loadSupplierRates();

    let balances = null;
    try {
        const payload = await apiCall(API_ENDPOINTS.financeCornPay, 'GET');
        balances = (payload && payload.balances) || null;
    } catch (error) { /* finance endpoint is accounts-only - rates table still renders */ }

    const rows = store.get('cornRateAgreements') || [];
    tbody.innerHTML = '';
    if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No rate agreements yet - set the agreed rate above so Finance can match payments.</td></tr>`;
        return;
    }
    rows.forEach(r => {
        const b = balances && balances[r.supplierName];
        tbody.innerHTML += `
            <tr>
                <td><strong>${r.supplierName}</strong></td>
                <td>PKR ${r.ratePerUnit.toLocaleString()} / ${r.unit}</td>
                <td style="font-weight:800; color:${b && b.due > 0 ? '#b45309' : '#166534'};">${b ? 'PKR ' + b.due.toLocaleString() : '—'}</td>
                <td style="font-weight:700; color:#166534;">${b ? 'PKR ' + b.totalPaid.toLocaleString() : '—'}</td>
                <td style="font-size:11px;">${r.setBy || '—'}</td>
            </tr>`;
    });
}

/** Procurement / Admin: set (or update) a supplier rate agreement. */
export async function setSupplierRate(event) {
    if (event) event.preventDefault();
    if (!getCurrentUser()) { alert('SECURITY ALERT: You must be logged in.'); return; }
    const user = getCurrentUser();
    if (user.role !== 'SUPERADMIN' && !hasEditRight('procurement')) {
        alert('SECURITY ALERT: Only Procurement or the Admin may set supplier rate agreements.');
        return;
    }
    const name = (document.getElementById('rateSupplierName') || {}).value;
    const unit = (document.getElementById('rateUnit') || {}).value || 'Maund';
    const ratePerUnit = Number((document.getElementById('ratePerUnit') || {}).value);
    if (!name || !Number.isFinite(ratePerUnit) || ratePerUnit < 0) {
        alert('Enter a supplier name and a valid rate (PKR per unit).');
        return;
    }

    try {
        await apiCall(`${API_ENDPOINTS.cornRates}/${encodeURIComponent(name.trim())}`, 'PUT', { unit, ratePerUnit });
        await renderSupplierRates();
        emit(EVENTS.CORN_TOKEN_CHANGED, { supplier: name.trim(), rate: ratePerUnit });
        window.showToast?.('Rate Agreement Saved', `${name.trim()}: PKR ${ratePerUnit.toLocaleString()} per ${unit} - Finance can now 3-way match this supplier.`, 'success');
    } catch (error) {
        notifyApiFailure(`Setting the rate agreement for "${name}"`, error);
    }
}

// ---------------------------------------------------------------------------
// TABLE RENDERERS
// ---------------------------------------------------------------------------

/** Weighbridge table (ahmad): gross entry, tare entry, gate out + moisture deduction breakdown. */
function renderCornWeighbridge() {
    const tbody = document.getElementById('cornWeighbridgeBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const active = store.get('cornTokens').filter(t => t.status !== 'Completed_Gate_Out' && t.status !== 'Initial_Rejected');
    if (!active.length) {
        tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; color:#94a3b8; padding:14px;">No tokens on the weighbridge.</td></tr>`;
        return;
    }

    active.forEach(t => {
        let action = '<span style="color:#94a3b8; font-size:11px;">—</span>';
        if (t.status === 'Passed_For_Gross_Weight') {
            action = `<button onclick="enterCornGrossWeight('${t.tokenNumber}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-weight-scale"></i> Enter Gross Weight</button>`;
        } else if (t.status === 'Ready_For_Tare_Weight' && t.weights && t.weights.netWeight == null) {
            action = `<button onclick="enterCornTareWeight('${t.tokenNumber}')" class="badge-tag badge-purple" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-weight-scale"></i> Enter Tare Weight</button>`;
        } else if (t.status === 'Ready_For_Tare_Weight' && t.weights && t.weights.netWeight != null) {
            action = `<button onclick="printCornSlip('${t.tokenNumber}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-receipt"></i> Print Weighbridge Slip</button>
                <button onclick="cornGateOut('${t.tokenNumber}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800; margin-left:4px;"><i class="fa-solid fa-qr"></i> Verify &amp; Gate Out</button>`;
        } else if (t.status === 'Partial_Rejected_To_Tare') {
            action = `<button onclick="enterCornTareWeight('${t.tokenNumber}')" class="badge-tag badge-amber" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-weight-scale"></i> Re-weigh Tare (Partial)</button>`;
        }

        const w = t.weights || {};
        const moistureCell = w.moisturePct != null
            ? `<span class="badge-tag ${w.moisturePct > 18 ? 'badge-red' : (w.moisturePct > 14 ? 'badge-amber' : 'badge-green')}" style="font-size:11px;">${w.moisturePct}%</span>`
            : '—';
        const deductionCell = w.moistureDeductionWeight != null
            ? (w.moistureDeductionWeight > 0 ? `<span style="color:#b45309; font-weight:700;">-${w.moistureDeductionWeight} kg</span>` : '<span style="color:#166534;">0 kg (≤14%)</span>')
            : '—';

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong>${labApprovalBadge(t, 'sample1')}</td>
                <td style="font-size:12px;">${t.vehicleNumber}<br><small style="color:#64748b;">${t.supplierName}</small></td>
                <td>${statusBadge(t.status)}</td>
                <td style="font-weight:700;">${w.grossWeight != null ? w.grossWeight : '—'}</td>
                <td style="font-weight:700;">${w.tareWeight != null ? w.tareWeight : '—'}</td>
                <td style="font-weight:700;">${w.netWeight != null ? w.netWeight : '—'}</td>
                <td>${moistureCell}</td>
                <td>${deductionCell}</td>
                <td style="font-weight:800; color:#166534;">${w.finalPayableWeight != null ? w.finalPayableWeight + ' kg' : '—'}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/** Warehouse table (bilal): allocate spot + finish unloading. */
function renderCornWarehouse() {
    const tbody = document.getElementById('cornWarehouseBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const queue = store.get('cornTokens').filter(t =>
        t.status === 'Pending_Warehouse_Allocation' || t.status === 'Unloading_In_Progress' || t.status === 'HOLD_PENDING_LAB');
    if (!queue.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No trucks waiting for warehouse allocation or unloading.</td></tr>`;
        return;
    }

    queue.forEach(t => {
        const alloc = t.warehouseAllocation && t.warehouseAllocation.location
            ? `${t.warehouseAllocation.location}${t.warehouseAllocation.stackNumber ? ` (Stack ${t.warehouseAllocation.stackNumber})` : ''}` : '—';

        let action = '<span style="color:#94a3b8; font-size:11px;">—</span>';
        if (t.status === 'Pending_Warehouse_Allocation') {
            action = `<button onclick="allocateCornSpot('${t.tokenNumber}')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-play"></i> Select Spot &amp; Start Unloading</button>`;
        } else if (t.status === 'Unloading_In_Progress') {
            action = `<button onclick="completeCornUnloading('${t.tokenNumber}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-flag-checkered"></i> Finish Unloading</button>`;
        } else if (t.status === 'HOLD_PENDING_LAB') {
            action = `<span class="badge-tag badge-red" style="font-size:11px; font-weight:800;">HELD - awaiting Lab decision</span>`;
        }

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}<br><small style="color:#64748b;">${t.supplierName}</small></td>
                <td style="font-weight:700;">${t.weights && t.weights.grossWeight != null ? t.weights.grossWeight : '—'}</td>
                <td style="font-size:12px;">${alloc}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/** Sample Man monitor: unloading in progress with the red HOLD button. */
function renderCornUnloadMonitor() {
    const tbody = document.getElementById('cornUnloadMonitorBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const monitor = store.get('cornTokens').filter(t =>
        t.status === 'Unloading_In_Progress' || t.status === 'HOLD_PENDING_LAB' || t.status === 'Pending_Warehouse_Allocation');
    if (!monitor.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">Nothing to monitor right now.</td></tr>`;
        return;
    }

    monitor.forEach(t => {
        const alloc = t.warehouseAllocation && t.warehouseAllocation.location
            ? `${t.warehouseAllocation.location}${t.warehouseAllocation.stackNumber ? ` (Stack ${t.warehouseAllocation.stackNumber})` : ''}` : '—';

        let action = '<span style="color:#94a3b8; font-size:11px;">—</span>';
        if (t.status === 'Unloading_In_Progress') {
            action = `<button onclick="triggerCornHold('${t.tokenNumber}')" class="badge-tag" style="cursor:pointer; border:none; font-size:11px; padding:5px 12px; font-weight:900; background:#dc2626; color:#fff;"><i class="fa-solid fa-hand"></i> HOLD / STOP UNLOADING</button>`;
        } else if (t.status === 'HOLD_PENDING_LAB') {
            action = `<span class="badge-tag badge-red" style="font-size:11px; font-weight:800;">HOLD PENDING LAB</span>`;
        }

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}</td>
                <td>${statusBadge(t.status)}</td>
                <td style="font-size:12px;">${alloc}</td>
                <td style="text-align:center;">${action}</td>
            </tr>`;
    });
}

/** Lab hold resolution queue (rehan / nadeem.tahir ONLY). */
function renderCornHoldResolve() {
    const tbody = document.getElementById('cornHoldResolveBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const canResolve = hasEditRight('lab_requisition') || hasEditRight('lab_head');
    const held = store.get('cornTokens').filter(t => t.status === 'HOLD_PENDING_LAB');
    if (!held.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:14px;">No holds awaiting resolution.</td></tr>`;
        return;
    }

    held.forEach(t => {
        const resolution = canResolve
            ? `<button onclick="resolveCornHold('${t.tokenNumber}', 'Approved_Continue')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-check-double"></i> Approve &amp; Continue</button>
               <button onclick="resolveCornHold('${t.tokenNumber}', 'Rejected_Stop')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800; margin-left:4px;"><i class="fa-solid fa-ban"></i> Reject &amp; Stop</button>`
            : `<span class="badge-tag badge-red" style="font-size:11px;">LAB ONLY</span>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}<br><small style="color:#64748b;">${t.supplierName}</small></td>
                <td style="font-size:12px; color:#991b1b; font-weight:600;">${t.sample2Hold && t.sample2Hold.holdReason ? t.sample2Hold.holdReason : '—'}</td>
                <td style="font-size:11px; color:#64748b;">${t.sample2Hold ? t.sample2Hold.heldBy : '—'}</td>
                <td style="text-align:center;">${resolution}${labApprovalBadge(t, 'hold')}</td>
            </tr>`;
    });
}

/** Full ledger for every corn stakeholder. */
function renderCornLedger() {
    const tbody = document.getElementById('cornLedgerBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const tokens = store.get('cornTokens');
    if (!tokens.length) {
        tbody.innerHTML = `<tr><td colspan="13" style="text-align:center; color:#94a3b8; padding:14px;">No corn tokens yet.</td></tr>`;
        return;
    }

    tokens.forEach(t => {
        const s1 = t.sample1Lab && t.sample1Lab.result
            ? `M:${t.sample1Lab.moisture}% Mo:${t.sample1Lab.mold}% H:${t.sample1Lab.heated ? 'Y' : 'N'} B:${t.sample1Lab.broken}% (${t.sample1Lab.result})`
            : '—';
        const alloc = t.warehouseAllocation && t.warehouseAllocation.location
            ? `${t.warehouseAllocation.location}${t.warehouseAllocation.stackNumber ? ` (#${t.warehouseAllocation.stackNumber})` : ''}` : '—';
        const hold = t.sample2Hold && (t.sample2Hold.isHeld || t.sample2Hold.resolution)
            ? `<br><small style="color:#dc2626; font-weight:700;">HOLD: ${t.sample2Hold.holdReason || ''}${t.sample2Hold.moisture != null ? ` (S2 ${t.sample2Hold.moisture}%)` : ''}${t.sample2Hold.resolution ? ` -> ${t.sample2Hold.resolution} by ${t.sample2Hold.resolvedBy}` : ''}</small>` : '';
        const w = t.weights || {};
        const moistureCell = w.moisturePct != null
            ? `<span class="badge-tag ${w.moisturePct > 18 ? 'badge-red' : (w.moisturePct > 14 ? 'badge-amber' : 'badge-green')}" style="font-size:11px;">${w.moisturePct}%</span>`
            : '—';
        const deductionCell = w.moistureDeductionWeight != null
            ? (w.moistureDeductionWeight > 0 ? `<span style="color:#b45309; font-weight:700;">-${w.moistureDeductionWeight}</span>` : '0')
            : '—';

        tbody.innerHTML += `
            <tr>
                <td><strong>${t.tokenNumber}</strong></td>
                <td style="font-size:12px;">${t.vehicleNumber}</td>
                <td style="font-size:12px;">${t.supplierName}</td>
                <td>${statusBadge(t.status)}${hold}${labApprovalBadge(t, 'sample1')}</td>
                <td style="font-size:11px;">${s1}</td>
                <td style="font-size:11px;">${alloc}</td>
                <td style="font-weight:700;">${w.grossWeight != null ? w.grossWeight : '—'}</td>
                <td style="font-weight:700;">${w.tareWeight != null ? w.tareWeight : '—'}</td>
                <td style="font-weight:700;">${w.netWeight != null ? w.netWeight : '—'}</td>
                <td>${moistureCell}</td>
                <td>${deductionCell}</td>
                <td style="font-weight:800; color:#166534;">${w.finalPayableWeight != null ? w.finalPayableWeight : '—'}</td>
                <td style="font-size:11px;">${t.voucherId || '—'}</td>
            </tr>`;
    });
}
