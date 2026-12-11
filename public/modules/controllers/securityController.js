/* Security & Gate Pass Management controller (Patch 1). */
import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import { requireRight, getCurrentUser } from '../auth.js';

function fmt(t) { try { return t ? new Date(t).toLocaleString() : '—'; } catch { return '—'; } }

// ===== Patch 3: Shift Patrol Logbook + CNIC Blacklist Management =====
export async function renderPatrols() {
    const tbody = document.getElementById('secPatrolBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.securityPatrols, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No patrol logs.</td></tr>';
        rows.forEach(p => {
            const tr = document.createElement('tr');
            const bad = p.status !== 'All_Clear_Secure';
            tr.innerHTML = '<td>' + (p.patrolId || '') + '</td><td>' + (p.datePKT || '') + '</td><td>' + (p.shift || '') + '</td><td>' + (p.checkpointZone || '') + '</td><td style="' + (bad ? 'color:#dc2626;font-weight:800;' : '') + '">' + (p.status || '') + '</td><td>' + (p.remarks || '') + '</td><td>' + (p.loggedBy || '') + '</td><td>' + fmt(p.timestampPKT) + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function secAddPatrol(e) {
    if (e && e.preventDefault) e.preventDefault();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = { shift: document.getElementById('pShift')?.value || 'Shift C: Night', checkpointZone: document.getElementById('pZone')?.value || 'Main Gate & Weighbridge', status: document.getElementById('pStatus')?.value || 'All_Clear_Secure', remarks: val('pRemarks') };
    try { await apiCall(API_ENDPOINTS.securityPatrols, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderPatrols(); }
    catch (err) { notifyApiFailure('Logging patrol', err); }
}

export async function renderBlacklist() {
    const tbody = document.getElementById('secBlacklistBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const canManage = user && (user.role === 'SUPERADMIN' || (user.rights || []).includes('blacklist_manage'));
    try {
        const res = await apiCall(API_ENDPOINTS.securityBlacklist, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:14px;">Blacklist empty.</td></tr>';
        rows.forEach(b => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (b.cnic || '') + '</td><td>' + (b.personName || '') + '</td><td>' + (b.reason || '') + '</td><td>' + (b.flaggedBy || '') + '</td><td>' + (b.dateAddedPKT || '') + '</td><td style="text-align:center;">' + (canManage ? '<button class="badge-tag badge-red" style="cursor:pointer;border:none;" onclick="secRemoveBlacklist(\'' + b.cnic + '\')">Remove</button>' : '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function secAddBlacklist(e) {
    if (e && e.preventDefault) e.preventDefault();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = { cnic: val('blCnic'), personName: val('blName'), reason: val('blReason') };
    try { await apiCall(API_ENDPOINTS.securityBlacklist, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderBlacklist(); }
    catch (err) { notifyApiFailure('Adding blacklist', err); }
}

export async function secRemoveBlacklist(cnic) {
    try { await apiCall(API_ENDPOINTS.securityBlacklist + '/' + encodeURIComponent(cnic), 'DELETE', {}); await renderBlacklist(); }
    catch (err) { notifyApiFailure('Removing blacklist', err); }
}


export async function renderSecurity() { await renderSecurityTab(); }

export async function renderSecurityTab() {
    await Promise.all([renderSummary(), renderInside(), renderContractors()]);
}

export async function renderSummary() {
    try {
        const s = await apiCall(API_ENDPOINTS.securitySummary, 'GET');
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('kpiVisitorsInside', s.visitorsInside || 0);
        set('kpiTodayCheckIns', s.todayCheckIns || 0);
        set('kpiActiveContractors', s.activeContractors || 0);
        set('kpiBlacklistBlocks', s.blacklistBlocks24h || 0);
    } catch (e) { console.warn(e); }
}

export async function renderInside() {
    const tbody = document.getElementById('secInsideBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.securityVisitorsInside, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No visitors currently inside.</td></tr>';
        rows.forEach(v => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (v.passNumber || '') + '</td><td>' + (v.badgeNumber || '') + '</td><td>' + (v.visitorName || '') + '</td><td>' + (v.companyOrOrganization || '—') + '</td><td>' + (v.hostDepartment || '') + ' ' + (v.hostPersonName || '') + '</td><td>' + fmt(v.checkInTimePKT) + '</td><td>' + (v.vehiclePlateNo || '—') + '</td><td style="text-align:center;"><button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="secCheckOut(\'' + (v.passNumber) + '\')">Check Out &amp; Return Badge</button></td>';
            tbody.appendChild(tr);
        });
    } catch (e) { notifyApiFailure('Loading live roster', e); }
}

export async function renderContractors() {
    const tbody = document.getElementById('secContractorsBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const rights = (user && user.rights) || [];
    const isAdmin = user && user.role === 'SUPERADMIN';
    // Patch 2 button-level RBAC: 'Approve Contractor Gate Pass' is hidden from
    // bilal.guard - only majid.sec (security_head / contractor_approve) & admin.
    const canApproveContractor = isAdmin || rights.includes('security_head') || rights.includes('contractor_approve');
    try {
        const res = await apiCall(API_ENDPOINTS.securityContractors, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No contractors.</td></tr>';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            let actions = '';
            if (c.status === 'Pending_EHS_And_Security' && canApproveContractor) {
                actions += '<button class="badge-tag badge-blue" style="cursor:pointer;border:none;margin:1px;" onclick="secApproveContractor(\'' + c.contractorPassId + '\')"' + (c.ehsInductionCompleted ? '' : ' disabled title="EHS induction required first"') + '>Approve Contractor Gate Pass</button>';
            }
            if (c.status === 'Active_Cleared') {
                actions += '<button class="badge-tag badge-green" style="cursor:pointer;border:none;margin:1px;" onclick="secContractorGateIn(\'' + c.contractorPassId + '\')">Gate In</button>';
                actions += '<button class="badge-tag badge-orange" style="cursor:pointer;border:none;margin:1px;" onclick="secContractorGateOut(\'' + c.contractorPassId + '\')">Gate Out</button>';
            }
            tr.innerHTML = '<td>' + (c.contractorPassId || '') + '</td><td>' + (c.companyName || '') + '</td><td>' + (c.workerName || '') + '</td><td>' + (c.workZone || '') + '</td><td>' + (c.validFrom || '') + ' to ' + (c.validUntil || '') + '</td><td>' + (c.ehsInductionCompleted ? 'Verified' : 'Pending') + '</td><td>' + (c.status || '') + '</td><td style="text-align:center;">' + actions + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
    renderInductions();
    renderContractorAttendance();
}

export async function renderInductions() {
    const tbody = document.getElementById('secInductionBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const rights = (user && user.rights) || [];
    const canEhs = user && (user.role === 'SUPERADMIN' || rights.includes('ehs') || rights.includes('ehs_head'));
    try {
        const res = await apiCall(API_ENDPOINTS.securityPendingInductions, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:14px;">No pending contractor safety inductions.</td></tr>';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (c.contractorPassId || '') + '</td><td>' + (c.workerName || '') + '</td><td>' + (c.companyName || '') + '</td><td>' + (c.workZone || '') + '</td><td>' + (c.linkedWorkPermitNo || '-') + '</td><td style="text-align:center;">' + (canEhs ? '<button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="secEhsInduction(\'' + c.contractorPassId + '\')">Confirm Safety Induction &amp; PPE Verified</button>' : '<span style="color:#94a3b8;">Awaiting EHS</span>') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function renderContractorAttendance() {
    const tbody = document.getElementById('secContractorAttBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.securityContractorAttendance, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="7" style="text-align:center;color:#94a3b8;padding:14px;">No contractor attendance.</td></tr>';
        rows.forEach(a => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (a.datePKT || '') + '</td><td>' + (a.contractorPassId || '') + '</td><td>' + (a.workerName || '') + '</td><td>' + (a.workZone || '') + '</td><td>' + fmt(a.checkInTimePKT) + '</td><td>' + fmt(a.checkOutTimePKT) + '</td><td>' + (a.checkedInBy || '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function secRegisterContractor(e) {
    if (e && e.preventDefault) e.preventDefault();
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = {
        companyName: val('cCompany'), workerName: val('cWorker'), cnic: val('cCnic'), phone: val('cPhone'),
        workZone: document.getElementById('cZone')?.value || 'Warehouse', validFrom: val('cValidFrom'), validUntil: val('cValidUntil'), linkedWorkPermitNo: val('cPermit')
    };
    if (!payload.workZone) { alert('Work zone is required.'); return; }
    if (!payload.validFrom || !payload.validUntil) { alert('Valid From and Valid Until are required.'); return; }
    try { await apiCall(API_ENDPOINTS.securityContractors, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderSecurityTab(); }
    catch (err) { notifyApiFailure('Registering contractor', err); }
}

export async function secEhsInduction(id) {
    try { await apiCall(API_ENDPOINTS.securityContractors + '/' + encodeURIComponent(id) + '/ehs-induction', 'PUT', {}); await renderSecurityTab(); }
    catch (err) { notifyApiFailure('Confirming safety induction', err); }
}

export async function secContractorGateIn(id) {
    try { await apiCall(API_ENDPOINTS.securityContractors + '/' + encodeURIComponent(id) + '/gate-in', 'POST', {}); await renderSecurityTab(); }
    catch (err) { notifyApiFailure('Contractor gate-in', err); }
}

export async function secContractorGateOut(id) {
    try { await apiCall(API_ENDPOINTS.securityContractors + '/' + encodeURIComponent(id) + '/gate-out', 'PUT', {}); await renderSecurityTab(); }
    catch (err) { notifyApiFailure('Contractor gate-out', err); }
}

export function switchSecurityTab(n) {
    for (const k of [1, 2, 3, 4]) {
        const p = document.getElementById('secPanel' + k);
        if (p) p.style.display = (n === k) ? '' : 'none';
    }
    if (n === 2) renderSecurityTab();
    if (n === 3) renderPatrols();
    if (n === 4) renderBlacklist();
}

export async function secCheckIn(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!requireRight('security', 'Checking in visitor', 'Security rights required.') && !requireRight('visitor_checkin', 'Checking in visitor', 'Visitor-checkin rights required.')) return;
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const payload = {
        visitorName: val('vName'), cnic: val('vCnic'), phone: val('vPhone'),
        companyOrOrganization: val('vCompany'), purposeOfVisit: document.getElementById('vPurpose')?.value || 'Vendor / Mandi Meeting',
        hostDepartment: document.getElementById('vHostDept')?.value || 'Procurement', hostPersonName: val('vHost'),
        vehiclePlateNo: val('vVehicle'), badgeNumber: val('vBadge'), itemsCarriedIn: val('vItems')
    };
    if (!payload.visitorName || !payload.cnic) { alert('Visitor name and CNIC are required.'); return; }
    try {
        const created = await apiCall(API_ENDPOINTS.securityVisitors + '/check-in', 'POST', payload);
        alert('Visitor checked in - Pass ' + created.passNumber + ' / Badge ' + created.badgeNumber);
        if (e && e.target && e.target.reset) e.target.reset();
        await renderSecurityTab();
    } catch (err) { notifyApiFailure('Visitor check-in', err); }
}

export async function secCheckOut(passNumber) {
    try {
        await apiCall(API_ENDPOINTS.securityVisitors + '/' + encodeURIComponent(passNumber) + '/check-out', 'PUT', {});
        await renderSecurityTab();
    } catch (err) { notifyApiFailure('Visitor check-out', err); }
}

export async function secApproveContractor(id) {
    try { await apiCall(API_ENDPOINTS.securityContractors + '/' + encodeURIComponent(id) + '/approve', 'PUT', {}); await renderSecurityTab(); }
    catch (err) { notifyApiFailure('Approving contractor', err); }
}

// global handlers for inline onclick/onsubmit
window.secCheckIn = secCheckIn;
window.secCheckOut = secCheckOut;
window.secApproveContractor = secApproveContractor;
window.secRegisterContractor = secRegisterContractor;
window.secEhsInduction = secEhsInduction;
window.secContractorGateIn = secContractorGateIn;
window.secContractorGateOut = secContractorGateOut;
window.switchSecurityTab = switchSecurityTab;
window.secAddPatrol = secAddPatrol;
window.secAddBlacklist = secAddBlacklist;
window.secRemoveBlacklist = secRemoveBlacklist;
window.renderPatrols = renderPatrols;
window.renderBlacklist = renderBlacklist;
window.renderSecurityTab = renderSecurityTab;
