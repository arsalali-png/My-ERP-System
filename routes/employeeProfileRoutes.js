const express = require('express');
const mongoose = require('mongoose');

const EmployeeProfile = require('../models/EmployeeProfile');
const HrEmployee = require('../models/HrEmployee');
const { authenticate, requireRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate, requireRight('hr'));

function daysUntil(date) {
    if (!date) return null;
    const now = new Date();
    const d = new Date(date);
    return Math.ceil((d.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
}

// PUT rotate shifts for individuals or an entire department (must come before /:id)
router.put('/shift-rotate', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const newShift = String(body.newShift || '').trim();
    const validShifts = ['Shift A: Morning (08:00-16:00)', 'Shift B: Evening (16:00-00:00)', 'Shift C: Night (00:00-08:00)'];
    if (!validShifts.includes(newShift)) throw httpError(400, 'Invalid newShift.');

    const usernames = Array.isArray(body.usernames) ? body.usernames.map(u => String(u).toLowerCase()) : [];
    const department = body.department ? String(body.department).trim() : '';

    const epQuery = {};
    if (usernames.length) epQuery.username = { $in: usernames };
    else if (department) epQuery.department = department;
    else throw httpError(400, 'Provide usernames or department.');

    const profiles = await EmployeeProfile.find(epQuery);
    const affected = [];
    for (const p of profiles) {
        p.assignedShift = newShift;
        await p.save();
        if (p.username) {
            await HrEmployee.updateOne({ username: p.username }, { $set: { shift: newShift === 'Shift A: Morning (08:00-16:00)' ? 'Morning' : newShift === 'Shift B: Evening (16:00-00:00)' ? 'Evening' : 'Night' } });
        }
        affected.push(p.username || p.empCode);
        if (p.username) {
            try {
                await pushNotification({
                    type: 'LEAVE_DECISION',
                    title: `Shift Rotated - ${newShift}`,
                    message: `Your assigned shift has been changed to ${newShift} by ${req.user.username}.`,
                    right: null,
                    dept: p.department,
                    sourceModule: 'hr',
                    refType: 'employee-profile',
                    refId: p.empCode,
                    raisedBy: req.user.username,
                    company: p.company
                });
            } catch (e) { /* non-blocking */ }
        }
    }
    await writeAudit(req, 'SHIFT_ROTATE', 'employee-profile', affected.join(','), { newShift, count: affected.length });
    res.json({ rotated: affected.length, affected });
}));

// GET all employee profiles (scoped)
router.get('/', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    const data = await EmployeeProfile.find(q).sort({ empCode: 1 }).lean();
    const canSee = canSeeSalary(req.user);
    res.json({ data: data.map((d) => (canSee ? d : redactSalary(d))) });
}));

// Salary is payroll data - readable only by hr_head / payroll_approve /
// employee_manage / finance (or SUPERADMIN). Everyone else gets it redacted.
const SALARY_FIELDS = ['basicSalary', 'houseRentAllowance', 'medicalAllowance', 'conveyanceAllowance', 'nightShiftAllowance', 'overtimeHourlyRate'];
function canSeeSalary(user) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return ['hr_head', 'payroll_approve', 'payroll_generate', 'employee_manage', 'finance', 'finance_head'].some(k => rights.includes(k));
}
function redactSalary(doc) {
    const out = Object.assign({}, doc);
    for (const f of SALARY_FIELDS) delete out[f];
    return out;
}

// GET expiring CNICs (within 30 days or expired)
router.get('/expiring', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    const all = await EmployeeProfile.find(q).lean();
    const expiring = all.filter(e => {
        const d = daysUntil(e.cnicExpiryDate);
        return d !== null && d <= 30;
    });
    res.json({ data: expiring });
}));

// POST create
router.post('/', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const profile = await new EmployeeProfile(applyScope({
        userId: body.userId || null,
        username: body.username ? String(body.username).toLowerCase() : '',
        fullName: String(body.fullName || '').trim(),
        fatherName: String(body.fatherName || '').trim(),
        cnic: String(body.cnic || '').trim(),
        cnicExpiryDate: body.cnicExpiryDate ? new Date(body.cnicExpiryDate) : null,
        phone: String(body.phone || '').trim(),
        emergencyContact: String(body.emergencyContact || '').trim(),
        department: String(body.department || '').trim(),
        designation: String(body.designation || '').trim(),
        employmentType: body.employmentType || 'Permanent',
        joiningDate: body.joiningDate ? new Date(body.joiningDate) : null,
        bankName: String(body.bankName || '').trim(),
        ibanOrAccount: String(body.ibanOrAccount || '').trim(),
        assignedShift: body.assignedShift || 'Shift A: Morning (08:00-16:00)',
        basicSalary: Number(body.basicSalary) || 0,
        houseRentAllowance: Number(body.houseRentAllowance) || 0,
        medicalAllowance: Number(body.medicalAllowance) || 0,
        conveyanceAllowance: Number(body.conveyanceAllowance) || 0,
        nightShiftAllowance: (body.nightShiftAllowance !== undefined) ? Number(body.nightShiftAllowance) : 3000,
        overtimeHourlyRate: Number(body.overtimeHourlyRate) || 0,
        leaveBalances: {
            casual: Number(body.leaveBalances?.casual) || 12,
            sick: Number(body.leaveBalances?.sick) || 10,
            annual: Number(body.leaveBalances?.annual) || 14
        },
        status: body.status || 'Active'
    }, req)).save();

    const d = daysUntil(profile.cnicExpiryDate);
    if (d !== null && d <= 30) {
        try {
            await pushNotification({
                type: 'LEAVE_REQUEST',
                title: `CNIC Expiry Alert - ${profile.fullName}`,
                message: `Employee ${profile.fullName} (${profile.empCode}) CNIC expires on ${profile.cnicExpiryDate.toISOString().slice(0, 10)} (${d <= 0 ? 'EXPIRED' : d + ' days left'}). Renew immediately.`,
                right: 'hr',
                sourceModule: 'hr',
                refType: 'employee-profile',
                refId: profile.empCode,
                raisedBy: req.user.username,
                company: profile.company
            });
        } catch (e) {
            console.warn('[HR] CNIC alert failed:', e.message);
        }
    }

    await writeAudit(req, 'CREATE', 'employee-profile', profile.empCode, { fullName: profile.fullName, department: profile.department });
    res.status(201).json(profile.toObject());
}));

// PUT update
router.put('/:id', asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const profile = await EmployeeProfile.findOne({ $or: [{ empCode: id }, { _id: mongoose.isValidObjectId(id) ? id : null }] });
    if (!profile) return res.status(404).json({ message: 'Employee profile not found.' });

    const body = req.body || {};
    const updates = {};
    const fields = ['fullName', 'fatherName', 'cnic', 'phone', 'emergencyContact', 'department', 'designation', 'employmentType', 'bankName', 'ibanOrAccount', 'assignedShift', 'basicSalary', 'houseRentAllowance', 'medicalAllowance', 'conveyanceAllowance', 'nightShiftAllowance', 'overtimeHourlyRate', 'status', 'username'];
    for (const f of fields) {
        if (body[f] !== undefined) updates[f] = body[f];
    }
    if (body.cnicExpiryDate !== undefined) updates.cnicExpiryDate = body.cnicExpiryDate ? new Date(body.cnicExpiryDate) : null;
    if (body.joiningDate !== undefined) updates.joiningDate = body.joiningDate ? new Date(body.joiningDate) : null;
    if (body.leaveBalances) updates.leaveBalances = body.leaveBalances;
    if (body.userId !== undefined) updates.userId = body.userId || null;

    Object.assign(profile, updates);
    await profile.save();

    const d = daysUntil(profile.cnicExpiryDate);
    if (d !== null && d <= 30) {
        try {
            await pushNotification({
                type: 'LEAVE_REQUEST',
                title: `CNIC Expiry Alert - ${profile.fullName}`,
                message: `Employee ${profile.fullName} (${profile.empCode}) CNIC expires on ${profile.cnicExpiryDate.toISOString().slice(0, 10)} (${d <= 0 ? 'EXPIRED' : d + ' days left'}). Renew immediately.`,
                right: 'hr',
                sourceModule: 'hr',
                refType: 'employee-profile',
                refId: profile.empCode,
                raisedBy: req.user.username,
                company: profile.company
            });
        } catch (e) { console.warn('[HR] CNIC alert failed:', e.message); }
    }

    await writeAudit(req, 'UPDATE', 'employee-profile', profile.empCode, updates);
    res.json(profile.toObject());
}));

module.exports = router;