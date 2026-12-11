const express = require('express');

const DisciplinaryRecord = require('../models/DisciplinaryRecord');
const EmployeeProfile = require('../models/EmployeeProfile');
const EmployeeLoan = require('../models/EmployeeLoan');
const User = require('../models/User').User;
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

// GET / - list disciplinary records (warnings + exit clearances)
router.get('/', requireRight('hr'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    const data = await DisciplinaryRecord.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// GET /exit-clearances/pending - open exit clearances awaiting store clearance
router.get('/exit-clearances/pending', requireAnyRight('hr', 'inventory'), asyncHandler(async (req, res) => {
    const q = { ...scopeFilter(req), type: 'Exit Clearance', status: 'Open_Pending_Clearance' };
    const data = await DisciplinaryRecord.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// POST / - issue a disciplinary warning, or initiate an Employee Exit Clearance
router.post('/', requireRight('hr'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const type = String(body.type || 'Verbal Warning');
    const record = await new DisciplinaryRecord(applyScope({
        empCode: String(body.empCode || '').trim(),
        employeeName: body.employeeName || '',
        department: body.department || '',
        type,
        reasonAndRemarks: String(body.reasonAndRemarks || ''),
        storeAssetsCleared: type === 'Exit Clearance' ? false : Boolean(body.storeAssetsCleared),
        storeClearedBy: String(body.storeClearedBy || ''),
        loanBalanceCleared: false,
        finalSettlementPKR: Number(body.finalSettlementPKR) || 0,
        issuedBy: req.user.username,
        approvedBy: '',
        status: 'Open_Pending_Clearance'
    }, req)).save();

    if (type !== 'Exit Clearance') {
        // Warning flow: flag the employee profile + notify employee + dept head.
        const profile = await EmployeeProfile.findOne({ empCode: record.empCode }).lean();
        if (profile) {
            await EmployeeProfile.updateOne({ empCode: record.empCode }, { status: 'Warning_Issued' });
        }
        if (profile && profile.username) {
            await pushNotification({
                type: 'DISCIPLINARY_WARNING',
                title: `${type} - ${record.recordId}`,
                message: `${req.user.username} issued a ${type} to ${profile.fullName || record.employeeName} (${record.empCode}). ${String(body.reasonAndRemarks || '').slice(0, 200)}`,
                right: null,
                dept: profile.department,
                sourceModule: 'hr',
                refType: 'disciplinary',
                refId: record.recordId,
                raisedBy: req.user.username,
                company: profile.company
            });
        }
    } else {
        // Exit clearance initiation -> alert the Store Manager (ali).
        await pushNotification({
            type: 'EXIT_CLEARANCE',
            title: `Exit Clearance Initiated - ${record.recordId}`,
            message: `HR initiated exit clearance for ${record.employeeName || record.empCode} (${record.empCode}). Store asset return + loan settlement pending final approval.`,
            right: 'inventory',
            sourceModule: 'hr',
            refType: 'disciplinary',
            refId: record.recordId,
            raisedBy: req.user.username,
            company: record.company
        });
    }

    await writeAudit(req, type === 'Exit Clearance' ? 'EXIT_INITIATE' : 'WARNING_ISSUE', 'disciplinary', record.recordId, { type, empCode: record.empCode });
    res.status(201).json(record.toObject());
}));

// PUT /:id/store-clear - Store Manager (ali) confirms tool/PPE/key return
router.put('/:id/store-clear', requireAnyRight('hr', 'inventory'), asyncHandler(async (req, res) => {
    const record = await DisciplinaryRecord.findOne({ recordId: req.params.id });
    if (!record) return res.status(404).json({ message: 'Disciplinary record not found.' });
    if (record.status !== 'Open_Pending_Clearance') return res.status(409).json({ message: `Record is ${record.status}.` });
    record.storeAssetsCleared = true;
    record.storeClearedBy = req.user.username;
    await record.save();
    await pushNotification({
        type: 'STORE_CLEARANCE',
        title: `Store Clearance Confirmed - ${record.recordId}`,
        message: `${req.user.username} confirmed all company tools/PPE/keys returned for ${record.employeeName || record.empCode} (${record.empCode}).`,
        right: 'hr',
        sourceModule: 'store',
        refType: 'disciplinary',
        refId: record.recordId,
        raisedBy: req.user.username,
        company: record.company
    });
    await writeAudit(req, 'STORE_CLEAR', 'disciplinary', record.recordId, { by: req.user.username });
    res.json(record.toObject());
}));

// PUT /:id/finalize - HR finalizes exit clearance -> loan settlement + login deactivation
router.put('/:id/finalize', requireRight('hr'), asyncHandler(async (req, res) => {
    const record = await DisciplinaryRecord.findOne({ recordId: req.params.id });
    if (!record) return res.status(404).json({ message: 'Disciplinary record not found.' });
    if (record.status !== 'Open_Pending_Clearance') return res.status(409).json({ message: `Record is ${record.status}.` });
    if (!record.storeAssetsCleared) return res.status(409).json({ message: 'Store assets must be cleared before final exit clearance.' });

    // Bridge 2 - active loan guard: settle the loan or cover it via finalSettlementPKR.
    let settlement = Number(record.finalSettlementPKR) || 0;
    const loans = await EmployeeLoan.find({ empCode: record.empCode, status: 'Active' });
    for (const loan of loans) {
        const remaining = Number(loan.remainingBalancePKR || loan.remainingBalance) || 0;
        if (remaining > 0) {
            if (settlement <= 0) {
                return res.status(409).json({ message: `Employee still has active loan ${loan.loanId} with balance PKR ${remaining}.` });
            }
            const deduct = Math.min(settlement, remaining);
            loan.remainingBalancePKR = remaining - deduct;
            loan.remainingBalance = loan.remainingBalancePKR;
            if (loan.remainingBalancePKR <= 0) { loan.remainingBalancePKR = 0; loan.remainingBalance = 0; loan.status = 'Completed'; }
            await loan.save();
            settlement -= deduct;
        }
    }
    record.loanBalanceCleared = true;
    record.finalSettlementPKR = Number(record.finalSettlementPKR) || 0;
    record.status = 'Completed_Finalized';
    record.approvedBy = req.user.username;
    await record.save();

    // Bridge 3 - deactivate the employee's ERP login + mark the profile Exited.
    const profile = await EmployeeProfile.findOne({ empCode: record.empCode }).lean();
    const username = (profile && profile.username) || record.empCode;
    const user = await User.findOne({ username });
    if (user) { user.isActive = false; await user.save(); }
    if (profile) { await EmployeeProfile.updateOne({ empCode: record.empCode }, { status: 'Exited' }); }

    await writeAudit(req, 'FINALIZE_EXIT', 'disciplinary', record.recordId, { empCode: record.empCode, by: req.user.username });
    res.json(record.toObject());
}));

module.exports = router;
