import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/comm';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['notices','handovers','sops']) {
        const el = document.getElementById('cPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('cTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'notices') renderNotices();
    if (sub === 'handovers') renderHandovers();
    if (sub === 'sops') renderSops();
    loadKPI();
}

export async function renderComm() { switchTab('notices'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/comm-summary', 'GET');
        if ($('kpiPinned')) $('kpiPinned').textContent = kpi.activePinnedCirculars || 0;
        if ($('kpiUnread')) $('kpiUnread').textContent = kpi.unreadNoticesForMe || 0;
        if ($('kpiSops')) $('kpiSops').textContent = kpi.departmentSopsCount || 0;
        if ($('kpiPendingHo')) $('kpiPendingHo').textContent = kpi.pendingShiftHandovers || 0;
    } catch (e) { console.warn(e); }
}

async function renderNotices() {
    try {
        const payload = await apiCall(BASE + '/notices', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('cNoticeTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(n => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${n.noticeId}</td><td>${n.title}</td><td>${n.category}</td><td>${n.targetAudience}</td><td>${n.isPinned}</td><td>${(n.acknowledgedBy||[]).length}</td><td>
                <button onclick="commCtl.acknowledge('${n.noticeId}')">Acknowledge</button>
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderHandovers() {
    try {
        const payload = await apiCall(BASE + '/handovers', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('cHandoverTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(h => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${h.handoverId}</td><td>${h.department}</td><td>${h.fromShift}</td><td>${h.toShift}</td><td>${h.handedOverBy}</td><td>${h.acceptedByNextShift || ''}</td><td>
                ${!h.acceptedByNextShift ? `<button onclick="commCtl.acceptHandover('${h.handoverId}')">Accept</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderSops() {
    try {
        const payload = await apiCall(BASE + '/sops', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('cSopTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(s => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${s.sopCode}</td><td>${s.department}</td><td>${s.title}</td><td>${s.version}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function publishNotice(e) {
    e.preventDefault();
    const payload = {
        title: $('cNoticeTitle').value.trim(),
        category: $('cNoticeCat').value,
        targetAudience: $('cNoticeTarget').value.trim(),
        content: $('cNoticeContent').value.trim(),
        isPinned: $('cNoticePinned').checked
    };
    try {
        await apiCall(BASE + '/notices', 'POST', payload);
        await renderNotices();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function acknowledge(id) {
    try {
        await apiCall(BASE + '/notices/' + encodeURIComponent(id) + '/acknowledge', 'PUT', {});
        await renderNotices();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function submitHandover(e) {
    e.preventDefault();
    const payload = {
        department: $('cHoDept').value.trim(),
        fromShift: $('cHoFrom').value,
        toShift: $('cHoTo').value,
        runningStatusSummary: $('cHoStatus').value.trim(),
        pendingTasksForNextShift: $('cHoTasks').value.trim()
    };
    try {
        await apiCall(BASE + '/handovers', 'POST', payload);
        await renderHandovers();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function acceptHandover(id) {
    try {
        await apiCall(BASE + '/handovers/' + encodeURIComponent(id) + '/accept', 'PUT', {});
        await renderHandovers();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function addSop(e) {
    e.preventDefault();
    const payload = {
        department: $('cSopDept').value.trim(),
        title: $('cSopTitle').value.trim(),
        version: $('cSopVersion').value.trim(),
        procedureSteps: $('cSopSteps').value.trim(),
        safetyPrecautions: $('cSopSafety').value.trim()
    };
    try {
        await apiCall(BASE + '/sops', 'POST', payload);
        await renderSops();
        await loadKPI();
    } catch (err) { alert(err.message); }
}