/* R&D & Customer CAPA controller (R&D Patch 1). */
import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import { requireRight, getCurrentUser } from '../auth.js';

export async function renderRnd() { await renderRndTab(); }
export async function renderRndTab() { await Promise.all([renderSummary(), renderTrials(), renderDispatch(), renderCapa()]); }

export async function renderSummary() {
    try {
        const s = await apiCall(API_ENDPOINTS.rndSummary, 'GET');
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('kpiRndActive', s.activeTrials || 0);
        set('kpiRndCommercial', s.commercialReady || 0);
        set('kpiCapaOpen', s.openCapa || 0);
        set('kpiSamplesAwaiting', s.samplesAwaitingFeedback || 0);
        set('kpiRndSubmitted', s.submitted || 0);
    } catch (e) { console.warn(e); }
}

export async function renderTrials() {
    const tbody = document.getElementById('rndTrialsBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const rights = (user && user.rights) || [];
    const canApprove = user && (user.role === 'SUPERADMIN' || rights.includes('rnd_head') || rights.includes('formula_approve'));
    try {
        const res = await apiCall(API_ENDPOINTS.rndTrials, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="10" style="text-align:center;color:#94a3b8;padding:14px;">No trials.</td></tr>';
        rows.forEach(t => {
            const tr = document.createElement('tr');
            let actions = '';
            if (t.status !== 'Commercial_Ready' && canApprove) actions += '<button class="badge-tag badge-green" style="cursor:pointer;border:none;margin:1px;" onclick="rndApproveFormula(\'' + t.trialCode + '\')">Approve Commercial Formula</button>';
            tr.innerHTML = '<td>' + (t.trialCode || '') + '</td><td>' + (t.targetClientName || '') + '</td><td>' + (t.industrySegment || '') + '</td><td>' + (t.productBase || '') + '</td><td>' + (t.recipeComposition || '') + '</td><td>' + (t.targetViscosityBU || 0) + '</td><td>' + (t.actualViscosityBU || 0) + '</td><td>' + (t.moisturePercent || 0) + '</td><td>' + (t.status || '') + '</td><td style="text-align:center;">' + actions + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function renderDispatch() {
    const tbody = document.getElementById('rndDispatchBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.rndTrials, 'GET');
        const rows = ((res && res.data) || []).filter(t => t.sampleDispatchedToClient);
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:14px;">No samples dispatched.</td></tr>';
        rows.forEach(t => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (t.trialCode || '') + '</td><td>' + (t.targetClientName || '') + '</td><td>' + (t.productBase || '') + '</td><td>' + (t.courierTrackingNo || '—') + '</td><td>' + (t.clientFeedback || '') + '</td><td>' + (t.status || '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function renderCapa() {
    const tbody = document.getElementById('rndCapaBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.rndCapa, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No CAPA tickets.</td></tr>';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (c.capaId || '') + '</td><td>' + (c.customerName || '') + '</td><td>' + (c.complaintCategory || '') + '</td><td>' + (c.severity || '') + '</td><td>' + (c.linkedBatchNumber || '—') + '</td><td>' + (c.assignedDepartment || '') + '</td><td>' + (c.status || '') + '</td><td>' + (c.correctiveAction || '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function rndCreateTrial(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!requireRight('rnd', 'Creating trial', 'R&D rights required.') && !requireRight('trial_create', 'Creating trial', 'trial_create rights required.')) return;
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = {
        targetClientName: val('tClient'), industrySegment: document.getElementById('tSegment')?.value || 'Biscuit & Confectionery', productBase: document.getElementById('tBase')?.value || 'Modified Corn Starch',
        recipeComposition: val('tRecipe'), targetViscosityBU: Number(val('tTargetVisc')) || 0, actualViscosityBU: Number(val('tActualVisc')) || 0, moisturePercent: Number(val('tMoisture')) || 0
    };
    if (!payload.targetClientName) { alert('Target client name is required.'); return; }
    try { await apiCall(API_ENDPOINTS.rndTrials, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderRndTab(); }
    catch (err) { notifyApiFailure('Creating trial', err); }
}

export async function rndApproveFormula(trialCode) {
    try { await apiCall(API_ENDPOINTS.rndTrials + '/' + encodeURIComponent(trialCode) + '/approve', 'PUT', {}); await renderRndTab(); }
    catch (err) { notifyApiFailure('Approving commercial formula', err); }
}

export function switchRndTab(n) {
    for (const k of [1, 2, 3]) { const p = document.getElementById('rndPanel' + k); if (p) p.style.display = (n === k) ? '' : 'none'; }
    if (n === 1) renderRndTab();
    if (n === 2) renderDispatch();
    if (n === 3) renderCapaFull();
}

window.rndCreateTrial = rndCreateTrial;
window.rndApproveFormula = rndApproveFormula;
// ===== Patch 2: Customer Complaint CAPA =====
export async function renderCapaFull() {
    const tbody = document.getElementById('rndCapaFullBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const rights = (user && user.rights) || [];
    const canClose = user && (user.role === 'SUPERADMIN' || rights.includes('capa_close'));
    const canRecord = user && (user.role === 'SUPERADMIN' || rights.includes('rnd') || rights.includes('capa_log') || rights.includes('capa_close'));
    try {
        const res = await apiCall(API_ENDPOINTS.rndCapa, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="12" style="text-align:center;color:#94a3b8;padding:14px;">No CAPA tickets.</td></tr>';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            let actions = '';
            if (canRecord && c.status === 'Open_Investigation') actions += '<button class="badge-tag badge-blue" style="cursor:pointer;border:none;margin:1px;" onclick="rndMarkAction(\'' + c.capaId + '\')">Action Implemented</button>';
            if (canClose && c.status !== 'Verified_Closed') actions += '<button class="badge-tag badge-green" style="cursor:pointer;border:none;margin:1px;" onclick="rndCloseCapa(\'' + c.capaId + '\')">Verify &amp; Close CAPA</button>';
            tr.innerHTML = '<td>' + (c.capaId || '') + '</td><td>' + (c.customerName || '') + '</td><td>' + (c.complaintCategory || '') + '</td><td>' + (c.severity || '') + '</td><td>' + (c.linkedOrderOrExportRef || '—') + '</td><td>' + (c.linkedBatchNumber || '—') + '</td><td>' + (c.assignedDepartment || '') + '</td><td>' + (c.status || '') + '</td><td>' + (c.rootCauseAnalysis || '') + '</td><td>' + (c.correctiveAction || '') + '</td><td>' + (c.preventiveAction || '') + '</td><td style="text-align:center;">' + actions + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function rndCreateCapa(e) {
    if (e && e.preventDefault) e.preventDefault();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = {
        customerName: val('capaCustomer'), linkedOrderOrExportRef: val('capaOrder'), linkedBatchNumber: val('capaBatch'),
        complaintCategory: document.getElementById('capaCategory')?.value || 'High Moisture / Caking', severity: document.getElementById('capaSeverity')?.value || 'Minor',
        assignedDepartment: document.getElementById('capaDept')?.value || 'R&D', description: val('capaDesc')
    };
    if (!payload.customerName) { alert('Customer name is required.'); return; }
    try { await apiCall(API_ENDPOINTS.rndCapa, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderCapaFull(); renderSummary(); }
    catch (err) { notifyApiFailure('Logging CAPA', err); }
}

export async function rndMarkAction(capaId) {
    try { await apiCall(API_ENDPOINTS.rndCapa + '/' + encodeURIComponent(capaId), 'PUT', { status: 'Action_Implemented' }); await renderCapaFull(); renderSummary(); }
    catch (err) { notifyApiFailure('Marking action implemented', err); }
}

export async function rndCloseCapa(capaId) {
    try { await apiCall(API_ENDPOINTS.rndCapa + '/' + encodeURIComponent(capaId) + '/close', 'PUT', {}); await renderCapaFull(); renderSummary(); }
    catch (err) { notifyApiFailure('Closing CAPA', err); }
}

window.rndCreateCapa = rndCreateCapa;
window.rndMarkAction = rndMarkAction;
window.rndCloseCapa = rndCloseCapa;
window.renderCapaFull = renderCapaFull;

window.switchRndTab = switchRndTab;
window.renderRndTab = renderRndTab;
