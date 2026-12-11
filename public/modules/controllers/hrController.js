/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/hrController.js
 * Reconstructed HR & Payroll controller (Employee Master + Directory + Payroll).
 * ========================================================================== */
import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireRight, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';
import { generatePayslipPDF } from '../../js/utils/reportGenerator.js';
import { renderPlantAttendance, renderUserLeaveQueue, renderLeavesLedger } from './attendanceController.js';

const TAX_RATE = 0.10;

function fmtPKR(n) { return (Number(n) || 0).toLocaleString(); }

export function renderHR() {
    const tbody = document.getElementById('hrTableBody');
    if (!tbody) return;
    const emps = (store.get('hr') || []).filter(Boolean);
    tbody.innerHTML = '';
    emps.forEach(e => {
        const base = Number(e.base) || 0;
        const tax = Number(e.tax) || Math.round(base * TAX_RATE);
        const net = Number(e.net) || (base - tax);
        const lb = e.leaveBalances || { annual: 0, sick: 0, casual: 0 };
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><strong>${e.name || e.username || ''}</strong></td>
            <td>${e.role || ''}</td>
            <td>${e.username ? `<i class="fa-solid fa-at"></i> ${e.username}` : '<span style="color:#94a3b8;">not linked</span>'}</td>
            <td>${e.shift || 'General'}</td>
            <td>${fmtPKR(base)}</td>
            <td>${fmtPKR(tax)}</td>
            <td>${fmtPKR(net)}</td>
            <td style="font-size:11px;">A:${lb.annual || 0} S:${lb.sick || 0} C:${lb.casual || 0}</td>
            <td style="text-align:center;">
                <button class="badge-tag badge-blue" style="cursor:pointer;border:none;" onclick="openEditEmployeeModal('${e._id || e.id}')"><i class="fa-solid fa-pen"></i> Edit</button>
            </td>`;
        tbody.appendChild(tr);
    });
}

export async function addEmployee(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Adding employees', 'Only HR staff can add employees.')) return;
    const name = (document.getElementById('empName').value || '').trim();
    const role = (document.getElementById('empRole').value || '').trim();
    const username = (document.getElementById('empUsername').value || '').trim().toLowerCase();
    const base = Number(document.getElementById('empSalary').value) || 0;
    const shift = document.getElementById('empShift').value;
    const tax = Math.round(base * TAX_RATE);
    const net = base - tax;
    const payload = { name, role, username, base, tax, net, shift, leaveBalances: { annual: 14, sick: 10, casual: 6 } };
    try {
        const created = await apiCall(API_ENDPOINTS.hr, 'POST', payload);
        store.push('hr', created && typeof created === 'object' ? created : payload);
        renderHR();
        emit(EVENTS.HR_CHANGED, { name });
        e.target.reset();
    } catch (err) { notifyApiFailure('Adding employee', err); }
}

export async function assignShift(employeeId, newShift) {
    if (!requireRight('hr', 'Assigning shifts', 'Only HR staff can assign shifts.')) return;
    const emp = store.findWhere('hr', x => String(x._id || x.id) === String(employeeId));
    if (!emp) return;
    try {
        const updated = await apiCall(API_ENDPOINTS.hr + '/' + encodeURIComponent(employeeId), 'PUT', { shift: newShift });
        store.replaceWhere('hr', x => String(x._id || x.id) === String(employeeId), updated || { ...emp, shift: newShift });
        renderHR();
        emit(EVENTS.HR_CHANGED, { name: emp.name, shift: newShift });
    } catch (err) { notifyApiFailure('Assigning shift', err); }
}

export async function adjustLeaveBalance(employeeId, leaveType, delta) {
    if (!requireRight('hr', 'Adjusting leave balances', 'Only HR staff can change leave balances.')) return;
    const emp = store.findWhere('hr', x => String(x._id || x.id) === String(employeeId));
    if (!emp) return;
    const lb = emp.leaveBalances || { annual: 0, sick: 0, casual: 0 };
    const newVal = Math.max(0, (Number(lb[leaveType]) || 0) + delta);
    const newBalances = { ...lb, [leaveType]: newVal };
    try {
        const updated = await apiCall(API_ENDPOINTS.hr + '/' + encodeURIComponent(employeeId), 'PUT', { leaveBalances: newBalances });
        store.replaceWhere('hr', x => String(x._id || x.id) === String(employeeId), updated || { ...emp, leaveBalances: newBalances });
        renderHR();
        emit(EVENTS.HR_CHANGED, { name: emp.name });
    } catch (err) { notifyApiFailure('Adjusting leave balance', err); }
}

export function openEditEmployeeModal(employeeId) {
    if (!requireRight('hr', 'Editing employees', 'Only HR staff can edit employees.')) return;
    const emp = store.findWhere('hr', x => String(x._id || x.id) === String(employeeId));
    if (!emp) return;
    const content = document.getElementById('hrEditModalContent');
    if (!content) return;
    content.innerHTML = `
        <h3 style="margin:0 0 12px 0;"><i class="fa-solid fa-user-pen"></i> Edit Employee</h3>
        <div style="display:grid; gap:8px;">
            <label>Name</label><input type="text" id="editEmpName" value="${emp.name || ''}">
            <label>Designation</label><input type="text" id="editEmpRole" value="${emp.role || ''}">
            <label>Portal account</label><input type="text" id="editEmpUsername" value="${emp.username || ''}">
            <label>Base Salary</label><input type="number" id="editEmpBase" value="${emp.base || 0}">
            <label>Shift</label>
            <select id="editEmpShift">
                <option value="General" ${emp.shift === 'General' ? 'selected' : ''}>General Shift</option>
                <option value="Morning" ${emp.shift === 'Morning' ? 'selected' : ''}>Morning Shift</option>
                <option value="Evening" ${emp.shift === 'Evening' ? 'selected' : ''}>Evening Shift</option>
                <option value="Night" ${emp.shift === 'Night' ? 'selected' : ''}>Night Shift</option>
            </select>
            <div style="display:flex; gap:8px; margin-top:8px;">
                <button class="btn-primary" onclick="saveEmployeeEdit('${emp._id || emp.id}')">Save</button>
                <button class="btn-secondary" onclick="closeHrModal()">Cancel</button>
            </div>
        </div>`;
    document.getElementById('hrEditModal').style.display = 'flex';
}

export function closeHrModal() {
    const m = document.getElementById('hrEditModal');
    if (m) m.style.display = 'none';
}

export async function saveEmployeeEdit(employeeId) {
    if (!requireRight('hr', 'Saving employee edits', 'Only HR staff can edit employees.')) return;
    const name = (document.getElementById('editEmpName').value || '').trim();
    const role = (document.getElementById('editEmpRole').value || '').trim();
    const username = (document.getElementById('editEmpUsername').value || '').trim().toLowerCase();
    const base = Number(document.getElementById('editEmpBase').value) || 0;
    const shift = document.getElementById('editEmpShift').value;
    const tax = Math.round(base * TAX_RATE);
    const net = base - tax;
    try {
        const updated = await apiCall(API_ENDPOINTS.hr + '/' + encodeURIComponent(employeeId), 'PUT', { name, role, username, base, tax, net, shift });
        const emp = store.findWhere('hr', x => String(x._id || x.id) === String(employeeId));
        store.replaceWhere('hr', x => String(x._id || x.id) === String(employeeId), updated || { ...emp, name, role, username, base, tax, net, shift });
        renderHR();
        closeHrModal();
        emit(EVENTS.HR_CHANGED, { name });
    } catch (err) { notifyApiFailure('Saving employee', err); }
}

export function renderLeaves() { renderLeavesLedger(); }

export async function renderPayroll() {
    const tbody = document.getElementById('hrPayrollBody') || document.getElementById('payrollBody');
    if (!tbody) return;
    const staff = (store.get('hr') || []).filter(Boolean);
    tbody.innerHTML = '';
    staff.forEach(e => {
        const base = Number(e.base) || 0;
        const tax = Number(e.tax) || Math.round(base * TAX_RATE);
        const net = Number(e.net) || (base - tax);
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${e.name}</td><td>${fmtPKR(base)}</td><td>${fmtPKR(tax)}</td><td>${fmtPKR(net)}</td>`;
        tbody.appendChild(tr);
    });
}

export async function runPayroll() {
    if (!requireRight('hr', 'Processing payroll', 'Only HR staff can process payroll.')) return;
    const staff = (store.get('hr') || []).filter(Boolean);
    if (!staff.length) { alert('No employees to process.'); return; }
    const period = new Date().toISOString().slice(0, 7);
    try {
        const payload = { period, employees: staff.map(e => ({ username: e.username, name: e.name, base: e.base, tax: e.tax, net: e.net })) };
        await apiCall(API_ENDPOINTS.payrollRun, 'POST', payload);
        alert(`Payroll processed for ${period}.`);
        emit(EVENTS.PAYROLL_CHANGED, { period });
    } catch (err) { notifyApiFailure('Processing payroll', err); }
}

export function printSalarySlip(employeeId) {
    const emp = store.findWhere('hr', x => String(x._id || x.id) === String(employeeId));
    if (!emp) return;
    try { generatePayslipPDF(emp); } catch (err) { notifyApiFailure('Printing payslip', err); }
}

export function downloadPayslipPDF(employeeId) { printSalarySlip(employeeId); }

export async function renderEmployeeMaster() {
    const user = getCurrentUser();
    const canSeeSalary = !!(user && (user.role === 'SUPERADMIN' || (user.rights || []).includes('hr_head') || (user.rights || []).includes('payroll_approve') || (user.rights || []).includes('finance')));
    const basicField = document.getElementById('emBasic');
    if (basicField && basicField.parentElement) basicField.parentElement.style.display = canSeeSalary ? '' : 'none';

    try {
        const res = await apiCall(API_ENDPOINTS.employeeProfiles, 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || [];
        const tbody = document.getElementById('emMasterTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(e => {
            const cnicExpiry = e.cnicExpiryDate ? new Date(e.cnicExpiryDate) : null;
            const days = cnicExpiry ? Math.ceil((cnicExpiry - new Date()) / (1000 * 60 * 60 * 24)) : null;
            let cnicStyle = '';
            if (days !== null) {
                if (days <= 0) cnicStyle = 'color:#dc2626;font-weight:800;';
                else if (days <= 30) cnicStyle = 'color:#d97706;font-weight:700;';
            }
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${e.empCode || ''}</td>
                <td><strong>${e.fullName || ''}</strong></td>
                <td>${e.department || ''}</td>
                <td>${e.designation || ''}</td>
                <td>${e.employmentType || ''}</td>
                <td>${e.assignedShift || ''}</td>
                <td style="${cnicStyle}">${cnicExpiry ? cnicExpiry.toISOString().slice(0, 10) : '-'}</td>
                <td>${e.status || ''}</td>`;
            tbody.appendChild(tr);
        });
    } catch (err) { console.warn(err); }
}

export async function addEmployeeMaster(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Adding employee master', 'Only HR staff can add employees.')) return;
    const user = getCurrentUser();
    const canSeeSalary = !!(user && (user.role === 'SUPERADMIN' || (user.rights || []).includes('hr_head') || (user.rights || []).includes('payroll_approve')));
    const payload = {
        fullName: (document.getElementById('emFullName').value || '').trim(),
        fatherName: (document.getElementById('emFatherName').value || '').trim(),
        cnic: (document.getElementById('emCnic').value || '').trim(),
        cnicExpiryDate: document.getElementById('emCnicExpiry').value || null,
        phone: (document.getElementById('emPhone').value || '').trim(),
        department: (document.getElementById('emDept').value || '').trim(),
        designation: (document.getElementById('emDesignation').value || '').trim(),
        employmentType: document.getElementById('emType').value,
        assignedShift: document.getElementById('emShift').value,
        status: document.getElementById('emStatus').value
    };
    if (canSeeSalary) payload.basicSalary = Number(document.getElementById('emBasic').value) || 0;
    try {
        await apiCall(API_ENDPOINTS.employeeProfiles, 'POST', payload);
        await renderEmployeeMaster();
        e.target.reset();
    } catch (err) { notifyApiFailure('Adding employee', err); }
}

export function switchHRTab(sub) {
    const panels = ['hrPanel_master', 'hrPanel_employees', 'hrPanel_sheet', 'hrPanel_leaves', 'hrPanel_payroll', 'hrPanel_roster', 'hrPanel_leavesQuota', 'hrPanel_loans', 'hrPanel_payroll2', 'hrPanel_warnings'];
    for (const id of panels) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    for (const id of ['hrTab_master', 'hrTab_employees', 'hrTab_sheet', 'hrTab_leaves', 'hrTab_payroll', 'hrTab_roster', 'hrTab_leavesQuota', 'hrTab_loans', 'hrTab_payroll2', 'hrTab_warnings']) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('active', id === `hrTab_${sub}`);
    }
    const target = document.getElementById(`hrPanel_${sub}`);
    if (target) target.style.display = 'block';

    if (sub === 'master') renderEmployeeMaster();
    else if (sub === 'employees') renderHR();
    else if (sub === 'sheet') {
        renderPlantAttendance('hrSheet');
        renderUserLeaveQueue('hrSheet');
    }
    else if (sub === 'leaves') renderLeaves();
    else if (sub === 'payroll') renderPayroll();
    else if (sub === 'roster') { loadBulkFloor(); }
    else if (sub === 'leavesQuota') { renderLeaveQuotaQueue(); }
    else if (sub === 'loans') { renderLoans(); }
    else if (sub === 'payroll2') { renderPayrollRuns(); }
    else if (sub === 'warnings') { renderWarnings(); }
}
// ===== Part 2: Roster rotation, bulk floor attendance, leave quota queue =====
let bulkFloorEntries = [];

export async function rotateShift(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Rotating shifts', 'Only HR staff can rotate shifts.')) return;
    const dept = (document.getElementById('rsDept').value || '').trim();
    const usersRaw = (document.getElementById('rsUsers').value || '').trim();
    const usernames = usersRaw ? usersRaw.split(',').map(s => s.trim()).filter(Boolean) : [];
    const newShift = document.getElementById('rsShift').value;
    const body = { newShift };
    if (usernames.length) body.usernames = usernames;
    if (dept) body.department = dept;
    try {
        const res = await apiCall(API_ENDPOINTS.employeeProfiles + '/shift-rotate', 'PUT', body);
        alert('Rotated ' + res.rotated + ' employee(s) to ' + newShift + '.');
    } catch (err) { notifyApiFailure('Rotating shift', err); }
}

export async function loadBulkFloor() {
    const dateInput = document.getElementById('bfDate');
    if (!dateInput) return;
    if (!dateInput.value) {
        const d = new Date();
        dateInput.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    const date = dateInput.value;
    try {
        const profilesRes = await apiCall(API_ENDPOINTS.employeeProfiles, 'GET');
        const profiles = Array.isArray(profilesRes) ? profilesRes : (profilesRes && profilesRes.data) || [];
        const regUrl = (API_ENDPOINTS.attendance || '/api/v1/attendance') + '/register?date=' + encodeURIComponent(date);
        const regRes2 = await apiCall(regUrl, 'GET');
        const regRows = Array.isArray(regRes2) ? regRes2 : (regRes2 && regRes2.rows) || (regRes2 && regRes2.data) || [];

        const rows = [];
        for (const p of profiles) {
            if (p.userId) continue;
            rows.push({ empCode: p.empCode, name: p.fullName, department: p.department, status: 'Present', overtimeHours: 0, shift: p.assignedShift || 'Shift A: Morning (08:00-16:00)' });
        }
        for (const r of regRows) {
            const u = r.user;
            if (!u) continue;
            if (r.attendance) continue;
            const prof = profiles.find(p => p.username === (u.username || '').toLowerCase());
            rows.push({ empCode: prof ? prof.empCode : '', name: u.username, department: u.dept || '', status: 'Absent', overtimeHours: 0, shift: 'Morning (08:00-16:00)', username: u.username });
        }

        bulkFloorEntries = rows;
        const tbody = document.getElementById('bfTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach((r, idx) => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (r.empCode || r.username || '') + '</td><td>' + r.name + '</td><td>' + r.department + '</td><td><select data-idx="' + idx + '" class="bfStatus"><option value="Present"' + (r.status === 'Present' ? ' selected' : '') + '>Present</option><option value="Late"' + (r.status === 'Late' ? ' selected' : '') + '>Late</option><option value="Half-Day"' + (r.status === 'Half-Day' ? ' selected' : '') + '>Half-Day</option><option value="Absent"' + (r.status === 'Absent' ? ' selected' : '') + '>Absent</option><option value="On-Leave"' + (r.status === 'On-Leave' ? ' selected' : '') + '>On-Leave</option></select></td><td><input type="number" data-idx="' + idx + '" class="bfOt" value="' + r.overtimeHours + '" min="0" step="0.5" style="width:80px;"></td>';
            tbody.appendChild(tr);
        });
    } catch (err) { notifyApiFailure('Loading bulk floor sheet', err); }
}

export async function saveBulkFloor() {
    const dateInput = document.getElementById('bfDate');
    const date = dateInput ? dateInput.value : '';
    if (!date) { alert('Select a date.'); return; }
    const entries = bulkFloorEntries.map((r, idx) => {
        const st = document.querySelector('.bfStatus[data-idx="' + idx + '"]');
        const ot = document.querySelector('.bfOt[data-idx="' + idx + '"]');
        return { empCode: r.empCode, username: r.username, department: r.department, status: st ? st.value : r.status, overtimeHours: ot ? (Number(ot.value) || 0) : r.overtimeHours, shift: r.shift };
    });
    try {
        await apiCall((API_ENDPOINTS.attendance || '/api/v1/attendance') + '/bulk-floor', 'POST', { date, entries });
        alert('Bulk floor attendance saved.');
    } catch (err) { notifyApiFailure('Saving bulk floor attendance', err); }
}

export async function renderLeaveQuotaQueue() {
    const tbody = document.getElementById('lqTable');
    if (!tbody) return;
    try {
        const res = await apiCall((API_ENDPOINTS.attendance || '/api/v1/attendance') + '/leaves?status=Pending', 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || (res && res.leaves) || [];
        tbody.innerHTML = '';
        for (const l of rows) {
            let quota = '-';
            try {
                const profRes = await apiCall(API_ENDPOINTS.employeeProfiles, 'GET');
                const profs = Array.isArray(profRes) ? profRes : (profRes && profRes.data) || [];
                const prof = profs.find(p => p.username === (l.username || '').toLowerCase());
                if (prof && prof.leaveBalances) {
                    const key = l.leaveType === 'Casual Leave' ? 'casual' : l.leaveType === 'Sick Leave' ? 'sick' : l.leaveType === 'Annual Leave' ? 'annual' : null;
                    if (key) quota = (prof.leaveBalances[key] ?? 0) + ' days';
                }
            } catch (e) { /* ignore */ }
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + l.username + '</td><td>' + l.leaveType + '</td><td>' + l.totalDays + '</td><td>' + l.fromDate + ' to ' + l.toDate + '</td><td>' + quota + '</td><td>' + l.status + '</td><td><button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="decideLeave(\'' + l._id + '\',\'Approved\')">Approve</button> <button class="badge-tag badge-red" style="cursor:pointer;border:none;" onclick="decideLeave(\'' + l._id + '\',\'Rejected\')">Reject</button></td>';
            tbody.appendChild(tr);
        }
    } catch (err) { console.warn(err); }
}

window.decideLeave = async function (leaveId, decision) {
    if (!requireRight('hr', 'Deciding leave', 'Only HR staff can decide leaves.')) return;
    try {
        await apiCall((API_ENDPOINTS.attendance || '/api/v1/attendance') + '/leaves/' + encodeURIComponent(leaveId) + '/decision', 'PUT', { decision });
        renderLeaveQuotaQueue();
    } catch (err) { notifyApiFailure('Deciding leave', err); }
};
// ===== end Part 2 =====
// ===== Part 3: Loans & Automated Payroll =====
export async function addLoan(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Logging loans', 'Only HR staff can log loans.')) return;
    const payload = {
        empCode: (document.getElementById('loanEmpCode').value || '').trim(),
        employeeName: (document.getElementById('loanEmpName').value || '').trim(),
        department: (document.getElementById('loanDept').value || '').trim(),
        type: document.getElementById('loanType').value,
        totalAmountPKR: Number(document.getElementById('loanTotal').value) || 0,
        monthlyInstallmentPKR: Number(document.getElementById('loanInst').value) || 0
    };
    try {
        await apiCall(API_ENDPOINTS.employeeLoans, 'POST', payload);
        await renderLoans();
        e.target.reset();
    } catch (err) { notifyApiFailure('Logging loan', err); }
}

export async function renderLoans() {
    const tbody = document.getElementById('loanTable');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.employeeLoans, 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || [];
        tbody.innerHTML = '';
        rows.forEach(l => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (l.loanId || '') + '</td><td>' + (l.empCode || '') + '</td><td>' + (l.employeeName || '') + '</td><td>' + (l.type || '') + '</td><td>' + (l.totalAmountPKR || l.totalAmount || 0) + '</td><td>' + (l.monthlyInstallmentPKR || l.monthlyInstallment || 0) + '</td><td>' + (l.remainingBalancePKR || l.remainingBalance || 0) + '</td><td>' + (l.status || '') + '</td><td>' + (l.status === 'Pending_HR_Head' ? '<button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="approveLoan(\'' + l.loanId + '\')">Approve</button> <button class="badge-tag badge-red" style="cursor:pointer;border:none;" onclick="rejectLoan(\'' + l.loanId + '\')">Reject</button>' : '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (err) { console.warn(err); }
}

window.approveLoan = async function (loanId) {
    if (!requireRight('hr', 'Approving loans', 'Only HR staff can approve loans.')) return;
    try {
        await apiCall(API_ENDPOINTS.employeeLoans + '/' + encodeURIComponent(loanId) + '/approve', 'PUT', {});
        renderLoans();
    } catch (err) { notifyApiFailure('Approving loan', err); }
};
window.rejectLoan = async function (loanId) {
    if (!requireRight('hr', 'Rejecting loans', 'Only HR staff can reject loans.')) return;
    try {
        await apiCall(API_ENDPOINTS.employeeLoans + '/' + encodeURIComponent(loanId) + '/reject', 'PUT', {});
        renderLoans();
    } catch (err) { notifyApiFailure('Rejecting loan', err); }
};

export async function generatePayroll() {
    if (!requireRight('hr', 'Generating payroll', 'Only HR staff can generate payroll.')) return;
    const period = (document.getElementById('payPeriod').value || '').trim();
    if (!/^\d{4}-\d{2}$/.test(period)) { alert('Period must be YYYY-MM.'); return; }
    try {
        await apiCall(API_ENDPOINTS.payrollGenerate, 'POST', { period });
        await renderPayrollRuns();
        alert('Payroll draft generated for ' + period + '.');
    } catch (err) { notifyApiFailure('Generating payroll', err); }
}

export async function renderPayrollRuns() {
    const tbody = document.getElementById('payrollRunsTable');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.payrollRuns, 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || [];
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (r.period || r.monthYear || '') + '</td><td>' + (r.employeeCount || (r.employees || []).length) + '</td><td>' + (r.netPayableSalaryPKR || r.netPayableSalary || r.totalNet || 0) + '</td><td>' + (r.status || '') + '</td><td>' + (r.status === 'Draft' ? '<button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="approvePayroll(\'' + (r.id || r.payrollId || r._id) + '\')">Approve HR</button>' : '') + (r.status === 'Approved_By_HR_Head' ? '<button class="badge-tag badge-blue" style="cursor:pointer;border:none;" onclick="disbursePayroll(\'' + (r.id || r.payrollId || r._id) + '\')">Disburse Finance</button>' : '') + ' <button class="badge-tag badge-orange" style="cursor:pointer;border:none;" onclick="viewPaySlip(\'' + (r.id || r.payrollId || r._id) + '\')">Pay Slips</button></td>';
            tbody.appendChild(tr);
        });
    } catch (err) { console.warn(err); }
}

window.approvePayroll = async function (runId) {
    if (!requireRight('hr', 'Approving payroll', 'Only HR staff can approve payroll.')) return;
    try {
        await apiCall(API_ENDPOINTS.payrollRuns + '/' + encodeURIComponent(runId) + '/approve-hr', 'PUT', {});
        renderPayrollRuns();
    } catch (err) { notifyApiFailure('Approving payroll', err); }
};
window.disbursePayroll = async function (runId) {
    try {
        await apiCall(API_ENDPOINTS.payrollRuns + '/' + encodeURIComponent(runId) + '/disburse', 'PUT', {});
        renderPayrollRuns();
        alert('Payroll disbursed to Finance.');
    } catch (err) { notifyApiFailure('Disbursing payroll', err); }
};
window.viewPaySlip = async function (runId) {
    try {
        const res = await apiCall(API_ENDPOINTS.payrollRuns + '/' + encodeURIComponent(runId), 'GET');
        const run = res;
        const lines = run.employees || [];
        const w = window.open('', '_blank');
        w.document.write('<html><head><title>Pay Slip</title></head><body style="font-family:Arial,sans-serif;padding:20px;">');
        w.document.write('<h2>Matco Foods ERP - Salary Slip</h2><p>Period: ' + (run.period || run.monthYear) + '</p>');
        lines.forEach(l => {
            w.document.write('<hr><h3>' + (l.name || l.username) + ' (' + (l.empCode || '') + ')</h3>');
            w.document.write('<p>Department: ' + (l.department || '') + ' | Designation: ' + (l.designation || l.role || '') + '</p>');
            w.document.write('<p>Present: ' + l.presentDays + ' | Paid Leave: ' + l.paidLeaves + ' | Absent: ' + l.absentDays + ' | Late: ' + l.lateCount + ' | OT Hrs: ' + l.overtimeHours + '</p>');
            w.document.write('<p>Basic+Allowances: ' + (l.basicAndAllowancesPKR || l.base || 0) + ' | OT Pay: ' + (l.overtimePayPKR || l.overtimePay || 0) + ' | Night Allow: ' + (l.nightAllowancePKR || 0) + ' | Gross: ' + (l.grossEarningsPKR || l.grossEarnings || 0) + '</p>');
            w.document.write('<p>Deductions - Absent/LWP: ' + (l.absentAndLWPDeductionPKR || 0) + ' | Late Penalty: ' + (l.latePenaltyDeductionPKR || 0) + ' | Loan: ' + (l.loanInstallmentDeductedPKR || 0) + ' | EOBI/Tax: ' + (l.eobiAndTaxPKR || l.tax || 0) + ' | Total Ded: ' + (l.totalDeductionsPKR || l.totalDeductions || 0) + '</p>');
            w.document.write('<p><strong>Net Payable: ' + (l.netPayableSalaryPKR || l.net || 0) + '</strong></p>');
        });
        w.document.write('</body></html>');
        w.document.close();
    } catch (err) { notifyApiFailure('Viewing pay slip', err); }
};

export async function loadMyPayslips() {
    const tbody = document.getElementById('myPayslipsBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.myPayslips, 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || [];
        tbody.innerHTML = '';
        rows.forEach(r => {
            const line = r.line || {};
            const run = r.run || {};
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (run.period || run.monthYear || '') + '</td><td>' + (line.netPayableSalaryPKR || line.net || 0) + '</td><td>' + (run.status || '') + '</td><td><button class="badge-tag badge-blue" style="cursor:pointer;border:none;" onclick="viewPaySlip(\'' + (run.id || run.payrollId || run._id) + '\')">Print Slip</button></td>';
            tbody.appendChild(tr);
        });
    } catch (err) { console.warn(err); }
}

export async function loadMyLoans() {
    const tbody = document.getElementById('myLoansBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.myLoans, 'GET');
        const rows = Array.isArray(res) ? res : (res && res.data) || [];
        tbody.innerHTML = '';
        rows.forEach(l => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (l.loanId || '') + '</td><td>' + (l.empCode || '-') + '</td><td>' + (l.type || '-') + '</td><td>' + (l.totalAmountPKR || l.totalAmount || 0) + '</td><td>' + (l.monthlyInstallmentPKR || l.monthlyInstallment || 0) + '</td><td>' + (l.remainingBalancePKR || l.remainingBalance || 0) + '</td><td>' + (l.status || '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (err) { console.warn(err); }
}
// ===== end Part 3 =====
// ===== Part 4: Disciplinary Warnings & Exit Clearance =====
export async function renderWarnings() {
    const discTbody = document.getElementById('disciplinaryTableBody');
    if (discTbody) {
        try {
            const res = await apiCall(API_ENDPOINTS.disciplinary, 'GET');
            const rows = Array.isArray(res) ? res : (res && res.data) || [];
            discTbody.innerHTML = '';
            rows.forEach(r => {
                const tr = document.createElement('tr');
                tr.innerHTML = '<td>' + (r.recordId || '') + '</td><td>' + (r.empCode || '') + '</td><td>' + (r.employeeName || '') + '</td><td>' + (r.type || '') + '</td><td>' + String(r.reasonAndRemarks || '').slice(0, 60) + '</td><td>' + (r.status || '') + '</td>';
                discTbody.appendChild(tr);
            });
        } catch (err) { console.warn(err); }
    }
    const exitTbody = document.getElementById('exitClearanceTableBody');
    if (exitTbody) {
        try {
            const res = await apiCall(API_ENDPOINTS.disciplinaryExit, 'GET');
            const rows = Array.isArray(res) ? res : (res && res.data) || [];
            exitTbody.innerHTML = '';
            rows.forEach(r => {
                const tr = document.createElement('tr');
                tr.innerHTML = '<td>' + (r.recordId || '') + '</td><td>' + (r.empCode || '') + '</td><td>' + (r.employeeName || '') + '</td><td>' + (r.status || '') + '</td><td>' + (r.storeAssetsCleared ? 'Cleared' : 'Pending') + '</td><td>' + (r.loanBalanceCleared ? 'Cleared' : 'Pending') + '</td><td>' + (r.finalSettlementPKR || 0) + '</td><td>' + (r.status === 'Open_Pending_Clearance' ? '<button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="finalizeExit(\'' + r.recordId + '\')">Finalize Exit</button>' : '') + '</td>';
                exitTbody.appendChild(tr);
            });
        } catch (err) { console.warn(err); }
    }
}

export async function issueWarning(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Issuing disciplinary warning', 'Only HR staff can issue warnings.')) return;
    const payload = {
        empCode: (document.getElementById('warnEmpCode').value || '').trim(),
        type: document.getElementById('warnType').value,
        reasonAndRemarks: (document.getElementById('warnReason').value || '').trim()
    };
    try {
        await apiCall(API_ENDPOINTS.disciplinary, 'POST', payload);
        await renderWarnings();
        e.target.reset();
        alert('Disciplinary warning issued.');
    } catch (err) { notifyApiFailure('Issuing warning', err); }
}

export async function initiateExit(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Initiating exit clearance', 'Only HR staff can initiate exit clearance.')) return;
    const payload = {
        empCode: (document.getElementById('exitEmpCode').value || '').trim(),
        type: 'Exit Clearance',
        reasonAndRemarks: (document.getElementById('exitReason').value || '').trim(),
        finalSettlementPKR: Number(document.getElementById('exitSettlement').value) || 0
    };
    try {
        await apiCall(API_ENDPOINTS.disciplinary, 'POST', payload);
        await renderWarnings();
        e.target.reset();
        alert('Exit clearance initiated - the Store Manager has been notified.');
    } catch (err) { notifyApiFailure('Initiating exit clearance', err); }
}

export async function finalizeExit(recordId) {
    if (!requireRight('hr', 'Finalizing exit clearance', 'Only HR staff can finalize exit clearance.')) return;
    try {
        await apiCall(API_ENDPOINTS.disciplinary + '/' + encodeURIComponent(recordId) + '/finalize', 'PUT', {});
        await renderWarnings();
        alert('Exit clearance finalized - ERP access deactivated.');
    } catch (err) { notifyApiFailure('Finalizing exit clearance', err); }
}

export async function storeClearExit(recordId) {
    try {
        await apiCall(API_ENDPOINTS.disciplinary + '/' + encodeURIComponent(recordId) + '/store-clear', 'PUT', {});
        await renderWarnings();
        alert('Store clearance confirmed.');
    } catch (err) { notifyApiFailure('Confirming store clearance', err); }
}

window.issueWarning = issueWarning;
window.initiateExit = initiateExit;
window.finalizeExit = finalizeExit;
window.storeClearExit = storeClearExit;
// ===== end Part 4 =====
