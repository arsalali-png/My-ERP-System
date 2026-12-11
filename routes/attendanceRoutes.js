/**
 * EMPLOYEE ATTENDANCE, SHIFT & LEAVE MANAGEMENT  (/api/v1/attendance)
 *
 * UNIVERSAL (any authenticated user - the "My Attendance & Shift" widget):
 *   GET  /me                       - today's punch card + month summary + log + my leaves
 *   POST /check-in                 - punch in (auto 'Late' when >15 min after shift start)
 *   POST /check-out                - punch out (auto workingHours + overtimeHours)
 *   POST /leaves                   - apply for leave (totalDays computed server-side)
 *
 * HR & ADMIN COMMAND CENTER - "Plant Attendance Master Sheet"
 * (requires the 'hr' right or SUPERADMIN; re-guarded on every write):
 *   GET  /register?date=&dept=     - all staff of the day + 5 live KPIs
 *   PUT  /register                 - manual override / edit of any employee-day
 *   GET  /leaves?status=           - every leave request (approval queue: status=Pending)
 *   PUT  /leaves/:id/decision      - approve/reject ATOMICALLY; approval stamps
 *                                    every date in range 'On-Leave' in the register
 *   GET  /payroll-summary?period=  - monthly per-user summary (hr OR accounts)
 *                                    feeding the payroll engine
 *
 * The payroll engine (routes/payrollRoutes.js) reads the same Attendance +
 * LeaveRequest collections inside its own transaction, so monthly payroll
 * always reflects exact attendance, unpaid absents and overtime.
 */
const express = require('express');

const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const EmployeeProfile = require('../models/EmployeeProfile');
const HrEmployee = require('../models/HrEmployee');
const User = require('../models/User').User;
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const STANDARD_DAY_HOURS = 8;

/**
 * The plant runs on PAKISTAN STANDARD TIME (Asia/Karachi, UTC+5). Every
 * "today" the attendance engine computes - punches, the master sheet and the
 * payroll period - must use PKT, never the server's local zone or a raw UTC
 * slice (a 01:49 AM PKT punch must belong to the PKT day, which is still the
 * previous UTC date until 05:00 PKT).
 */
const PKT_TZ = 'Asia/Karachi';

/** Today's date in Pakistan Standard Time as 'YYYY-MM-DD' (en-CA = ISO order). */
function pktToday() {
    return new Date().toLocaleDateString('en-CA', { timeZone: PKT_TZ });
}

/** Minutes since PKT midnight for a Date (shift lateness is judged in PKT). */
function pktMinutesOfDay(d) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: PKT_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(d);
    const h = Number(parts.find((p) => p.type === 'hour').value);
    const m = Number(parts.find((p) => p.type === 'minute').value);
    return (h * 60) + m;
}

const SHIFTS = Attendance.SHIFT_OPTIONS;
const STATUSES = Attendance.STATUS_OPTIONS;
// HrEmployee shift labels -> full Attendance shift labels (the roster link).
const ROSTER_SHIFT_MAP = {
    'Morning': SHIFTS[0],
    'Evening': SHIFTS[1],
    'Night': SHIFTS[2]
};

const round2 = (n) => Math.round(Number(n) * 100) / 100;

/** Server 'YYYY-MM-DD' in Pakistan Standard Time (the plant's timezone). */
function todayKey() {
    return pktToday();
}

/** Exclusive end helper: the YYYY-MM-DD AFTER `key`. */
function nextDay(key) {
    return new Date(Date.parse(`${key}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

/** Inclusive day count of a closed interval of YYYY-MM-DD strings. */
function daysBetweenInclusive(start, end) {
    const a = Date.parse(`${start}T00:00:00Z`);
    const b = Date.parse(`${end}T00:00:00Z`);
    if (Number.isNaN(a) || Number.isNaN(b) || end < start) return 0;
    return Math.round((b - a) / DAY_MS) + 1;
}

/** Every calendar date of [from, to] as YYYY-MM-DD strings. */
function eachDate(from, to) {
    const out = [];
    let cursor = from;
    while (cursor <= to && out.length < 366) {
        out.push(cursor);
        cursor = nextDay(cursor);
    }
    return out;
}

/** Minutes since PKT midnight for a Date. */
function minutesOfDay(d) {
    return pktMinutesOfDay(d);
}

/**
 * The attendance status at check-in: 'Late' when the punch happens more than
 * 15 minutes after the shift's start time, otherwise 'Present'. Night shifts
 * start at 00:00 - an early evening arrival (>= 22:00) is simply early, never
 * "seven hours late".
 */
function statusForCheckIn(shift, now) {
    const [sh, sm] = Attendance.SHIFT_STARTS[shift].split(':').map(Number);
    let lateMinutes = minutesOfDay(now) - (sh * 60 + sm);
    if (shift === SHIFTS[2] && lateMinutes < 0 && minutesOfDay(now) >= 12 * 60) {
        lateMinutes = 0;   // arrived the previous evening, before midnight start
    }
    return lateMinutes > Attendance.LATE_GRACE_MINUTES ? 'Late' : 'Present';
}

/**
 * Working hours between the two punches, +24h when a night shift crosses
 * midnight. Hours below 4 downgrade a Present/Late day to 'Half-Day'.
 */
function computeHours(checkIn, checkOut, shift, currentStatus) {
    let hours = (new Date(checkOut) - new Date(checkIn)) / 3600000;
    if (hours < 0) hours += 24;
    const workingHours = round2(Math.max(0, Math.min(hours, 24)));
    const overtimeHours = round2(Math.max(0, workingHours - STANDARD_DAY_HOURS));
    let status = currentStatus;
    if (workingHours < 4 && (status === 'Present' || status === 'Late')) {
        status = 'Half-Day';
    }
    return { workingHours, overtimeHours, status };
}

/**
 * The user's assigned shift. HR's employee roster is the master rota: when the
 * requester has a linked HrEmployee (by portal username), its shift is mapped
 * to the full shift label; otherwise the default Morning shift applies. HR can
 * always override the shift per day via the Master Sheet.
 */
async function assignedShift(user) {
    const emp = await HrEmployee.findOne({ username: String(user.username).toLowerCase() }).select('shift').lean();
    return ROSTER_SHIFT_MAP[emp && emp.shift] || SHIFTS[0];
}

/** 'YYYY-MM' for a date key (or the current month). */
function periodOf(dateKey) {
    return (dateKey || todayKey()).slice(0, 7);
}

const router = express.Router();
router.use(authenticate);

// ── UNIVERSAL: my attendance ─────────────────────────────────────────────────

/**
 * GET /me - everything the universal widget renders in one shot: today's punch
 * card, the month's summary strip, the personal log and my leave requests.
 */
router.get('/me', asyncHandler(async (req, res) => {
    const date = req.query.date && DATE_PATTERN.test(String(req.query.date)) ? String(req.query.date) : todayKey();
    const period = periodOf(date);
    const monthStart = `${period}-01`;
    const monthEnd = `${period}-${String(new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate()).padStart(2, '0')}`;

    const [today, monthRows, leaves, shift, hrEmp] = await Promise.all([
        Attendance.findOne({ userId: req.user.sub, date }),
        Attendance.find({ userId: req.user.sub, date: { $gte: monthStart, $lte: monthEnd } })
            .sort({ date: -1 }).lean(),
        LeaveRequest.find({ userId: req.user.sub }).sort({ createdAt: -1 }).limit(50).lean(),
        assignedShift(req.user),
        HrEmployee.findOne({ username: String(req.user.username).toLowerCase() }).select('leaveBalances shift').lean()
    ]);


    const summary = { present: 0, late: 0, halfDay: 0, absent: 0, onLeave: 0, overtimeHours: 0, workingHours: 0 };
    for (const row of monthRows) {
        if (row.status === 'Present') summary.present += 1;
        else if (row.status === 'Late') summary.late += 1;
        else if (row.status === 'Half-Day') summary.halfDay += 1;
        else if (row.status === 'Absent') summary.absent += 1;
        else if (row.status === 'On-Leave') summary.onLeave += 1;
        summary.overtimeHours = round2(summary.overtimeHours + (row.overtimeHours || 0));
        summary.workingHours = round2(summary.workingHours + (row.workingHours || 0));
    }

    res.json({
        today: today || null,
        shift,
        serverToday: date,
        summary,
        log: monthRows,
        leaves,
        leaveBalances: (hrEmp && hrEmp.leaveBalances) || { casual: 0, sick: 0, annual: 0 }
    });
}));

/** POST /check-in - one punch per day; late beyond the 15-minute grace.
 *  IDEMPOTENT: a second punch (or a punch after midnight PKT where the record
 *  was already created) returns 200 OK with the EXISTING record instead of a
 *  409 - the frontend syncs its punch card straight from the payload. */
router.post('/check-in', asyncHandler(async (req, res) => {
    const date = todayKey();
    const existing = await Attendance.findOne({ userId: req.user.sub, date });
    if (existing && existing.checkInTime) {
        return res.json({ ...existing.toJSON(), alreadyCheckedIn: true });
    }

    const shift = await assignedShift(req.user);
    const now = new Date();
    const payload = {
        userId: req.user.sub,
        username: String(req.user.username).toLowerCase(),
        department: req.user.dept || 'General',
        date,
        shift,
        checkInTime: now,
        status: statusForCheckIn(shift, now),
        markedBy: 'Self',
        company: req.user.role === 'SUPERADMIN' ? null : req.user.company
    };

    let saved;
    try {
        saved = await Attendance.findOneAndUpdate(
            { userId: req.user.sub, date },
            { $set: payload },
            { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
        );
    } catch (error) {
        // Raced duplicate key (two punches within the same instant) - the
        // winner's record IS the correct state, hand it back as 200.
        const raced = await Attendance.findOne({ userId: req.user.sub, date });
        if (raced) return res.json({ ...raced.toJSON(), alreadyCheckedIn: true });
        throw error;
    }

    await writeAudit(req, 'CHECK_IN', 'attendance', saved._id, {
        date, shift, status: saved.status, at: now.toISOString()
    });
    res.status(201).json(saved);
}));

/** POST /check-out - closes the day: workingHours + overtimeHours + status. */
router.post('/check-out', asyncHandler(async (req, res) => {
    const date = todayKey();
    const doc = await Attendance.findOne({ userId: req.user.sub, date });

    if (!doc || !doc.checkInTime) {
        return res.status(400).json({ message: 'You have not checked in yet today.' });
    }
    if (doc.checkOutTime) {
        return res.status(409).json({ message: `You already checked out at ${new Date(doc.checkOutTime).toLocaleTimeString()} today.` });
    }

    doc.checkOutTime = new Date();
    const computed = computeHours(doc.checkInTime, doc.checkOutTime, doc.shift, doc.status);
    doc.workingHours = computed.workingHours;
    doc.overtimeHours = computed.overtimeHours;
    doc.status = computed.status;
    await doc.save();

    await writeAudit(req, 'CHECK_OUT', 'attendance', doc._id, {
        date, hours: doc.workingHours, overtime: doc.overtimeHours, status: doc.status
    });
    res.json(doc);
}));

// ── UNIVERSAL: leave requests ────────────────────────────────────────────────

const leaveCreateRules = {
    leaveType: { type: 'string', required: true, maxLength: 20, enum: LeaveRequest.LEAVE_TYPES },
    fromDate: { type: 'string', required: true, maxLength: 10, pattern: DATE_PATTERN },
    toDate: { type: 'string', required: true, maxLength: 10, pattern: DATE_PATTERN },
    reason: { type: 'string', maxLength: 500, default: '' }
};

/** POST /leaves - any user files their OWN request (never on behalf of others). */
router.post('/leaves', validate(leaveCreateRules), asyncHandler(async (req, res) => {
    const body = pick(req.validated, ['leaveType', 'fromDate', 'toDate', 'reason']);
    const totalDays = daysBetweenInclusive(body.fromDate, body.toDate);
    if (totalDays <= 0) throw httpError(400, 'End date must be on or after start date.');
    if (totalDays > 60) throw httpError(400, `A leave request cannot span more than 60 days (asked ${totalDays}).`);

    const overlapping = await LeaveRequest.findOne({
        userId: req.user.sub,
        status: { $in: ['Pending', 'Approved'] },
        fromDate: { $lte: body.toDate },
        toDate: { $gte: body.fromDate }
    }).select('id status fromDate toDate');
    if (overlapping) {
        throw httpError(409, `You already have a ${overlapping.status.toLowerCase()} request covering ${overlapping.fromDate} to ${overlapping.toDate}.`);
    }

    const created = await new LeaveRequest({
        userId: req.user.sub,
        username: String(req.user.username).toLowerCase(),
        department: req.user.dept || 'General',
        leaveType: body.leaveType,
        fromDate: body.fromDate,
        toDate: body.toDate,
        totalDays,
        reason: body.reason || '',
        status: 'Pending',
        company: req.user.role === 'SUPERADMIN' ? null : req.user.company
    }).save();

    await pushNotification({
        type: 'LEAVE_REQUEST',
        title: `Leave request filed - ${req.user.username}`,
        message: `${req.user.username} (${req.user.dept || 'staff'}) requested ${totalDays} day(s) ${body.leaveType}, ${body.fromDate} to ${body.toDate}. Approve or reject in the Plant Attendance Master Sheet (HR & Payroll).`,
        right: 'hr',
        sourceModule: 'hr',
        refType: 'leave-request',
        refId: created._id.toString(),
        raisedBy: req.user.username,
        company: created.company
    });

    await writeAudit(req, 'APPLY', 'leave-request', created._id, {
        type: created.leaveType, days: created.totalDays, range: `${created.fromDate} to ${created.toDate}`
    });
    res.status(201).json(created);
}));

// ── HR & ADMIN COMMAND CENTER ────────────────────────────────────────────────

/**
 * GET /register?date=&dept= - the Plant Attendance Master Sheet for one day:
 * every staff account joined with their attendance document, plus 5 live KPI
 * cards (Total Staff, Present Today, Late Arrivals, On Leave, Absent).
 */
router.get('/register', requireRight('hr'), asyncHandler(async (req, res) => {
    const date = req.query.date && DATE_PATTERN.test(String(req.query.date)) ? String(req.query.date) : todayKey();
    const dept = String(req.query.dept || '').trim();

    const userQuery = scopeFilter(req);
    if (dept) userQuery.dept = dept;

    const [staff, attendanceRows, leaveRows] = await Promise.all([
        User.find(userQuery).select('username dept role company').sort({ username: 1 }).lean(),
        Attendance.find({ date }).lean(),
        LeaveRequest.find({
            status: 'Approved',
            fromDate: { $lte: date },
            toDate: { $gte: date }
        }).lean()
    ]);

    // Guard against duplicate usernames reaching the master sheet.
    const seen = new Set();
    const roster = staff.filter((u) => {
        const key = String(u.username).toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });

    const attByUser = new Map(attendanceRows.map((a) => [String(a.userId), a]));
    const leaveUsernames = new Set(leaveRows.filter((l) => !l.userId).map((l) => String(l.username).toLowerCase()));
    const leaveUserIds = new Set(leaveRows.filter((l) => l.userId).map((l) => String(l.userId)));

    const rows = roster.map((u) => {
        const att = attByUser.get(String(u._id)) || null;
        const onApprovedLeave = leaveUserIds.has(String(u._id)) || leaveUsernames.has(String(u.username).toLowerCase());
        const status = att ? att.status : (onApprovedLeave ? 'On-Leave' : 'No Record');
        return { user: u, attendance: att, status };
    });

    const kpis = {
        totalStaff: rows.length,
        presentToday: rows.filter((r) => r.status === 'Present' || r.status === 'Half-Day').length,
        lateArrivals: rows.filter((r) => r.status === 'Late').length,
        onLeave: rows.filter((r) => r.status === 'On-Leave').length,
        absent: rows.filter((r) => r.status === 'Absent' || r.status === 'No Record').length
    };

    const departments = [...new Set(staff.map((u) => u.dept).filter(Boolean))].sort();

    res.json({ date, kpis, departments, data: rows });
}));

/** Manual override rules - HR/Admin edit any employee-day. */
const overrideRules = {
    userId: { type: 'string', required: true, maxLength: 40 },
    date: { type: 'string', required: true, maxLength: 10, pattern: DATE_PATTERN },
    status: { type: 'string', required: true, maxLength: 12, enum: STATUSES },
    shift: { type: 'string', required: false, maxLength: 30, enum: SHIFTS },
    checkInTime: { type: 'string', required: false, maxLength: 5, pattern: TIME_PATTERN },
    checkOutTime: { type: 'string', required: false, maxLength: 5, pattern: TIME_PATTERN },
    remarks: { type: 'string', required: false, maxLength: 200 }
};

/**
 * PUT /register - manual mark / edit: status, shift, punch times and remarks
 * for workers without portal access or missed punches. `markedBy` records the
 * HR/Admin username, never 'Self'.
 */
router.put('/register', requireRight('hr'), validate(overrideRules), asyncHandler(async (req, res) => {
    const body = pick(req.validated, ['userId', 'date', 'status', 'shift', 'checkInTime', 'checkOutTime', 'remarks']);
    if (!isValidObjectId(body.userId)) throw httpError(400, 'userId must be the user account id.');

    const user = await User.findById(body.userId).select('username dept company').lean();
    if (!user) throw httpError(404, 'That user account was not found.');

    const existing = await Attendance.findOne({ userId: user._id, date: body.date });

    // 'HH:MM' strings -> real Date objects pinned to the attendance day (UTC).
    const toStamp = (time) => {
        if (!time) return existing ? existing.checkInTime || null : null;
        // Midnight crossing: for night shift a checkout earlier than the check-in
        // is the NEXT day - handled by computeHours, so store the literal stamp.
        return new Date(`${body.date}T${time}:00Z`);
    };

    const doc = existing || new Attendance({
        userId: user._id,
        username: String(user.username).toLowerCase(),
        department: user.dept || 'General',
        date: body.date,
        company: user.company
    });

    doc.status = body.status;
    if (body.shift) doc.shift = body.shift;

    const checkIn = toStamp(body.checkInTime);
    const checkOut = toStamp(body.checkOutTime);
    doc.checkInTime = body.status === 'Absent' || body.status === 'On-Leave' ? checkIn || null : (checkIn || doc.checkInTime);
    doc.checkOutTime = checkOut || null;

    if (doc.checkInTime && doc.checkOutTime) {
        const computed = computeHours(doc.checkInTime, doc.checkOutTime, doc.shift, body.status);
        doc.workingHours = computed.workingHours;
        doc.overtimeHours = computed.overtimeHours;
        if (body.status === 'Present' || body.status === 'Late') doc.status = computed.status;
    } else if (body.status === 'Absent' || body.status === 'On-Leave') {
        doc.workingHours = 0;
        doc.overtimeHours = 0;
    }

    doc.markedBy = req.user.username;
    if (body.remarks !== undefined) doc.remarks = body.remarks;
    else if (!doc.remarks) doc.remarks = `Manual entry by ${req.user.username}`;
    try {
        await doc.save();
    } catch (error) {
        // Duplicate key on (userId, date): an HR override raced a self-punch.
        // Re-load the winner and re-apply the override fields onto it.
        if (!(error && error.code === 11000)) throw error;
        const winner = await Attendance.findOne({ userId: user._id, date: body.date });
        if (!winner) throw error;
        winner.status = body.status;
        if (body.shift) winner.shift = body.shift;
        winner.checkInTime = doc.checkInTime || winner.checkInTime;
        winner.checkOutTime = checkOut || winner.checkOutTime;
        if (winner.checkInTime && winner.checkOutTime) {
            const computed = computeHours(winner.checkInTime, winner.checkOutTime, winner.shift, body.status);
            winner.workingHours = computed.workingHours;
            winner.overtimeHours = computed.overtimeHours;
            if (body.status === 'Present' || body.status === 'Late') winner.status = computed.status;
        }
        winner.markedBy = req.user.username;
        if (body.remarks !== undefined) winner.remarks = body.remarks;
        await winner.save();
        doc._id = winner._id;
    }

    await writeAudit(req, 'OVERRIDE', 'attendance', doc._id, {
        user: user.username, date: body.date, status: doc.status, shift: doc.shift,
        by: req.user.username
    });

    res.json(doc);
}));

// ── HR: leave approval queue + decisions ─────────────────────────────────────

/** GET /leaves?status=Pending - the queue HR sees in the Master Sheet. */
router.get('/leaves', requireRight('hr'), asyncHandler(async (req, res) => {
    const query = scopeFilter(req);
    if (req.query.status && ['Pending', 'Approved', 'Rejected'].includes(String(req.query.status))) {
        query.status = req.query.status;
    }
    const rows = await LeaveRequest.find(query).sort({ createdAt: -1 }).limit(400).lean();
    res.json({ data: rows });
}));

const decisionRules = {
    status: { type: 'string', required: true, enum: ['Approved', 'Rejected'], maxLength: 10 }
};

/**
 * PUT /leaves/:id/decision - approve/reject. ONE transaction flips the
 * request, decrements the linked employee's paid-leave pool (approve beyond
 * the pool is allowed but marked UNPAID) and stamps every date in the range
 * 'On-Leave' in the Attendance register, so the master sheet and the payroll
 * engine see the same truth.
 */
router.put('/leaves/:id/decision', requireRight('hr'), validate(decisionRules), asyncHandler(async (req, res) => {
    const decision = req.validated.status;
    const leaveId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(leaveId)) return res.status(400).json({ message: 'Malformed leave id.' });

    const committed = await atomicOrRespond(req, res, async (session) => {
        const leave = await LeaveRequest.findOne({ _id: leaveId, ...scopeFilter(req) }).session(session);
        if (!leave) throw httpError(404, 'Leave request not found.');
        if (leave.status !== 'Pending') {
            throw httpError(409, `This request was already ${leave.status.toLowerCase()} by ${leave.reviewedBy || 'someone else'}.`);
        }

        let unpaid = false;
        let balanceAtDecision = null;
        let employee = null;
        let stampedDays = 0;

        if (decision === 'Approved') {
            // 1. Paid-leave pool from the linked HrEmployee record (if any).
            employee = await HrEmployee.findOne({ username: leave.username }).session(session);
            const key = LeaveRequest.LEAVE_BALANCE_KEY[leave.leaveType];
            if (employee && key) {
                const balance = Number((employee.leaveBalances || {})[key] ?? 0);
                balanceAtDecision = balance;
                if (leave.totalDays <= balance) {
                    employee.leaveBalances[key] = round2(balance - leave.totalDays);
                } else {
                    unpaid = true;   // payroll will deduct these days
                }
                await employee.save({ session });
            }

            // 2. Stamp every date in the range 'On-Leave'. Days the employee
            //    actually punched are never overwritten.
            let stamped = 0;
            for (const day of eachDate(leave.fromDate, leave.toDate)) {
                const existing = await Attendance.findOne({ $or: [{ userId: leave.userId }, { username: String(leave.username).toLowerCase() }], date: day }).session(session);
                if (existing && existing.checkInTime) continue;
                if (existing) {
                    existing.status = 'On-Leave';
                    existing.workingHours = 0;
                    existing.overtimeHours = 0;
                    existing.markedBy = `HR (${req.user.username})`;
                    existing.remarks = `${existing.remarks ? `${existing.remarks} | ` : ''}Approved ${leave.leaveType}`;
                    // eslint-disable-next-line no-await-in-loop
                    await existing.save({ session });
                } else {
                    // eslint-disable-next-line no-await-in-loop
                    await new Attendance({
                        userId: leave.userId,
                        username: leave.username,
                        department: leave.department,
                        date: day,
                        status: 'On-Leave',
                        markedBy: `HR (${req.user.username})`,
                        remarks: `Approved ${leave.leaveType}`,
                        company: leave.company
                    }).save({ session });
                }
                stamped += 1;
            }
            stampedDays = stamped;
        }

        leave.status = decision;
        leave.unpaid = unpaid;
        leave.balanceAtDecision = balanceAtDecision;
        leave.reviewedBy = req.user.username;
        leave.reviewedAt = new Date();
        await leave.save({ session });

        return { leave: leave.toJSON(), stampedDays, unpaid, employeeName: employee ? employee.name : leave.username };
    }, 'LEAVE DECISION');

    if (!committed) return;
    const { leave, stampedDays, unpaid, employeeName } = committed;

    // Fan-out: HR plus the requester's department get the live toaster.
    for (const target of [{ right: 'hr' }, { dept: leave.department }]) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({
            type: 'LEAVE_DECISION',
            title: `Leave ${decision.toLowerCase()} - ${leave.username} (${leave.totalDays} day(s) ${leave.leaveType})`,
            message: `${req.user.username} ${decision.toLowerCase()} ${leave.username}'s ${leave.leaveType} from ${leave.fromDate} to ${leave.toDate}. ${stampedDays} day(s) marked On-Leave.${unpaid ? ' The leave exceeds the paid balance - payroll will deduct it.' : ''}`,
            sourceModule: 'hr',
            refType: 'leave-request',
            refId: leave._id,
            raisedBy: req.user.username,
            company: leave.company,
            ...target
        });
    }

    await writeAudit(req, 'DECIDE', 'leave-request', leave._id, {
        employee: employeeName, type: leave.leaveType, days: leave.totalDays,
        status: leave.status, unpaid: leave.unpaid, stampedDays, reviewedBy: req.user.username
    });

    res.json({ leave, stampedDays, employeeName });
}));

// ── PAYROLL INTEGRATION ──────────────────────────────────────────────────────

/**
 * GET /payroll-summary?period=YYYY-MM - monthly per-user attendance summary
 * (hr OR accounts). The payroll engine imports the same numbers inside its
 * transaction: presentDays, approvedLeaveDays (paid), unpaidLeaveDays +
 * absentDays + halfDays (costed), overtimeHours (paid at 1.5x straight time).
 */
router.get('/payroll-summary', requireAnyRight('hr', 'accounts'), asyncHandler(async (req, res) => {
    const period = /^\d{4}-\d{2}$/.test(String(req.query.period || '')) ? String(req.query.period) : periodOf(todayKey());
    const monthStart = `${period}-01`;
    const daysInMonth = new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate();
    const monthEnd = `${period}-${String(daysInMonth).padStart(2, '0')}`;

    const scope = scopeFilter(req);
    const [attendance, leaves] = await Promise.all([
        Attendance.find({ date: { $gte: monthStart, $lte: monthEnd }, ...scope }).lean(),
        LeaveRequest.find({
            status: 'Approved',
            fromDate: { $lte: monthEnd },
            toDate: { $gte: monthStart },
            ...scope
        }).lean()
    ]);

    const perUser = {};
    const bucketFor = (username) => {
        const key = String(username).toLowerCase();
        if (!perUser[key]) {
            perUser[key] = {
                username: key,
                presentDays: 0, lateDays: 0, halfDays: 0, absentDays: 0,
                approvedLeaveDays: 0, unpaidLeaveDays: 0,
                overtimeHours: 0, workingHours: 0
            };
        }
        return perUser[key];
    };

    for (const row of attendance) {
        const bucket = bucketFor(row.username);
        if (row.status === 'Present') bucket.presentDays += 1;
        else if (row.status === 'Late') bucket.lateDays += 1;
        else if (row.status === 'Half-Day') bucket.halfDays += 1;
        else if (row.status === 'Absent') bucket.absentDays += 1;
        else if (row.status === 'On-Leave') bucket.approvedLeaveDays += 1;
        bucket.overtimeHours = round2(bucket.overtimeHours + (row.overtimeHours || 0));
        bucket.workingHours = round2(bucket.workingHours + (row.workingHours || 0));
    }

    // Approved-UNPAID leave costs the OVERLAP with this month only.
    for (const leave of leaves) {
        if (!leave.unpaid) continue;
        const from = leave.fromDate > monthStart ? leave.fromDate : monthStart;
        const to = leave.toDate < monthEnd ? leave.toDate : monthEnd;
        if (to < from) continue;
        const overlap = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
        bucketFor(leave.username).unpaidLeaveDays += overlap;
    }

    res.json({ period, data: Object.values(perUser) });
}));

// ---------------------------------------------------------------------------
// BULK PLANT FLOOR ATTENDANCE (PKT) - HR staff mark non-portal + missed-punch
// portal staff for a selected Asia/Karachi date.
// ---------------------------------------------------------------------------
router.post('/bulk-floor', requireRight('hr'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const date = String(body.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, 'date must be YYYY-MM-DD (PKT).');
    const entries = Array.isArray(body.entries) ? body.entries : [];
    if (!entries.length) throw httpError(400, 'entries array required.');

    const saved = [];
    for (const e of entries) {
        const empCode = String(e.empCode || '').trim();
        const status = String(e.status || 'Present');
        if (!['Present', 'Late', 'Half-Day', 'Absent', 'On-Leave'].includes(status)) throw httpError(400, `Invalid status ${status}.`);
        const overtimeHours = Number(e.overtimeHours) || 0;
        const shift = e.shift || 'Morning (08:00-16:00)';
        const profile = empCode ? await EmployeeProfile.findOne({ empCode }).lean() : null;
        const username = profile ? (profile.username || profile.empCode) : String(e.username || empCode).toLowerCase();
        const department = profile ? (profile.department || 'General') : (e.department || 'General');
        const userId = profile && profile.userId ? profile.userId : null;

        const existing = await Attendance.findOne({ username, date });
        if (existing) {
            existing.status = status;
            existing.shift = shift;
            existing.overtimeHours = overtimeHours;
            existing.markedBy = req.user.username;
            existing.department = department;
            if (e.remarks) existing.remarks = String(e.remarks).slice(0, 200);
            await existing.save();
            saved.push(existing.toObject());
        } else {
            const doc = await new Attendance({
                userId: userId || undefined,
                empCode,
                username,
                department,
                date,
                shift,
                status,
                overtimeHours,
                markedBy: req.user.username,
                remarks: e.remarks ? String(e.remarks).slice(0, 200) : '',
                company: (req.user && req.user.company) || null
            }).save();
            saved.push(doc.toObject());
        }
    }
    res.json({ saved });
}));

module.exports = router;
