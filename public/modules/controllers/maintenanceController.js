import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/maintenance';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['tickets','assets','pm','spares']) {
        const el = document.getElementById('mPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('mTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'tickets') renderTickets();
    if (sub === 'assets') renderAssets();
    if (sub === 'pm') renderPM();
    if (sub === 'spares') renderSpares();
    loadKPI();
}

export async function renderMaintenance() { switchTab('tickets'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/maintenance-summary', 'GET');
        if ($('kpiOpMachines')) $('kpiOpMachines').textContent = kpi.operationalMachines || 0;
        if ($('kpiBreakdowns')) $('kpiBreakdowns').textContent = kpi.activeBreakdowns || 0;
        if ($('kpiOverduePM')) $('kpiOverduePM').textContent = kpi.overduePreventiveTasks || 0;
        if ($('kpiDowntime')) $('kpiDowntime').textContent = kpi.monthlyDowntimeHours || 0;
    } catch (e) { console.warn(e); }
}

async function renderTickets() {
    try {
        const payload = await apiCall(BASE + '/tickets', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('mTicketTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(t => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${t.ticketNumber}</td><td>${t.assetCode}</td><td>${t.faultType}</td><td>${t.priority}</td><td>${t.status}</td><td>
                ${t.status !== 'Closed_Operational' ? `<button onclick="maintCtl.closeTicket('${t.ticketNumber}')">Close</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderAssets() {
    try {
        const payload = await apiCall(BASE + '/assets', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('mAssetTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(a => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${a.assetCode}</td><td>${a.machineName}</td><td>${a.section}</td><td>${a.criticality}</td><td>${a.status}</td><td>${a.totalDowntimeHours}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderPM() {
    try {
        const payload = await apiCall(BASE + '/pm-schedules', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('mPmTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(p => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${p.pmId}</td><td>${p.assetCode}</td><td>${p.taskTitle}</td><td>${p.dueDate}</td><td>${p.status}</td><td>
                ${p.status !== 'Completed' ? `<button onclick="maintCtl.completePM('${p.pmId}')">Complete</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderSpares() {
    try {
        const payload = await apiCall(BASE + '/spare-requisitions', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('mSpareTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const items = (r.items || []).map(i => `${i.itemId} x${i.qty}`).join(', ');
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.id}</td><td>${r.sourceTicketNumber || ''}</td><td>${items}</td><td>${r.status}</td><td>
                ${r.status === 'Pending_Head_Approval' ? `<button onclick="maintCtl.approveSpare('${r.id}')">Approve</button>` : ''}
                ${r.status === 'Approved_By_Head' ? `<button onclick="maintCtl.issueSpare('${r.id}')">Issue (Store)</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function createTicket(e) {
    e.preventDefault();
    const payload = {
        assetCode: $('mAssetCode').value.trim(),
        faultType: $('mFaultType').value,
        priority: $('mPriority').value,
        description: $('mDesc').value.trim()
    };
    try {
        await apiCall(BASE + '/tickets', 'POST', payload);
        await renderTickets();
        await renderAssets();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function closeTicket(id) {
    try {
        await apiCall(BASE + '/tickets/' + encodeURIComponent(id) + '/close', 'PUT', { rootCauseAndFix: 'Closed via UI' });
        await renderTickets();
        await renderAssets();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function createPM(e) {
    e.preventDefault();
    const payload = {
        assetCode: $('mPmAsset').value.trim(),
        taskTitle: $('mPmTask').value.trim(),
        frequency: $('mPmFreq').value,
        dueDate: $('mPmDue').value,
        assignedTech: $('mPmTech').value.trim()
    };
    try {
        await apiCall(BASE + '/pm-schedules', 'POST', payload);
        await renderPM();
    } catch (err) { alert(err.message); }
}

export async function completePM(id) {
    try {
        await apiCall(BASE + '/pm-schedules/' + encodeURIComponent(id) + '/complete', 'PUT', {});
        await renderPM();
        await renderAssets();
    } catch (err) { alert(err.message); }
}

export async function createSpareReq(e) {
    e.preventDefault();
    const payload = {
        ticketNumber: $('mSrTicket').value.trim(),
        items: [{ itemCode: $('mSrItemCode').value.trim(), itemName: $('mSrItemName').value.trim(), qty: Number($('mSrQty').value) || 1 }]
    };
    try {
        await apiCall(BASE + '/spare-requisitions', 'POST', payload);
        await renderSpares();
    } catch (err) { alert(err.message); }
}

export async function approveSpare(id) {
    try {
        await apiCall(BASE + '/spare-requisitions/' + encodeURIComponent(id) + '/approve', 'PUT', {});
        await renderSpares();
    } catch (err) { alert(err.message); }
}

export async function issueSpare(id) {
    try {
        await apiCall(BASE + '/spare-requisitions/' + encodeURIComponent(id) + '/issue', 'PUT', {});
        await renderSpares();
    } catch (err) { alert(err.message); }
}