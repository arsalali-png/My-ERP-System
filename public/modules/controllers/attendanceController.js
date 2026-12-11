/* ==========================================================================
 * MATCO FOODS ERP - controllers/attendanceController.js
 * --------------------------------------------------------------------------
 * EMPLOYEE ATTENDANCE, SHIFT & LEAVE MANAGEMENT:
 *
 *   1. UNIVERSAL "My Attendance & Shift" widget (every logged-in user):
 *        - live punch card: digital clock, shift, check-in/out, status badge
 *        - green Punch Check-In / red Punch Check-Out (hours + OT auto)
 *        - monthly summary strip + personal attendance log
 *        - "Apply for Leave" modal + my leave requests with status badges
 *
 *   2. HR & ADMIN COMMAND CENTER - "Plant Attendance Master Sheet"
 *      (SUPERADMIN or 'hr' right only):
 *        - 5 live KPI cards (Total Staff / Present / Late / On Leave / Absent)
 *        - Daily Attendance Register filterable by date + department
 *        - manual override/edit of any employee-day (modal)
 *        - Leave Approval Queue with Approve/Reject (approval stamps the
 *          dates 'On-Leave' server-side, inside one transaction)
 *
 * Every action is re-guarded server-side (routes/attendanceRoutes.js); the
 * guards here are UX conveniences, exactly like every other controller.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import { requireRight, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';

/* ---- helpers ------------------------------------------------------------- */

const SHIFT_OPTIONS = ['Morning (08:00-16:00)', 'Evening (16:00-00:00)', 'Night (00:00-08:00)'];
const LEAVE_TYPES = ['Casual Leave', 'Sick Leave', 'Annual Leave', 'Emergency'];

const STATUS_BADGE = {
    'Present': 'badge-green',
    'Late': 'badge-amber',
    'Half-Day': 'badge-orange',
    'Absent': 'badge-red',
    'On-Leave': 'badge-purple',
    'No Record': ''
};
const LEAVE_BADGE = { Pending: 'badge-amber', Approved: 'badge-green', Rejected: 'badge-red' };

/** The plant runs on PAKISTAN STANDARD TIME (Asia/Karachi, UTC+5) - the punch
 *  card must show the same PKT date the backend keys records by, not the
 *  browser's local zone (a 01:49 AM PKT punch is still the same PKT day). */
const PKT_TZ = 'Asia/Karachi';

function todayKey() {
    return new Date().toLocaleDateString('en-CA', { timeZone: PKT_TZ });
}

function fmtTime(value) {
    if (!value) return '—';
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtDate(key) {
    if (!key) return '—';
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
}

/** SUPERADMIN or 'hr' right-holders manage the plant master sheet. */
function canManagePlant() {
    const user = getCurrentUser();
    return !!user && (user.role === 'SUPERADMIN' || (user.rights || []).includes('hr'));
}

/* ---- 1. UNIVERSAL WIDGET -------------------------------------------------- */

let clockTimer = null;

function startClock() {
    const clockEl = document.getElementById('attClock');
    if (!clockEl) return;
    if (clockTimer) clearInterval(clockTimer);
    const tick = () => {
        clockEl.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    };
    tick();
    clockTimer = setInterval(tick, 1000);
}

/** Fetch GET /attendance/me and paint the whole universal widget. */
export async function renderMyAttendance() {
    const panel = document.getElementById('viewAttendance');
    if (!panel || !getCurrentUser()) return;

    startClock();

    let payload;
    try {
        payload = await apiCall(`${API_ENDPOINTS.attendance}/me`, 'GET');
    } catch (error) {
        notifyApiFailure('Loading your attendance', error);
        return;
    }

    const today = payload.today || null;
    const s = payload.summary || {};
    // Trust the SERVER's PKT date - the browser may sit in another timezone.
    const serverToday = payload.serverToday || todayKey();

    // Live punch card ---------------------------------------------------------
    const setText = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };
    setText('attDateLabel', fmtDate(serverToday));
    setText('attShiftBadge', payload.shift || SHIFT_OPTIONS[0]);
    setText('attServerDate', serverToday);

    const statusBadge = document.getElementById('attStatusBadge');
    if (statusBadge) {
        const status = today ? today.status : 'Not Punched In Yet';
        statusBadge.textContent = status;
        statusBadge.className = `badge-tag ${STATUS_BADGE[status] || 'badge-blue'}`;
    }
    setText('attCheckIn', fmtTime(today && today.checkInTime));
    setText('attCheckOut', fmtTime(today && today.checkOutTime));
    setText('attWorkHours', today ? `${today.workingHours || 0} h` : '—');
    setText('attOvertime', today ? `${today.overtimeHours || 0} h` : '—');

    const inBtn = document.getElementById('attPunchInBtn');
    const outBtn = document.getElementById('attPunchOutBtn');
    if (inBtn) inBtn.disabled = !!(today && today.checkInTime);
    if (outBtn) outBtn.disabled = !(today && today.checkInTime && !today.checkOutTime);

    // Monthly summary strip ---------------------------------------------------
    setText('attSumPresent', s.present ?? 0);
    setText('attSumLate', s.late ?? 0);
    setText('attSumHalf', s.halfDay ?? 0);
    setText('attSumAbsent', s.absent ?? 0);
    setText('attSumLeave', s.onLeave ?? 0);
    setText('attSumOvertime', `${s.overtimeHours ?? 0} h`);

    // Personal attendance log (current month) ---------------------------------
    const logBody = document.getElementById('attLogBody');
    if (logBody) {
        logBody.innerHTML = '';
        if (!(payload.log || []).length) {
            logBody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:12px;">No attendance recorded yet this month - punch in to start.</td></tr>`;
        } else {
            (payload.log || []).forEach((row) => {
                const badge = STATUS_BADGE[row.status] || 'badge-blue';
                logBody.innerHTML += `
                    <tr>
                        <td style="font-size:12px;">${fmtDate(row.date)}</td>
                        <td style="font-size:11px;">${row.shift || '—'}</td>
                        <td style="font-size:11px;">${fmtTime(row.checkInTime)}</td>
                        <td style="font-size:11px;">${fmtTime(row.checkOutTime)}</td>
                        <td style="font-size:11px; font-weight:700;">${row.workingHours || 0} h</td>
                        <td><span class="badge-tag ${badge}" style="font-size:11px;">${row.status}</span></td>
                    </tr>`;
            });
        }
    }

    // My leave requests --------------------------------------------------------
    const leavesBody = document.getElementById('attMyLeavesBody');
    if (leavesBody) {
        leavesBody.innerHTML = '';
        const leaves = payload.leaves || [];
        if (!leaves.length) {
            leavesBody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:12px;">No leave requests filed yet.</td></tr>`;
        } else {
            leaves.forEach((l) => {
                const badge = LEAVE_BADGE[l.status] || 'badge-blue';
                const note = l.unpaid ? ' <strong style="color:#b91c1c;">(UNPAID)</strong>' : '';
                const reviewed = l.reviewedBy ? `<br><small style="color:#64748b;">by ${l.reviewedBy}</small>` : '';
                leavesBody.innerHTML += `
                    <tr>
                        <td style="font-size:12px; font-weight:700;">${l.leaveType}</td>
                        <td style="font-size:11px;">${fmtDate(l.fromDate)} → ${fmtDate(l.toDate)}</td>
                        <td style="font-size:11px;"><strong>${l.totalDays}</strong></td>
                        <td style="max-width:180px; font-size:11px;">${l.reason || '—'}</td>
                        <td style="text-align:center;"><span class="badge-tag ${badge}" style="font-size:11px;">${l.status}</span>${note}${reviewed}</td>
                    </tr>`;
            });
        }
    }
}

/** Green punch-in (any authenticated user). The backend is idempotent: an
 *  already-punched day returns 200 with the EXISTING record, so the punch card
 *  is re-synced from the payload in every outcome (check-in stamp, status
 *  badge, disabled Check-In, enabled Check-Out). */
export async function punchIn() {
    try {
        const saved = await apiCall(`${API_ENDPOINTS.attendance}/check-in`, 'POST', {});
        window.showToast?.(
            saved.alreadyCheckedIn ? 'Already Checked In' : 'Checked In',
            saved.alreadyCheckedIn
                ? `You already punched in at ${fmtTime(saved.checkInTime)} today - status ${saved.status}.`
                : `Check-in recorded at ${fmtTime(saved.checkInTime)} - status ${saved.status}.`,
            saved.alreadyCheckedIn ? 'info' : 'success'
        );
    } catch (error) {
        notifyApiFailure('Punching check-in', error);
    } finally {
        await renderMyAttendance();   // sync badge, punch times and button states
        emit(EVENTS.ATTENDANCE_CHANGED, { self: true });
    }
}

/** Red punch-out: closes the day with automatic hours + overtime. */
export async function punchOut() {
    try {
        const saved = await apiCall(`${API_ENDPOINTS.attendance}/check-out`, 'POST', {});
        window.showToast?.('Checked Out', `Worked ${saved.workingHours} h (overtime ${saved.overtimeHours} h) - status ${saved.status}.`, 'info');
    } catch (error) {
        notifyApiFailure('Punching check-out', error);
    } finally {
        await renderMyAttendance();   // sync badge, punch times and button states
        emit(EVENTS.ATTENDANCE_CHANGED, { self: true });
    }
}

/* ---- Leave application modal --------------------------------------------- */

export function openLeaveModal() {
    const modal = document.getElementById('attLeaveModal');
    if (!modal) return;
    const root = document.getElementById('attLeaveForm');
    if (root) root.reset();
    const fromInput = document.getElementById('attLeaveFrom');
    if (fromInput) fromInput.value = todayKey();
    modal.style.display = 'flex';
}

export function closeLeaveModal() {
    const modal = document.getElementById('attLeaveModal');
    if (modal) modal.style.display = 'none';
}

/** Submit the leave application (totalDays is computed server-side). */
export async function submitLeave(e) {
    e.preventDefault();
    const leaveType = document.getElementById('attLeaveType').value;
    const fromDate = document.getElementById('attLeaveFrom').value;
    const toDate = document.getElementById('attLeaveTo').value;
    const reason = document.getElementById('attLeaveReason').value.trim();

    if (!fromDate || !toDate) { alert('Pick the from and to dates.'); return; }

    try {
        const created = await apiCall(API_ENDPOINTS.attendanceLeaves, 'POST', { leaveType, fromDate, toDate, reason });
        closeLeaveModal();
        window.showToast?.('Leave Applied', `${created.leaveType} for ${created.totalDays} day(s) submitted - HR will review it.`, 'success');
        emit(EVENTS.LEAVES_CHANGED, { self: true });
        await renderMyAttendance();
    } catch (error) {
        notifyApiFailure('Applying for leave', error);
    }
}

/* ---- 2. HR & ADMIN COMMAND CENTER ----------------------------------------- */

const UTC_PUNCH = (date, time) => new Date(`${date}T${time}:00Z`).toISOString();

/**
 * Plant Attendance Master Sheet (KPIs + Register). `prefix` targets one of the
 * two mounts: 'att' (universal widget's HR section) or 'hrSheet' (HR module
 * sub-tab). Guarded: HR/SUPERADMIN only.
 */
export async function renderPlantAttendance(prefix = 'att') {
    const section = document.getElementById(`${prefix === 'att' ? 'attHrSection' : 'hrPanel_sheet'}`);
    if (!section) return;
    if (!canManagePlant()) {
        if (prefix === 'att') section.style.display = 'none';
        return;
    }
    if (prefix === 'att') section.style.display = 'block';

    const dateInput = document.getElementById(`${prefix}Date`);
    const deptInput = document.getElementById(`${prefix}Dept`);
    const date = (dateInput && dateInput.value) || todayKey();
    const dept = (deptInput && deptInput.value) || '';

    let payload;
    try {
        payload = await apiCall(`${API_ENDPOINTS.attendanceRegister}?date=${encodeURIComponent(date)}&dept=${encodeURIComponent(dept)}`, 'GET');
    } catch (error) {
        notifyApiFailure(`Loading the attendance register for ${date}`, error);
        return;
    }
    latestRegister.cache = payload.data || [];

    const k = payload.kpis || {};
    const setKpi = (id, value) => {
        const el = document.getElementById(id);
        if (el) el.textContent = value;
    };
    setKpi(`${prefix}KpiTotal`, k.totalStaff ?? 0);
    setKpi(`${prefix}KpiPresent`, k.presentToday ?? 0);
    setKpi(`${prefix}KpiLate`, k.lateArrivals ?? 0);
    setKpi(`${prefix}KpiOnLeave`, k.onLeave ?? 0);
    setKpi(`${prefix}KpiAbsent`, k.absent ?? 0);

    // Department filter options (once).
    if (deptInput) {
        const current = deptInput.value;
        const options = ['<option value="">All Departments</option>']
            .concat((payload.departments || []).map((d) => `<option value="${d}" ${d === current ? 'selected' : ''}>${d}</option>`));
        deptInput.innerHTML = options.join('');
    }

    const tbody = document.getElementById(`${prefix}RegisterBody`);
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!(payload.data || []).length) {
        tbody.innerHTML = `<tr><td colspan="9" style="text-align:center; color:#94a3b8; padding:12px;">No staff accounts for this filter.</td></tr>`;
        return;
    }

    payload.data.forEach(({ user, attendance, status }) => {
        const badge = STATUS_BADGE[status] || 'badge-blue';
        const markedBy = attendance ? attendance.markedBy || 'Self' : '—';
        const hours = attendance ? `${attendance.workingHours || 0} h` : '—';
        const ot = attendance ? `${attendance.overtimeHours || 0} h` : '—';
        const inTime = attendance ? fmtTime(attendance.checkInTime) : '—';
        const outTime = attendance ? fmtTime(attendance.checkOutTime) : '—';
        const shift = attendance ? attendance.shift : SHIFT_OPTIONS[0];
        const edit = `<button onclick="openAttendanceEdit('${user._id}', '${user.username}', '${date}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:10px;"><i class="fa-solid fa-pen"></i> Edit</button>`;

        tbody.innerHTML += `
            <tr>
                <td><strong>${user.username}</strong></td>
                <td style="font-size:11px;">${user.dept || '—'}</td>
                <td style="font-size:11px;">${shift}</td>
                <td><span class="badge-tag ${badge}" style="font-size:11px;">${status}</span></td>
                <td style="font-size:11px;">${inTime}</td>
                <td style="font-size:11px;">${outTime}</td>
                <td style="font-size:11px; font-weight:700;">${hours}</td>
                <td style="font-size:11px;">${ot}</td>
                <td style="font-size:11px; color:#64748b;">${markedBy}</td>
                <td style="text-align:center;">${edit}</td>
            </tr>`;
    });
}

/** Live leave approval queue for a prefix mount. */
export async function renderUserLeaveQueue(prefix = 'att') {
    const tbody = document.getElementById(`${prefix}LeaveQueueBody`);
    if (!tbody) return;
    if (!canManagePlant()) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:12px;">HR access required.</td></tr>`;
        return;
    }

    let rows = [];
    try {
        const payload = await apiCall(`${API_ENDPOINTS.attendanceLeaves}?status=Pending`, 'GET');
        rows = (payload && payload.data) || [];
    } catch (error) {
        notifyApiFailure('Loading the leave approval queue', error);
        return;
    }

    tbody.innerHTML = '';
    if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:12px;">No pending leave requests.</td></tr>`;
        return;
    }

    rows.forEach((l) => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${l.username}</strong><br><small style="color:#64748b;">${l.department || '—'}</small></td>
                <td style="font-size:12px; font-weight:700;">${l.leaveType}</td>
                <td style="font-size:11px;">${fmtDate(l.fromDate)} → ${fmtDate(l.toDate)}</td>
                <td style="font-size:11px;"><strong>${l.totalDays}</strong></td>
                <td style="max-width:200px; font-size:11px;">${l.reason || '—'}</td>
                <td style="text-align:center;">
                    <button onclick="decideUserLeave('${l._id}', 'Approved')" class="badge-tag badge-green" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800;"><i class="fa-solid fa-check"></i> Approve</button>
                    <button onclick="decideUserLeave('${l._id}', 'Rejected')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:11px; padding:4px 10px; font-weight:800; margin-left:4px;"><i class="fa-solid fa-xmark"></i> Reject</button>
                </td>
            </tr>`;
    });
}

/** Approve/reject from the queue; approval auto-marks the dates On-Leave. */
export async function decideUserLeave(leaveId, decision) {
    if (!requireRight('hr', 'Deciding leave requests', 'Only HR staff can approve or reject leave.')) return;

    if (!confirm(`${decision} this leave request?${decision === 'Approved' ? '\n\nThe dates will be marked On-Leave in the register. Days beyond the employee\u2019s paid balance are marked UNPAID and deducted by the next payroll run.' : ''}`)) return;

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.attendanceLeaves}/${encodeURIComponent(leaveId)}/decision`, 'PUT', { status: decision });
        const note = outcome.stampedDays ? ` ${outcome.stampedDays} day(s) marked On-Leave.` : '';
        window.showToast?.(`Leave ${decision}`, `${outcome.leave.username}'s request ${decision.toLowerCase()}.${note}${outcome.leave.unpaid ? ' Exceeded the paid balance - payroll will deduct it.' : ''}`, decision === 'Approved' ? 'success' : 'warning');
        emit(EVENTS.LEAVES_CHANGED, { decision });
        await Promise.all([renderUserLeaveQueue('att'), renderUserLeaveQueue('hrSheet'), renderPlantAttendance('att'), renderPlantAttendance('hrSheet')]);
    } catch (error) {
        notifyApiFailure(`${decision} leave request`, error);
    }
}

/* ---- Manual override / edit modal ------------------------------------------ */

export function openAttendanceEdit(userId, username, date) {
    if (!requireRight('hr', 'Editing attendance', 'Only HR staff can override attendance.')) return;

    const modal = document.getElementById('attEditModal');    if (!modal) return;

    document.getElementById('attEditUserId').value = userId;
    document.getElementById('attEditDate').value = date;
    document.getElementById('attEditUsernameLabel').textContent = `${username} — ${fmtDate(date)}`;
    document.getElementById('attEditForm').reset();
    document.getElementById('attEditStatus').value = 'Present';
    document.getElementById('attEditShift').value = SHIFT_OPTIONS[0];
    modal.style.display = 'flex';

    // Prefill from the CURRENT day row via /register? Simplest reliable source:
    // fetch today's doc for this user from the register cache (kept per prefix).
    const cache = latestRegister.cache || [];
    const entry = cache.find((r) => String(r.user && r.user._id) === String(userId));
    if (entry && entry.attendance) {
        document.getElementById('attEditStatus').value = entry.attendance.status === 'No Record' ? 'Present' : entry.attendance.status;
        document.getElementById('attEditShift').value = entry.attendance.shift || SHIFT_OPTIONS[0];
        if (entry.attendance.checkInTime) {
            document.getElementById('attEditCheckIn').value = new Date(entry.attendance.checkInTime).toISOString().slice(11, 16);
        }
        if (entry.attendance.checkOutTime) {
            document.getElementById('attEditCheckOut').value = new Date(entry.attendance.checkOutTime).toISOString().slice(11, 16);
        }
        document.getElementById('attEditRemarks').value = entry.attendance.remarks || '';
    }
}

export function closeAttendanceModal() {
    const modal = document.getElementById('attEditModal');
    if (modal) modal.style.display = 'none';
}

/** PUT /register - persist the HR override (markedBy = HR username). */
export async function saveAttendanceOverride(e) {
    e.preventDefault();
    if (!requireRight('hr', 'Saving attendance override', 'Only HR staff can override attendance.')) return;

    const body = {
        userId: document.getElementById('attEditUserId').value,
        date: document.getElementById('attEditDate').value,
        status: document.getElementById('attEditStatus').value,
        shift: document.getElementById('attEditShift').value,
        checkInTime: document.getElementById('attEditCheckIn').value || '',
        checkOutTime: document.getElementById('attEditCheckOut').value || '',
        remarks: document.getElementById('attEditRemarks').value || ''
    };
    if (!body.userId || !body.date) { alert('Missing user or date.'); return; }

    try {
        const saved = await apiCall(API_ENDPOINTS.attendanceRegister, 'PUT', body);
        closeAttendanceModal();
        window.showToast?.('Attendance Updated', `${saved.username} on ${saved.date}: ${saved.status} by ${saved.markedBy}.`, 'success');
        emit(EVENTS.ATTENDANCE_CHANGED, { override: true, username: saved.username, date: saved.date });
    } catch (error) {
        notifyApiFailure('Saving the attendance override', error);
    }
}

/* ---- register cache (so the Edit modal can prefill) ------------------------ */

const latestRegister = { cache: [] };

/* ---- filters (onchange convenience) ---------------------------------------- */

export async function refreshPlantSheets() {
    await Promise.all([renderPlantAttendance('att'), renderPlantAttendance('hrSheet')]);
}

/**
 * HR module's "Leave Requests" ledger: every request with live status badges
 * (decisions happen in the approval queue - renderUserLeaveQueue).
 */
export async function renderLeavesLedger() {
    const tbody = document.getElementById('leaveRequestsBody');
    if (!tbody || !canManagePlant()) return;

    const filterEl = document.getElementById('leaveStatusFilter');
    const statusFilter = filterEl ? filterEl.value : '';

    let rows = [];
    try {
        const payload = await apiCall(statusFilter
            ? `${API_ENDPOINTS.attendanceLeaves}?status=${encodeURIComponent(statusFilter)}`
            : API_ENDPOINTS.attendanceLeaves, 'GET');
        rows = (payload && payload.data) || [];
    } catch (error) {
        notifyApiFailure('Loading leave requests', error);
        return;
    }

    tbody.innerHTML = '';
    if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:12px;">No leave requests found.</td></tr>`;
        return;
    }

    rows.forEach((l) => {
        const badge = LEAVE_BADGE[l.status] || 'badge-blue';
        const paid = l.unpaid ? '<br><strong style="color:#b91c1c;">UNPAID - payroll will deduct</strong>' : '';
        const reviewed = l.reviewedBy
            ? `<br><small style="color:#64748b;">by ${l.reviewedBy} · ${l.reviewedAt ? new Date(l.reviewedAt).toLocaleDateString() : ''}</small>`
            : '';
        tbody.innerHTML += `
            <tr>
                <td><strong>${l.username}</strong><br><small style="color:#64748b;">${l.department || '—'}</small></td>
                <td style="font-size:12px; font-weight:700;">${l.leaveType}</td>
                <td style="font-size:11px;">${fmtDate(l.fromDate)}</td>
                <td style="font-size:11px;">${fmtDate(l.toDate)}</td>
                <td style="font-size:11px;"><strong>${l.totalDays}</strong></td>
                <td style="max-width:200px; font-size:11px;">${l.reason || '—'}</td>
                <td style="text-align:center;"><span class="badge-tag ${badge}" style="font-size:11px;">${l.status}</span>${paid}${reviewed}</td>
            </tr>`;
    });
}
