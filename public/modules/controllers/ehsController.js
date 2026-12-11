import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/ehs';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['etp','equipment','permits','incidents']) {
        const el = document.getElementById('ePanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('eTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'etp') renderEtp();
    if (sub === 'equipment') renderEquipment();
    if (sub === 'permits') renderPermits();
    if (sub === 'incidents') renderIncidents();
    loadKPI();
}

export async function renderEHS() { switchTab('etp'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/ehs-summary', 'GET');
        if ($('kpiDaysLTI')) $('kpiDaysLTI').textContent = kpi.daysWithoutLostTimeInjury || 0;
        if ($('kpiEtpStatus')) $('kpiEtpStatus').textContent = kpi.todayEtpComplianceStatus || 'N/A';
        if ($('kpiExpiring')) $('kpiExpiring').textContent = kpi.expiringFireExtinguishers || 0;
        if ($('kpiPermits')) $('kpiPermits').textContent = kpi.activeWorkPermits || 0;
    } catch (e) { console.warn(e); }
}

async function renderEtp() {
    try {
        const payload = await apiCall(BASE + '/etp-logs', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('eEtpTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.logId}</td><td>${r.date}</td><td>${r.outletWaterPH}</td><td>${r.codMgPerL}</td><td>${r.bodMgPerL}</td><td>${r.complianceStatus}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderEquipment() {
    try {
        const payload = await apiCall(BASE + '/safety-equipment', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('eEquipTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.equipCode}</td><td>${r.equipmentType}</td><td>${r.locationZone}</td><td>${r.status}</td><td>${r.expiryOrRefillDate}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderPermits() {
    try {
        const payload = await apiCall(BASE + '/work-permits', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('ePermitTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(p => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${p.permitNumber}</td><td>${p.permitType}</td><td>${p.locationZone}</td><td>${p.status}</td><td>
                ${p.status === 'Pending_EHS_Head' ? `<button onclick="ehsCtl.approvePermit('${p.permitNumber}')">Approve</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderIncidents() {
    try {
        const payload = await apiCall(BASE + '/incidents', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('eIncidentTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(i => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${i.incidentId}</td><td>${i.locationZone}</td><td>${i.severity}</td><td>${i.status}</td><td>
                ${i.status === 'Open_Investigation' ? `<button onclick="ehsCtl.closeIncident('${i.incidentId}')">Close</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function logEtp(e) {
    e.preventDefault();
    const payload = {
        outletWaterPH: Number($('ePh').value),
        codMgPerL: Number($('eCod').value),
        bodMgPerL: Number($('eBod').value),
        tssMgPerL: Number($('eTss').value) || 0,
        flowRateM3Hr: Number($('eFlow').value) || 0
    };
    try {
        await apiCall(BASE + '/etp-logs', 'POST', payload);
        await renderEtp();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function createPermit(e) {
    e.preventDefault();
    const payload = {
        permitType: $('ePermitType').value,
        locationZone: $('ePermitLoc').value.trim(),
        contractorOrTechName: $('ePermitName').value.trim(),
        validFrom: $('ePermitFrom').value,
        validUntil: $('ePermitUntil').value,
        safetyChecklistVerified: $('ePermitChecklist').checked
    };
    try {
        await apiCall(BASE + '/work-permits', 'POST', payload);
        await renderPermits();
    } catch (err) { alert(err.message); }
}

export async function approvePermit(id) {
    try {
        await apiCall(BASE + '/work-permits/' + encodeURIComponent(id) + '/approve', 'PUT', {});
        await renderPermits();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function reportIncident(e) {
    e.preventDefault();
    const payload = {
        locationZone: $('eIncLoc').value.trim(),
        severity: $('eIncSev').value,
        description: $('eIncDesc').value.trim()
    };
    try {
        await apiCall(BASE + '/incidents', 'POST', payload);
        await renderIncidents();
    } catch (err) { alert(err.message); }
}

export async function closeIncident(id) {
    try {
        await apiCall(BASE + '/incidents/' + encodeURIComponent(id) + '/close', 'PUT', { rootCause: 'Closed via UI', preventiveAction: 'N/A' });
        await renderIncidents();
    } catch (err) { alert(err.message); }
}