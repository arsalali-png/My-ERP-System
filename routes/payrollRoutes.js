/**
 * HR -> FINANCE automated payroll.
 *
 *   POST /api/v1/hr/payroll  - 'hr' right: process a salary period
 *   GET  /api/v1/hr/payroll  - 'hr' or 'accounts' right: list processed runs
 *
 * POST runs ONE atomic transaction that:
 *   1. snapshots every active employee's base/tax/net (server-side maths -
 *      the old client-side 10% tax calc was display-only and is now corrected)
 *   2. reads the month's Attendance + LeaveRequest (portal-account based,
 *      joined to the roster through HrEmployee.username) and costs:
 *        - DEDUCTIONS: unpaid absents + approved-UNPAID leave + half of each
 *          half-day, at base/daysInMonth per lost day
 *        - OVERTIME PAY: overtimeHours from the punch clock at 1.5x straight
 *          time (base / daysInMonth / 8) - added to net, never deducted
 *   3. creates a PayrollRun document
 *   4. books the payment voucher invoice into Finance (source: 'payroll',
 *      client "Payroll - <period>", amount = total net AFTER attendance maths)
 *   5. alerts the accounts department that a salary payment is pending
 *
 * HR and Finance can therefore never record a payroll the other one lost.
 */
const express = require('express');

const HrEmployee = require('../models/HrEmployee');
const PayrollRun = require('../models/PayrollRun');
const Invoice = require('../models/Invoice');
const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { asyncHandler, genRef, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const payrollRules = {
    period: { required: true, type: 'string', maxLength: 7, pattern: /^\d{4}-\d{2}$/, default: '' }
};

const OVERTIME_MULTIPLIER = 1.5;   // 1.5x straight time for hours beyond 8/day
const STANDARD_DAY_HOURS = 8;

/**
 * Monthly attendance figures for `period` ('YYYY-MM'), computed inside the SAME
 * transaction that books the run. Employees are joined to the portal-based
 * Attendance + LeaveRequest collections through HrEmployee.username (the
 * roster's portal-account link; set from the HR employee editor).
 *
 *   costedDays = absentDays + unpaidLeaveDays(overlap with this month) + 0.5 x halfDays
 *   deduction  = costedDays x base / daysInMonth
 *   overtime   = monthly overtimeHours x (base / daysInMonth / 8) x 1.5
 */
async function computeAttendanceSummary(employees, period, scope, session) {
    const monthStart = `${period}-01`;
    const daysInMonth = new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate();
    const monthEnd = `${period}-${String(daysInMonth).padStart(2, '0')}`;

    const perEmployee = {};
    for (const emp of employees) {
        perEmployee[emp._id] = {
            presentDays: 0, lateDays: 0, halfDays: 0, absentDays: 0,
            approvedLeaveDays: 0, unpaidLeaveDays: 0,
            overtimeHours: 0, workingHours: 0
        };
    }

    // Roster -> portal-account join: only employees whose record carries a
    // username can have punched attendance.
    const empByUsername = new Map();
    for (const emp of employees) {
        const link = String(emp.username || '').toLowerCase().trim();
        if (link) empByUsername.set(link, emp._id);
    }
    if (!empByUsername.size) return perEmployee;

    const usernames = [...empByUsername.keys()];

    const attendance = await Attendance.find({
        username: { $in: usernames },
        date: { $gte: monthStart, $lte: monthEnd },
        ...scope
    }).session(session);

    for (const row of attendance) {
        const empId = empByUsername.get(row.username);
        const bucket = empId ? perEmployee[empId] : null;
        if (!bucket) continue;
        if (row.status === 'Present') bucket.presentDays += 1;
        else if (row.status === 'Late') bucket.lateDays += 1;
        else if (row.status === 'Half-Day') bucket.halfDays += 1;
        else if (row.status === 'Absent') bucket.absentDays += 1;
        else if (row.status === 'On-Leave') bucket.approvedLeaveDays += 1;
        bucket.overtimeHours = Math.round((bucket.overtimeHours + (row.overtimeHours || 0)) * 100) / 100;
        bucket.workingHours = Math.round((bucket.workingHours + (row.workingHours || 0)) * 100) / 100;
    }

    // Approved-UNPAID leave costs the OVERLAP with this month only (a request
    // spanning two months is deducted in both, each for its own days).
    const unpaidLeaves = await LeaveRequest.find({
        username: { $in: usernames },
        status: 'Approved',
        unpaid: true,
        fromDate: { $lte: monthEnd },
        toDate: { $gte: monthStart },
        ...scope
    }).session(session);

    for (const leave of unpaidLeaves) {
        const from = leave.fromDate > monthStart ? leave.fromDate : monthStart;
        const to = leave.toDate < monthEnd ? leave.toDate : monthEnd;
        if (to < from) continue;
        const overlap = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / (24 * 3600 * 1000)) + 1;
        const empId = empByUsername.get(leave.username);
        const bucket = empId ? perEmployee[empId] : null;
        if (bucket) bucket.unpaidLeaveDays += overlap;
    }

    return perEmployee;
}

const readRouter = express.Router();
readRouter.use(authenticate);

// Payroll records are financial: readable by hr OR accounts, never store/gate.
readRouter.get('/', requireAnyRight('hr', 'accounts'), asyncHandler(async (req, res) => {
    const runs = await PayrollRun.find(scopeFilter(req)).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ data: runs });
}));

const router = express.Router();
router.use(authenticate);

// Processing payroll is an HR action - the payment voucher flows to Finance
// automatically inside the transaction, so HR staff do not need the accounts
// right to run their own month.
router.post('/', requireRight('hr'), validate(payrollRules), asyncHandler(async (req, res) => {
    const period = String((req.body || {}).period || '').trim();

    const committed = await atomicOrRespond(req, res, async (session) => {
        // One payroll per period per tenant - booking it twice would double the
        // salary expense. The duplicate check uses the SAME company value the
        // run itself will be stamped with, so the check can never miss a run.
        const runCompany = req.user.role === 'SUPERADMIN' ? null : req.user.company;
        const existing = await PayrollRun.findOne({ period, company: runCompany }).session(session);
        if (existing) {
            const err = new Error(`Payroll for period ${period} has already been processed (run ${existing.id}, voucher ${existing.invoiceId || 'n/a'}).`);
            err.status = 409;
            throw err;
        }

        const employees = await HrEmployee.find(scopeFilter(req)).session(session);
        if (!employees.length) {
            const err = new Error('No employee records found - add staff before running payroll.');
            err.status = 400;
            throw err;
        }

        // Server-side salary maths (tax rate kept in ONE place: PAYROLL_TAX_RATE).
        const PAYROLL_TAX_RATE = 0.10;
        const daysInMonth = new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate();

        // Attendance + leave figures feed the deductions AND the overtime pay -
        // the reason a payroll run must be told WHICH month ("2026-11") it pays.
        const attendance = await computeAttendanceSummary(employees, period, scopeFilter(req), session);

        const lines = employees.map((emp) => {
            const base = Number(emp.base || 0);
            const tax = Number((base * PAYROLL_TAX_RATE).toFixed(2));
            const bucket = attendance[emp._id] || {
                presentDays: 0, lateDays: 0, halfDays: 0, absentDays: 0,
                approvedLeaveDays: 0, unpaidLeaveDays: 0, overtimeHours: 0, workingHours: 0
            };

            // DEDUCTIONS: unpaid absents + approved-unpaid leave + half-days
            // (Late and paid On-Leave days are tracked, not costed).
            const costedDays = bucket.absentDays + bucket.unpaidLeaveDays + 0.5 * bucket.halfDays;
            const deductions = Number((base / daysInMonth * costedDays).toFixed(2));

            // OVERTIME PAY: monthly punch-clock overtime at 1.5x straight time.
            const hourlyRate = base / daysInMonth / STANDARD_DAY_HOURS;
            const overtimePay = Number((bucket.overtimeHours * hourlyRate * OVERTIME_MULTIPLIER).toFixed(2));

            return {
                employeeId: emp._id,
                username: emp.username || '',
                name: emp.name,
                role: emp.role,
                shift: emp.shift || 'General',
                base,
                tax,
                presentDays: bucket.presentDays,
                lateDays: bucket.lateDays,
                approvedLeaveDays: bucket.approvedLeaveDays,
                absentDays: bucket.absentDays,
                unpaidLeaveDays: bucket.unpaidLeaveDays,
                halfDays: bucket.halfDays,
                overtimeHours: bucket.overtimeHours,
                overtimePay,
                deductions,
                net: Number(Math.max(0, base - tax - deductions + overtimePay).toFixed(2))
            };
        });

        const totalBase = lines.reduce((sum, l) => sum + l.base, 0);
        const totalTax = lines.reduce((sum, l) => sum + l.tax, 0);
        const totalDeductions = Number(lines.reduce((sum, l) => sum + l.deductions, 0).toFixed(2));
        const totalOvertimePay = Number(lines.reduce((sum, l) => sum + l.overtimePay, 0).toFixed(2));
        const totalNet = Number(lines.reduce((sum, l) => sum + l.net, 0).toFixed(2));

        // 1 + 2. Payroll run with its frozen employee snapshot.
        const run = new PayrollRun({
            id: genRef('PAY'),
            period,
            runBy: req.user.username,
            employees: lines,
            totalBase: Number(totalBase.toFixed(2)),
            totalTax: Number(totalTax.toFixed(2)),
            totalDeductions,
            totalOvertimePay,
            totalNet,
            employeeCount: lines.length
        });
        run.company = runCompany;

        // 3. Finance payment voucher - Finance now owes the salary bill.
        const deductedCount = lines.filter((l) => l.deductions > 0).length;
        const overtimeCount = lines.filter((l) => l.overtimePay > 0).length;
        const invoice = new Invoice({
            id: genRef('INV'),
            client: `Payroll - ${period}`,
            amount: totalNet,
            desc: `Automatic salary payment voucher for ${period} (${lines.length} employees, run ${run.id}, gross ${totalBase}, tax deducted ${totalTax}, absence deductions ${totalDeductions}${deductedCount ? ` across ${deductedCount} employee(s)` : ''}, overtime pay ${totalOvertimePay}${overtimeCount ? ` across ${overtimeCount} employee(s)` : ''})`,
            status: 'Pending',
            source: 'payroll',
            sourceId: run.id
        });
        invoice.company = runCompany;

        run.invoiceId = invoice.id;

        await invoice.save({ session });   // voucher validated first
        await run.save({ session });

        // 4. Accounts alert - the finance dashboard shows the payable instantly.
        await pushNotification({
            type: 'PAYROLL_PAYABLE',
            title: `Salary payment pending - ${invoice.id}`,
            message: `HR processed payroll for ${period}: ${lines.length} employees, gross PKR ${totalBase}, tax PKR ${totalTax}, absence deductions PKR ${totalDeductions}, overtime pay PKR ${totalOvertimePay}, net PKR ${totalNet}. Payment voucher ${invoice.id} awaits settlement.`,
            right: 'accounts',
            sourceModule: 'hr',
            refType: 'invoice',
            refId: invoice.id,
            raisedBy: req.user.username,
            company: run.company
        }, session);

        return { run: run.toObject(), invoice: invoice.toObject() };
    }, 'PAYROLL');

    if (!committed) return;

    await writeAudit(req, 'PROCESS', 'payroll', committed.run.id, {
        period: committed.run.period,
        employees: committed.run.employeeCount,
        gross: committed.run.totalBase,
        tax: committed.run.totalTax,
        deductions: committed.run.totalDeductions,
        net: committed.run.totalNet,
        invoice: committed.invoice.id
    });

    res.status(201).json(committed);
}));

// ---------------------------------------------------------------------------
// Part 3: Monthly Payroll Generator, HR Approval, Finance Disbursement, Pay Slips
// ---------------------------------------------------------------------------
const EmployeeLoan = require('../models/EmployeeLoan');
const EmployeeProfile = require('../models/EmployeeProfile');

function daysInMonth(period) {
    return new Date(Number(period.slice(0, 4)), Number(period.slice(5, 7)), 0).getDate();
}

// POST /generate - generate a Draft payroll run for a period
readRouter.post('/generate', requireRight('hr'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const period = String(body.period || '').trim();
    if (!/^\d{4}-\d{2}$/.test(period)) throw httpError(400, 'period must be YYYY-MM.');
    const scope = scopeFilter(req);
    const employees = await HrEmployee.find(scope).lean();
    if (!employees.length) throw httpError(400, 'No employees found.');

    const monthStart = `${period}-01`;
    const dim = daysInMonth(period);
    const monthEnd = `${period}-${String(dim).padStart(2, '0')}`;

    // attendance summary per employee (portal-based)
    const attendance = await Attendance.find({ date: { $gte: monthStart, $lte: monthEnd } }).lean();
    const leaves = await LeaveRequest.find({ status: 'Approved', fromDate: { $lte: monthEnd }, toDate: { $gte: monthStart } }).lean();

    // active loans per employee
    const loans = await EmployeeLoan.find({ status: 'Active' }).lean();
    const loanByEmp = new Map();
    for (const l of loans) {
        if (!loanByEmp.has(l.empCode)) loanByEmp.set(l.empCode, []);
        loanByEmp.get(l.empCode).push(l);
    }

    const lines = [];
    let totalNet = 0, totalDed = 0, totalOt = 0;
    for (const emp of employees) {
        const base = Number(emp.base) || 0;
        const tax = Number(emp.tax) || Math.round(base * 0.10);
        const dailyRate = dim > 0 ? base / dim : 0;
        // attendance
        const attRows = attendance.filter(a => String(a.username).toLowerCase() === String(emp.username || '').toLowerCase());
        let presentDays = 0, lateCount = 0, halfDays = 0, absentDays = 0, overtimeHours = 0, paidLeaves = 0;
        for (const a of attRows) {
            if (a.status === 'Present') presentDays += 1;
            else if (a.status === 'Late') { presentDays += 1; lateCount += 1; }
            else if (a.status === 'Half-Day') { halfDays += 1; presentDays += 0.5; }
            else if (a.status === 'Absent') absentDays += 1;
            else if (a.status === 'On-Leave') paidLeaves += 1;
            overtimeHours += Number(a.overtimeHours) || 0;
        }
        // unpaid LWP from approved leaves
        let unpaidLWP = 0;
        const empLeaves = leaves.filter(l => String(l.username).toLowerCase() === String(emp.username || '').toLowerCase() && l.unpaid);
        for (const l of empLeaves) {
            const from = l.fromDate > monthStart ? l.fromDate : monthStart;
            const to = l.toDate < monthEnd ? l.toDate : monthEnd;
            // simple day count
            const d1 = new Date(from); const d2 = new Date(to);
            const overlap = Math.max(0, Math.round((d2 - d1) / (1000 * 60 * 60 * 24)) + 1);
            unpaidLWP += overlap;
        }
        // night allowance
        const isNight = (emp.shift === 'Night') || (emp.shift === 'Night Shift');
        const nightAllowancePKR = isNight ? 3000 : 0;
        // overtime pay
        const overtimePayPKR = Math.round(overtimeHours * (base / dim / 8) * 1.5);
        // late penalty: floor(lateCount/3) * 0.5 * dailyRate
        const latePenaltyDeductionPKR = Math.floor(lateCount / 3) * 0.5 * dailyRate;
        // absent + LWP deduction
        const absentAndLWPDeductionPKR = (absentDays + unpaidLWP + 0.5 * halfDays) * dailyRate;
        // basic + allowances
        const basicAndAllowancesPKR = base + (Number(emp.houseRentAllowance) || 0) + (Number(emp.medicalAllowance) || 0) + (Number(emp.conveyanceAllowance) || 0) + nightAllowancePKR;
        // loan installment
        let loanInstallmentDeductedPKR = 0;
        const empLoans = loanByEmp.get(emp.empCode || '') || [];
        for (const l of empLoans) {
            loanInstallmentDeductedPKR += Number(l.monthlyInstallmentPKR || l.monthlyInstallment) || 0;
        }
        const eobiAndTaxPKR = tax;
        const grossEarningsPKR = basicAndAllowancesPKR + overtimePayPKR;
        const totalDeductionsPKR = absentAndLWPDeductionPKR + latePenaltyDeductionPKR + loanInstallmentDeductedPKR + eobiAndTaxPKR;
        const netPayableSalaryPKR = grossEarningsPKR - totalDeductionsPKR;

        lines.push({
            employeeId: emp._id,
            empCode: emp.empCode || '',
            department: emp.department || emp.dept || '',
            username: emp.username || '',
            name: emp.name || emp.fullName || '',
            role: emp.role || '',
            designation: emp.designation || emp.role || '',
            shift: emp.shift || '',
            base,
            tax,
            presentDays,
            paidLeaves,
            unpaidLWP,
            absentDays,
            lateCount,
            overtimeHours,
            overtimePay: overtimePayPKR,
            overtimePayPKR,
            basicAndAllowancesPKR,
            nightAllowancePKR,
            grossEarnings: grossEarningsPKR,
            grossEarningsPKR,
            absentAndLWPDeductionPKR,
            latePenaltyDeductionPKR,
            loanInstallmentDeductedPKR,
            eobiAndTaxPKR,
            totalDeductions: totalDeductionsPKR,
            totalDeductionsPKR,
            net: netPayableSalaryPKR,
            netPayableSalaryPKR,
            unpaidAbsents: absentDays,
            lateDays: lateCount,
            approvedLeaveDays: paidLeaves,
            unpaidLeaveDays: unpaidLWP,
            halfDays,
            workingHours: 0,
            deductions: totalDeductionsPKR,
            overtimePayLegacy: overtimePayPKR,
            grossEarningsLegacy: grossEarningsPKR
        });
        totalNet += netPayableSalaryPKR;
        totalDed += totalDeductionsPKR;
        totalOt += overtimePayPKR;
    }

    const id = `PAY-${period}`;
    const run = await new PayrollRun({
        id,
        payrollId: id,
        period,
        monthYear: period,
        status: 'Draft',
        generatedBy: req.user.username,
        runBy: req.user.username,
        employees: lines,
        employeeCount: lines.length,
        totalBase: lines.reduce((s, l) => s + l.base, 0),
        totalTax: lines.reduce((s, l) => s + l.tax, 0),
        totalDeductions: totalDed,
        totalDeductionsPKR: totalDed,
        totalOvertimePay: totalOt,
        totalNet: totalNet,
        netPayableSalary: totalNet,
        netPayableSalaryPKR: totalNet,
        company: (req.user && req.user.company) || null
    }).save();

    await writeAudit(req, 'GENERATE', 'payroll-run', run.id, { period, count: lines.length });
    res.status(201).json(run.toObject());
}));

// PUT /runs/:id/approve-hr
readRouter.put('/runs/:id/approve-hr', requireAnyRight('hr_head', 'payroll_approve'), asyncHandler(async (req, res) => {
    const run = await PayrollRun.findOne({ $or: [{ id: req.params.id }, { payrollId: req.params.id }] });
    if (!run) return res.status(404).json({ message: 'Payroll run not found.' });
    if (run.status !== 'Draft') return res.status(409).json({ message: `Run is ${run.status}.` });
    run.status = 'Approved_By_HR_Head';
    run.approvedBy = req.user.username;
    // deduct loan installments
    for (const line of (run.employees || [])) {
        if (line.loanInstallmentDeductedPKR > 0 && line.empCode) {
            const loans = await EmployeeLoan.find({ empCode: line.empCode, status: 'Active' });
            for (const l of loans) {
                const inst = Number(l.monthlyInstallmentPKR || l.monthlyInstallment) || 0;
                l.remainingBalancePKR = Math.max(0, (Number(l.remainingBalancePKR) || 0) - inst);
                l.remainingBalance = l.remainingBalancePKR;
                if (l.remainingBalancePKR <= 0) { l.remainingBalancePKR = 0; l.remainingBalance = 0; l.status = 'Completed'; }
                await l.save();
            }
        }
    }
    await run.save();
    // push to finance
    await pushNotification({
        type: 'PAYROLL_PAYABLE',
        title: `Payroll Approved - ${run.period}`,
        message: `${req.user.username} approved payroll for ${run.period} (${run.employeeCount} employees, PKR ${run.netPayableSalaryPKR}). Disburse in Finance.`,
        right: 'accounts',
        sourceModule: 'hr',
        refType: 'payroll-run',
        refId: run.id,
        raisedBy: req.user.username,
        company: run.company
    });
    await writeAudit(req, 'APPROVE', 'payroll-run', run.id, { approvedBy: req.user.username });
    res.json(run.toObject());
}));

// PUT /runs/:id/disburse
readRouter.put('/runs/:id/disburse', requireAnyRight('accounts', 'hr'), asyncHandler(async (req, res) => {
    const run = await PayrollRun.findOne({ $or: [{ id: req.params.id }, { payrollId: req.params.id }] });
    if (!run) return res.status(404).json({ message: 'Payroll run not found.' });
    if (run.status !== 'Approved_By_HR_Head') return res.status(409).json({ message: `Run is ${run.status}.` });
    run.status = 'Disbursed_By_Finance';
    run.disbursedBy = req.user.username;
    await run.save();
    await writeAudit(req, 'DISBURSE', 'payroll-run', run.id, { disbursedBy: req.user.username });
    res.json(run.toObject());
}));

// GET /runs
readRouter.get('/runs', requireAnyRight('hr', 'accounts'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    const data = await PayrollRun.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// GET /runs/:id
readRouter.get('/runs/:id', requireAnyRight('hr', 'accounts'), asyncHandler(async (req, res) => {
    const run = await PayrollRun.findOne({ $or: [{ id: req.params.id }, { payrollId: req.params.id }] }).lean();
    if (!run) return res.status(404).json({ message: 'Payroll run not found.' });
    res.json(run);
}));

// GET /my-payslips
readRouter.get('/my-payslips', asyncHandler(async (req, res) => {
    const username = String(req.user.username || '').toLowerCase();
    const runs = await PayrollRun.find({ status: { $in: ['Approved_By_HR_Head', 'Disbursed_By_Finance'] } }).sort({ createdAt: -1 }).lean();
    const slips = [];
    for (const r of runs) {
        const line = (r.employees || []).find(e => String(e.username || '').toLowerCase() === username);
        if (line) slips.push({ run: r, line });
    }
    res.json({ data: slips });
}));

module.exports = { readRouter, router };
