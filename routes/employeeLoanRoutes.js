const express = require('express');
const mongoose = require('mongoose');

const EmployeeLoan = require('../models/EmployeeLoan');
const EmployeeProfile = require('../models/EmployeeProfile');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
// Self-service loan lookup must precede the HR gate so every authenticated
// user can read their own advances/balances without an 'hr' right.
router.get('/my', authenticate, asyncHandler(async (req, res) => {
    const username = String(req.user.username || '').toLowerCase();
    const profile = await EmployeeProfile.findOne({ username: { $in: [username, String(req.user.username || '')] } }).lean();
    const empCode = profile ? String(profile.empCode || '') : '';
    const data = await EmployeeLoan.find(empCode
        ? { empCode, status: { $in: ['Pending_HR_Head', 'Active'] } }
        : { username: { $in: [username, String(req.user.username || '')] }, status: { $in: ['Pending_HR_Head', 'Active'] } })
        .sort({ createdAt: -1 }).lean();
    res.json({ data });
}));
router.use(authenticate, requireRight('hr'));

router.get('/', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    const data = await EmployeeLoan.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const profile = body.empCode ? await EmployeeProfile.findOne({ empCode: body.empCode }).lean() : null;
    const loan = await new EmployeeLoan(applyScope({
        empCode: String(body.empCode || '').trim(),
        employeeName: body.employeeName || (profile ? profile.fullName : ''),
        department: body.department || (profile ? profile.department : ''),
        type: body.type || 'Salary Advance (Peshgi)',
        totalAmountPKR: Number(body.totalAmountPKR || body.totalAmount) || 0,
        monthlyInstallmentPKR: Number(body.monthlyInstallmentPKR || body.monthlyInstallment) || 0,
        remainingBalancePKR: Number(body.totalAmountPKR || body.totalAmount) || 0,
        totalAmount: Number(body.totalAmountPKR || body.totalAmount) || 0,
        monthlyInstallment: Number(body.monthlyInstallmentPKR || body.monthlyInstallment) || 0,
        remainingBalance: Number(body.totalAmountPKR || body.totalAmount) || 0,
        requestedBy: req.user.username,
        username: (profile && profile.username) || req.user.username,
        datePKT: body.datePKT ? new Date(body.datePKT) : new Date(),
        status: 'Pending_HR_Head'
    }, req)).save();

    await writeAudit(req, 'CREATE', 'employee-loan', loan.loanId, { empCode: loan.empCode, amount: loan.totalAmountPKR });
    res.status(201).json(loan.toObject());
}));

router.put('/:id/approve', requireAnyRight('hr_head', 'payroll_approve'), asyncHandler(async (req, res) => {
    const loan = await EmployeeLoan.findOne({ loanId: req.params.id });
    if (!loan) return res.status(404).json({ message: 'Loan not found.' });
    if (loan.status !== 'Pending_HR_Head') return res.status(409).json({ message: `Loan is ${loan.status}.` });
    loan.status = 'Active';
    loan.approvedBy = req.user.username;
    await loan.save();
    await writeAudit(req, 'APPROVE', 'employee-loan', loan.loanId, { approvedBy: req.user.username });
    res.json(loan.toObject());
}));

router.put('/:id/reject', requireAnyRight('hr_head', 'payroll_approve'), asyncHandler(async (req, res) => {
    const loan = await EmployeeLoan.findOne({ loanId: req.params.id });
    if (!loan) return res.status(404).json({ message: 'Loan not found.' });
    if (loan.status !== 'Pending_HR_Head') return res.status(409).json({ message: `Loan is ${loan.status}.` });
    loan.status = 'Rejected';
    loan.approvedBy = req.user.username;
    await loan.save();
    await writeAudit(req, 'REJECT', 'employee-loan', loan.loanId, { rejectedBy: req.user.username });
    res.json(loan.toObject());
}));

module.exports = router;