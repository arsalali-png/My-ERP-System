import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/fleet';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['fuel','assets','trips','audit']) {
        const el = document.getElementById('flPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('flTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'fuel') renderFuel();
    if (sub === 'assets') renderAssets();
    if (sub === 'trips') renderTrips();
    if (sub === 'audit') renderAudit();
    loadKPI();
}

export async function renderFleet() { switchTab('fuel'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/fleet-summary', 'GET');
        if ($('kpiDieselStock')) $('kpiDieselStock').textContent = kpi.liveDieselStockLiters || 0;
        if ($('kpiTodayDiesel')) $('kpiTodayDiesel').textContent = kpi.todayDieselIssuedLiters || 0;
        if ($('kpiActiveFleet')) $('kpiActiveFleet').textContent = kpi.activeVehiclesGenerators || 0;
        if ($('kpiVariance')) $('kpiVariance').textContent = kpi.fuelVarianceAlerts || 0;
    } catch (e) { console.warn(e); }
}

async function renderFuel() {
    try {
        const payload = await apiCall(BASE + '/fuel-issues', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('flFuelTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.slipNumber}</td><td>${r.assetCode}</td><td>${r.litersIssued}</td><td>${r.distanceOrHoursCovered}</td><td>${r.actualEfficiency}</td><td>${r.varianceAlert ? 'ALERT' : ''}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderAssets() {
    try {
        const payload = await apiCall(BASE + '/assets', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('flAssetTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(a => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${a.assetCode}</td><td>${a.assetName}</td><td>${a.category}</td><td>${a.currentOdometerOrHours}</td><td>${a.expectedEfficiency}</td><td>${a.status}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderTrips() {
    try {
        const payload = await apiCall(BASE + '/trip-logs', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('flTripTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(t => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${t.tripId}</td><td>${t.assetCode}</td><td>${t.driverName}</td><td>${t.purpose}</td><td>${t.status}</td><td>
                ${t.status !== 'Completed_Gate_In' ? `<button onclick="fleetCtl.completeTrip('${t.tripId}')">Complete</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderAudit() {
    try {
        const payload = await apiCall(BASE + '/fuel-issues', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('flAuditTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.slipNumber}</td><td>${r.assetCode}</td><td>${r.litersIssued}</td><td>${r.actualEfficiency}</td><td>${r.varianceAlert ? 'ALERT' : ''}</td><td>${r.date}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function issueFuel(e) {
    e.preventDefault();
    const payload = {
        assetCode: $('flAssetCode').value.trim(),
        litersIssued: Number($('flLiters').value),
        previousReading: Number($('flPrev').value),
        currentReading: Number($('flCurr').value),
        driverSignatureName: $('flDriverSig').value.trim()
    };
    try {
        await apiCall(BASE + '/fuel-issues', 'POST', payload);
        await renderFuel();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function createTrip(e) {
    e.preventDefault();
    const payload = {
        assetCode: $('flTripAsset').value.trim(),
        driverName: $('flTripDriver').value.trim(),
        purpose: $('flTripPurpose').value,
        linkedDispatchChallan: $('flTripDC').value.trim(),
        routeFromTo: $('flTripRoute').value.trim(),
        startReading: Number($('flTripStart').value) || 0
    };
    try {
        await apiCall(BASE + '/trip-logs', 'POST', payload);
        await renderTrips();
    } catch (err) { alert(err.message); }
}

export async function completeTrip(id) {
    try {
        await apiCall(BASE + '/trip-logs/' + encodeURIComponent(id) + '/complete', 'PUT', {});
        await renderTrips();
    } catch (err) { alert(err.message); }
}