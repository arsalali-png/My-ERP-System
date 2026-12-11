/**
 * HR employees: salary records, shift assignment and paid-leave pools.
 *   GET  /api/v1/hr/employees  - requires the 'hr' right
 *   POST /api/v1/hr/employees  - requires the 'hr' right
 *   PUT  /api/v1/hr/employees/:id - requires the 'hr' right
 *
 * Base salary, tax and net pay are payroll data, so they are read-restricted -
 * not just write-restricted. A normal store or gate user cannot enumerate the
 * payroll even though the HR tab is hidden for them in the UI.
 *
 * NOTE: the client computes base/tax/net before posting. That arithmetic is
 * display-only; the payroll route recalculates server-side.
 */
const express = require('express');

const HrEmployee = require('../models/HrEmployee');
const { authenticate, requireRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, isValidObjectId } = require('../utils/helpers');

const EMPLOYEE_FIELDS = ['name', 'role', 'base', 'tax', 'net', 'shift', 'username'];

/** Field rules for an HR employee record. */
const employeeRules = {
    name: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    role: { type: 'string', maxLength: 120 },
    base: { required: true, type: 'number', min: 0, max: 1e12 },
    tax: { type: 'number', min: 0, max: 1e12, default: 0 },
    net: { type: 'number', min: 0, max: 1e12, default: 0 },
    shift: {
        type: 'string', maxLength: 10, default: 'General',
        enum: ['General', 'Morning', 'Evening', 'Night']
    },
    // Portal account link: the payroll engine joins the employee to their
    // Attendance / LeaveRequest rows through this username. Optional - staff
    // without portal access simply have no linked attendance data yet.
    username: { type: 'string', maxLength: 60, default: '' }
};

/**
 * The optional { annual, sick, casual } paid-leave pool. Not in employeeRules
 * (the validator handles scalars only) - extracted and clamped here so a
 * malformed body can never poison the payroll deduction maths.
 */
function sanitizeLeaveBalances(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const key of ['annual', 'sick', 'casual']) {
        const value = Number(raw[key]);
        // Only overwrite keys the client actually sent and could parse - a
        // partial update must not blank the untouched balances.
        if (Number.isFinite(value) && value >= 0) {
            out[key] = Math.min(Math.round(value * 100) / 100, 365);
        }
    }
    return Object.keys(out).length ? out : null;
}

const router = express.Router();
router.use(authenticate, requireRight('hr'));

router.get('/', asyncHandler(async (req, res) => {
    const rows = await HrEmployee.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    const canSee = canSeeSalary(req.user);
    res.json({ data: rows.map((d) => (canSee ? d : redactSalary(d))) });
}));

// base/tax/net are payroll data - readable only by salary-cleared users.
const SALARY_FIELDS = ['base', 'tax', 'net', 'houseRentAllowance', 'medicalAllowance', 'conveyanceAllowance'];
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

router.post('/', validate(employeeRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, EMPLOYEE_FIELDS);
    if (payload.username) payload.username = payload.username.toLowerCase();
    const balances = sanitizeLeaveBalances(req.body.leaveBalances);

    const created = await new HrEmployee(applyScope(payload, req)).save();
    if (balances) {
        created.leaveBalances = { ...created.leaveBalances, ...balances };
        await created.save();
    }
    await writeAudit(req, 'CREATE', 'hr-employee', created._id, { name: created.name, base: created.base });
    res.status(201).json(created);
}));

router.put('/:id', validate(employeeRules), asyncHandler(async (req, res) => {
    const employeeId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(employeeId)) {
        return res.status(400).json({ message: 'Malformed employee id.' });
    }

    const updates = pick(req.body, EMPLOYEE_FIELDS);
    if (updates.username) updates.username = updates.username.toLowerCase();
    // An inline edit (shift / leave balances) that does not touch the link
    // must not wipe an existing portal-account username.
    if (updates.username === '') delete updates.username;
    const balances = sanitizeLeaveBalances(req.body.leaveBalances);
    if (balances) updates.leaveBalances = balances;

    const updated = await HrEmployee.findOneAndUpdate(
        { _id: employeeId },
        { $set: updates },
        { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Employee "${employeeId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'hr-employee', employeeId, updates);
    res.json(updated);
}));

module.exports = router;
