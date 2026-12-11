/**
 * Finance & Accounts routes.
 *
 *   GET    /api/v1/finance/expenses        - list expenses (right: accounts)
 *   POST   /api/v1/finance/expenses        - create expense (right: accounts)
 *   PUT    /api/v1/finance/expenses/:id    - update expense (right: accounts)
 *   DELETE /api/v1/finance/expenses/:id    - delete expense (right: accounts)
 *   GET    /api/v1/finance/ledger          - bank ledger: revenue vs expenses vs net balance (right: accounts)
 *
 * All routes are protected by requireAnyRight('accounts') so that SUPERADMIN
 * and staff holding the 'accounts' right can manage them.
 */
const express = require('express');
const mongoose = require('mongoose');

const Expense = require('../models/Expense');
const Invoice = require('../models/Invoice');
const PayrollRun = require('../models/PayrollRun');
const LedgerAccount = require('../models/LedgerAccount');
const FinanceVoucher = require('../models/FinanceVoucher');
const ProductionBatch = require('../models/ProductionBatch');
const Customer = require('../models/Customer');
const CornToken = require('../models/CornToken');
const RateAgreement = require('../models/RateAgreement');
const CommodityRate = require('../models/CommodityRate');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { pushNotification } = require('../utils/notify');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { asyncHandler, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');

const EXPENSE_RULES = {
    title:   { required: true, type: 'string', minLength: 1, maxLength: 120 },
    amount:  { required: true, type: 'number', min: 0 },
    category: { required: true, type: 'string', enum: ['Utility', 'Rent', 'Marketing', 'Payroll', 'Other'] },
    date:    { required: true, type: 'string', maxLength: 10 },
    recordedBy: { type: 'string', maxLength: 120, default: '' }
};

const router = express.Router();
router.use(authenticate, requireAnyRight('accounts', 'finance'));

// ---------------------------------------------------------------------------
// EXPENSE CRUD
// ---------------------------------------------------------------------------

router.get('/expenses', asyncHandler(async (req, res) => {
    res.json({ data: await Expense.find(scopeFilter(req)).sort({ date: -1, createdAt: -1 }).lean() });
}));

router.post('/expenses', validate(EXPENSE_RULES), asyncHandler(async (req, res) => {
    const payload = {
        id: 'EXP-' + Math.floor(100000 + Math.random() * 900000),
        title: req.body.title,
        amount: req.body.amount,
        category: req.body.category,
        date: req.body.date,
        recordedBy: req.body.recordedBy || req.user.username,
        company: req.user.role === 'SUPERADMIN' ? null : req.user.company
    };

    const created = await new Expense(payload).save();
    await writeAudit(req, 'CREATE', 'finance-expense', created._id, {
        title: created.title,
        amount: created.amount,
        category: created.category
    });

    res.status(201).json(created);
}));

router.put('/expenses/:id', validate(EXPENSE_RULES), asyncHandler(async (req, res) => {
    const expenseId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(expenseId)) {
        return res.status(400).json({ message: 'Malformed expense id.' });
    }

    const updates = {
        title: req.body.title,
        amount: req.body.amount,
        category: req.body.category,
        date: req.body.date,
        recordedBy: req.body.recordedBy || req.user.username
    };

    const updated = await Expense.findOneAndUpdate(
        { _id: expenseId },
        { $set: updates },
        { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Expense "${expenseId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'finance-expense', expenseId, updates);
    res.json(updated);
}));

router.delete('/expenses/:id', asyncHandler(async (req, res) => {
    const expenseId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(expenseId)) {
        return res.status(400).json({ message: 'Malformed expense id.' });
    }

    const deleted = await Expense.findOneAndDelete({ _id: expenseId });
    if (!deleted) return res.status(404).json({ message: `Expense "${expenseId}" was not found.` });

    await writeAudit(req, 'DELETE', 'finance-expense', expenseId, { title: deleted.title });
    res.json({ deleted: true, id: expenseId });
}));

// ---------------------------------------------------------------------------
// BANK LEDGER - aggregation endpoint
// ---------------------------------------------------------------------------

/**
 * GET /api/v1/finance/ledger
 *
 * Returns a bank-ledger view:
 *   totalRevenue      - sum of all non-cancelled invoice amounts (incl. tax)
 *   totalExpenses     - sum of all expense amounts + all payroll run net totals
 *   netBalance        - totalRevenue - totalExpenses
 *   revenueBySource   - revenue grouped by invoice source
 *   expensesByCategory - expense amounts grouped by category
 *   recentExpenses    - last 10 expense entries
 */
router.get('/ledger', asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);

    // ── Revenue: all non-cancelled invoices, including tax ──────────────────
    const revenueAgg = await Invoice.aggregate([
        { $match: { ...scope, status: { $ne: 'Cancelled' } } },
        {
            $group: {
                _id: null,
                totalRevenue: { $sum: { $add: ['$amount', '$taxAmount'] } },
                count: { $sum: 1 }
            }
        }
    ]);

    const totalRevenue = revenueAgg.length ? revenueAgg[0].totalRevenue : 0;

    // Revenue by source
    const revenueBySource = await Invoice.aggregate([
        { $match: { ...scope, status: { $ne: 'Cancelled' } } },
        {
            $group: {
                _id: '$source',
                amount: { $sum: { $add: ['$amount', '$taxAmount'] } },
                count: { $sum: 1 }
            }
        },
        { $sort: { amount: -1 } }
    ]);

    // ── Expenses: standalone expense records ────────────────────────────────
    const expenseAgg = await Expense.aggregate([
        { $match: scope },
        {
            $group: {
                _id: null,
                totalExpenses: { $sum: '$amount' },
                count: { $sum: 1 }
            }
        }
    ]);

    const totalDirectExpenses = expenseAgg.length ? expenseAgg[0].totalExpenses : 0;

    // Expenses by category
    const expensesByCategory = await Expense.aggregate([
        { $match: scope },
        {
            $group: {
                _id: '$category',
                amount: { $sum: '$amount' },
                count: { $sum: 1 }
            }
        },
        { $sort: { amount: -1 } }
    ]);

    // ── Payroll: sum of net pay from processed payroll runs ─────────────────
    const payrollAgg = await PayrollRun.aggregate([
        { $match: { ...scope, status: 'Processed' } },
        {
            $group: {
                _id: null,
                totalPayroll: { $sum: '$totalNet' },
                count: { $sum: 1 }
            }
        }
    ]);

    const totalPayroll = payrollAgg.length ? payrollAgg[0].totalPayroll : 0;

    const totalExpenses = totalDirectExpenses + totalPayroll;
    const netBalance = totalRevenue - totalExpenses;

    // Recent expenses
    const recentExpenses = await Expense.find(scope)
        .sort({ date: -1, createdAt: -1 })
        .limit(10)
        .lean();

    res.json({
        totalRevenue,
        totalExpenses,
        netBalance,
        revenueBySource,
        expensesByCategory,
        totalPayroll,
        totalDirectExpenses,
        recentExpenses
    });
}));

// ---------------------------------------------------------------------------
// 3-WAY MATCH VERIFICATION ENGINE & AUTOMATED SUPPLIER PAYMENT VOUCHERS
//
// Before Finance can approve payment for any corn token, three linked
// records are verified automatically:
//   1. PO / Rate   - a supplier Rate Agreement exists (Procurement / Admin)
//   2. Lab QC      - Sample 1 Passed AND no unresolved Sample 2 hold
//   3. Weighbridge - tare closed and Final Payable Weight computed
//                    (Gross - Tare - Moisture Deduction, server-computed)
//
// Total Payable Amount = (Final Payable Weight in Maunds/Tons) x Agreed Rate.
// "Approve & Disburse Payment" posts a formal Expense (ledger entry), marks
// the CV- payment voucher Paid and the token paymentStatus 'Paid'.
// ---------------------------------------------------------------------------

/** Convert a final payable weight (kg) into the agreed unit and amount. */
function computeCornPayment(finalPayableWeight, agreement) {
    const kgPerUnit = RateAgreement.KG_PER_UNIT[agreement.unit] || 40;
    const quantity = Math.round((finalPayableWeight / kgPerUnit) * 10000) / 10000;
    const amount = Math.round(quantity * agreement.ratePerUnit * 100) / 100;
    return { quantity, amount, unit: agreement.unit, ratePerUnit: agreement.ratePerUnit };
}

/** A token's business date (PKT) as YYYY-MM-DD. */
function pktDateKey(value) {
    const when = value ? new Date(value) : new Date();
    if (Number.isNaN(when.getTime())) return CommodityRate.todayPKT();
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(when);
}

/**
 * FEATURE 4 BRIDGE: when no supplier Rate Agreement exists, Finance bills the
 * token at the daily mandi rate locked by Procurement (Corn / Patay-Husk /
 * Corn Shells per Ton). A supplier agreement always wins.
 */
async function resolveCornRate(token, session) {
    let agreementQuery = RateAgreement.findOne({
        supplierName: new RegExp(`^${String(token.supplierName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
    });
    if (session) agreementQuery = agreementQuery.session(session);
    const agreement = await agreementQuery.lean();
    if (agreement && agreement.ratePerUnit > 0) {
        return { agreement, source: 'Supplier Rate Agreement' };
    }

    const dateKey = pktDateKey(token.gateInAt || token.createdAt);
    let cardQuery = CommodityRate.findOne({ date: dateKey, status: 'Active' });
    if (session) cardQuery = cardQuery.session(session);
    const card = await cardQuery.lean();
    if (!card) return { agreement: null, source: '' };

    const field = CommodityRate.rateFieldFor(token.materialCategory);
    const ratePerUnit = Number(card[field]) || 0;
    if (ratePerUnit <= 0) return { agreement: null, source: '' };

    return {
        agreement: {
            unit: 'Ton',
            ratePerUnit,
            setBy: card.lockedBy,
            date: card.date,
            materialCategory: token.materialCategory
        },
        source: 'Daily Mandi Rate'
    };
}

/** The three 3-way-match checks for one token. */
function matchChecks(token, agreement) {
    const w = token.weights || {};
    const s1 = token.sample1Lab || {};
    const s2 = token.sample2Hold || {};

    const poRate = !!(agreement && agreement.ratePerUnit > 0);
    const labQc = s1.result === 'Passed' && !s2.isHeld;
    const weighbridge = w.netWeight != null && w.finalPayableWeight != null
        && w.tareWeight != null && w.grossWeight != null
        && Math.round((w.grossWeight - w.tareWeight) * 100) / 100 === w.netWeight;

    return {
        poRate,
        labQc,
        weighbridge,
        allMatched: poRate && labQc && weighbridge,
        failed: [!poRate && 'PO/Rate', !labQc && 'Lab QC', !weighbridge && 'Weighbridge'].filter(Boolean)
    };
}

/** Pending supplier payment queue - every tare-closed, unpaid corn token. */
router.get('/corn-payments', asyncHandler(async (req, res) => {
    const tokens = await CornToken.find({
        ...scopeFilter(req),
        'weights.netWeight': { $ne: null }
    }).sort({ createdAt: 1 }).lean();

    const rows = [];
    const supplierDue = {}; // supplierName -> total unpaid payable amount

    for (const token of tokens) {
        if (token.paymentStatus === 'Paid') continue; // already disbursed
        // eslint-disable-next-line no-await-in-loop
        const { agreement, source: rateSource } = await resolveCornRate(token);
        const checks = matchChecks(token, agreement);
        const w = token.weights || {};
        const payment = (agreement && checks.weighbridge && w.finalPayableWeight != null)
            ? computeCornPayment(w.finalPayableWeight, agreement)
            : null;
        if (payment && checks.allMatched) {
            supplierDue[token.supplierName] = (supplierDue[token.supplierName] || 0) + payment.amount;
        }
        rows.push({
            tokenNumber: token.tokenNumber,
            vehicleNumber: token.vehicleNumber,
            supplierName: token.supplierName,
            status: token.status,
            voucherId: token.voucherId || '',
            lotId: token.lotId || '',
            grossWeight: w.grossWeight,
            tareWeight: w.tareWeight,
            netWeight: w.netWeight,
            moisturePct: w.moisturePct,
            moistureDeductionWeight: w.moistureDeductionWeight,
            finalPayableWeight: w.finalPayableWeight,
            labClearance: {
                sample1: (token.sample1Lab || {}).result || '',
                sample1By: (token.sample1Lab || {}).testedBy || '',
                unresolvedHold: !!((token.sample2Hold || {}).isHeld)
            },
            rate: agreement ? { unit: agreement.unit, ratePerUnit: agreement.ratePerUnit, setBy: agreement.setBy, source: rateSource, date: agreement.date || '' } : null,
            payment,
            checks,
            gateOutAt: token.gateOutAt || null
        });
    }

    // Supplier balance ledger from the rate agreements.
    const agreements = await RateAgreement.find(scopeFilter(req)).lean();
    const balances = {};
    for (const a of agreements) {
        balances[a.supplierName] = {
            due: supplierDue[a.supplierName] || 0,
            totalPaid: a.totalPaidAmount || 0,
            payments: a.paymentCount || 0,
            unit: a.unit,
            ratePerUnit: a.ratePerUnit,
            setBy: a.setBy || ''
        };
    }

    res.json({ data: rows, balances });
}));

/**
 * Approve & Disburse Payment - the automated ledger posting. Re-runs the full
 * 3-way match server-side, then in ONE atomic transaction:
 *   - creates the Expense ledger entry (money OUT)
 *   - marks the CV- payment voucher Paid with the real amount
 *   - marks the corn token paymentStatus 'Paid'
 *   - updates the supplier balance ledger on the rate agreement
 *   - alerts Procurement
 * A failure anywhere aborts the whole unit of work - a ledger entry can never
 * exist for a token that was not marked Paid (and vice versa).
 */
router.post('/corn-payments/:tokenNumber/approve', asyncHandler(async (req, res) => {
    const tokenNumber = String(req.params.tokenNumber || '').trim();

    const committed = await atomicOrRespond(req, res, async (session) => {
        const token = await CornToken.findOne({ tokenNumber }).session(session);
        if (!token) throw httpError(404, `Corn token "${tokenNumber}" was not found.`);
        if (token.paymentStatus === 'Paid') {
            throw httpError(409, `Token ${tokenNumber} was already paid${token.paidAt ? ` on ${new Date(token.paidAt).toLocaleString()}` : ''} (voucher ${token.voucherId}).`);
        }
        if (token.weights.netWeight == null || token.weights.finalPayableWeight == null) {
            throw httpError(409, `Weighbridge match failed: token ${tokenNumber} has no finalized Final Payable Weight yet.`);
        }

        const { agreement } = await resolveCornRate(token, session);
        const checks = matchChecks(token, agreement);
        if (!checks.allMatched) {
            throw httpError(409, `3-Way Match FAILED for token ${tokenNumber} - not matched: ${checks.failed.join(', ')}. Approve payment only when PO/Rate, Lab QC and Weighbridge checks are all green.`);
        }

        const payment = computeCornPayment(token.weights.finalPayableWeight, agreement);
        const today = new Date().toISOString().slice(0, 10);

        // 1. Formal expense / ledger transaction.
        const expense = await new Expense({
            id: 'EXP-' + Math.floor(100000 + Math.random() * 900000),
            title: `Corn Supplier Payment - ${token.tokenNumber} (${token.supplierName})`,
            amount: payment.amount,
            category: 'Other',
            date: today,
            recordedBy: req.user.username,
            company: req.user.role === 'SUPERADMIN' ? (token.company || null) : req.user.company
        }).save({ session });

        // 2. Corn payment voucher -> Paid with the real payable amount.
        if (token.voucherId) {
            await Invoice.updateOne(
                { id: token.voucherId },
                { $set: { amount: payment.amount, status: 'Paid' } },
                { session }
            );
        }

        // 3. Token settlement.
        token.paymentStatus = 'Paid';
        token.paidAmount = payment.amount;
        token.paidBy = req.user.username;
        token.paidAt = new Date();
        token.expenseId = expense.id;
        await token.save({ session });

        // 4. Supplier balance ledger (only when a supplier rate agreement exists).
        if (agreement.supplierName) {
            await RateAgreement.updateOne(
                { supplierName: agreement.supplierName },
                { $inc: { totalPaidAmount: payment.amount, paymentCount: 1 } },
                { session }
            );
        }

        await pushNotification({
            type: 'PAYMENT_PENDING',
            title: `Corn payment disbursed - ${token.tokenNumber}`,
            message: `${req.user.username} approved & disbursed PKR ${payment.amount.toLocaleString()} to ${token.supplierName} for token ${token.tokenNumber} (3-Way Match passed: PO/Rate, Lab QC, Weighbridge). ${token.weights.finalPayableWeight} kg payable = ${payment.quantity} ${payment.unit}s x PKR ${payment.ratePerUnit}. Ledger entry ${expense.id}.`,
            right: 'procurement',
            sourceModule: 'finance',
            refType: 'corn-payment',
            refId: token.tokenNumber,
            raisedBy: req.user.username,
            company: req.user.role === 'SUPERADMIN' ? (token.company || null) : req.user.company
        }, session);

        return {
            tokenNumber: token.tokenNumber,
            paidAt: token.paidAt,
            voucherId: token.voucherId || '',
            payment,
            expenseId: expense.id
        };
    }, 'CORN-PAYMENT');

    if (!committed) return;

    await writeAudit(req, 'CORN_PAYMENT_DISBURSE', 'corn-token', committed.tokenNumber, {
        amount: committed.payment.amount,
        unit: committed.payment.unit,
        quantity: committed.payment.quantity,
        expense: committed.expenseId,
        voucher: committed.voucherId
    });

    res.json({
        tokenNumber: committed.tokenNumber,
        paymentStatus: 'Paid',
        paidAmount: committed.payment.amount,
        paidBy: req.user.username,
        paidAt: committed.paidAt,
        expenseId: committed.expenseId,
        voucherId: committed.voucherId,
        payment: committed.payment
    });
})); 

// ===========================================================================
// FINANCE & COST ACCOUNTING COMMAND CENTER (Starch Division)
// ===========================================================================

function hasAnyEditFin(user, keys) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return keys.some(k => rights.includes(k));
}

function pktTodayFin() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

// Ledger accounts
router.get('/ledger-accounts', asyncHandler(async (req, res) => {
    const data = await LedgerAccount.find({}).sort({ accountCode: 1 }).lean();
    res.json({ data });
}));

router.post('/ledger-accounts', asyncHandler(async (req, res) => {
    if (!hasAnyEditFin(req.user, ['finance_head', 'finance'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const acc = await new LedgerAccount({ accountCode: body.accountCode, accountName: body.accountName, accountType: body.accountType, balancePKR: Number(body.balancePKR) || 0 }).save();
    res.status(201).json(acc.toObject());
}));

// Vouchers
router.get('/vouchers', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    if (req.query.voucherType) q.voucherType = String(req.query.voucherType);
    const data = await FinanceVoucher.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/vouchers', asyncHandler(async (req, res) => {
    if (!hasAnyEditFin(req.user, ['voucher_create', 'ap_manage', 'finance'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const v = await new FinanceVoucher(applyScope({
        date: body.date || pktTodayFin(),
        voucherType: body.voucherType,
        partyType: body.partyType || 'General',
        partyId: body.partyId || '',
        partyName: body.partyName || '',
        referenceDoc: body.referenceDoc || '',
        debitAccount: body.debitAccount,
        creditAccount: body.creditAccount,
        amountPKR: Number(body.amountPKR) || 0,
        paymentMode: body.paymentMode || 'Online Bank Transfer',
        status: 'Pending_CFO_Approval',
        createdBy: req.user.username,
        remarks: body.remarks || ''
    }, req)).save();
    res.status(201).json(v.toObject());
}));

// Approve / post voucher
router.put('/vouchers/:id/approve', asyncHandler(async (req, res) => {
    if (!hasAnyEditFin(req.user, ['voucher_approve', 'finance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const committed = await atomicOrRespond(req, res, async (session) => {
        const v = await FinanceVoucher.findOne({ $or: [{ voucherNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] }).session(session);
        if (!v) throw httpError(404, 'Voucher not found.');
        if (v.status !== 'Pending_CFO_Approval') throw httpError(409, `Status ${v.status}`);
        // update ledger balances: debit account increases (expense/asset), credit account decreases
        const debitAcc = await LedgerAccount.findOne({ accountCode: v.debitAccount }).session(session);
        const creditAcc = await LedgerAccount.findOne({ accountCode: v.creditAccount }).session(session);
        if (debitAcc) { debitAcc.balancePKR = (Number(debitAcc.balancePKR) || 0) + Number(v.amountPKR); await debitAcc.save({ session }); }
        if (creditAcc) { creditAcc.balancePKR = (Number(creditAcc.balancePKR) || 0) - Number(v.amountPKR); await creditAcc.save({ session }); }

        v.status = 'Posted_Approved';
        v.approvedBy = req.user.username;
        v.approvedAt = new Date();
        await v.save({ session });

        // Bridge 2: customer receipt reduces receivable + restore credit hold
        if (v.voucherType === 'Receipt_Voucher' && v.partyType === 'Customer') {
            const cust = await Customer.findOne({ $or: [{ customerCode: v.partyId }, { id: v.partyId }] }).session(session);
            if (cust) {
                cust.currentReceivablePKR = Math.max(0, (Number(cust.currentReceivablePKR) || 0) - Number(v.amountPKR));
                if (cust.status === 'Credit_Hold' && cust.currentReceivablePKR <= (Number(cust.creditLimitPKR) || 0)) {
                    cust.status = 'Active';
                }
                await cust.save({ session });
            }
        }

        // Bridge 1: mark underlying PO/invoice as paid? mark Invoice status Paid if referenceDoc matches
        if (v.referenceDoc) {
            await Invoice.updateOne({ id: v.referenceDoc }, { $set: { status: 'Paid' } }, { session });
        }

        return { voucher: v.toObject(), debit: debitAcc ? debitAcc.toObject() : null, credit: creditAcc ? creditAcc.toObject() : null };
    }, 'FINANCE-APPROVE');
    if (!committed) return;
    res.json(committed);
}));

router.put('/vouchers/:id/reject', asyncHandler(async (req, res) => {
    if (!hasAnyEditFin(req.user, ['voucher_approve', 'finance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const v = await FinanceVoucher.findOne({ $or: [{ voucherNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] });
    if (!v) return res.status(404).json({ message: 'Voucher not found.' });
    v.status = 'Rejected';
    v.approvedBy = req.user.username;
    await v.save();
    res.json(v.toObject());
}));

// Bridge 3: Payroll disbursement queue + disburse
router.get('/payroll-queue', asyncHandler(async (req, res) => {
    const data = await PayrollRun.find({ status: { $in: ['Approved_By_HR_Head', 'Approved'] } }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/payroll-disburse', asyncHandler(async (req, res) => {
    if (!hasAnyEditFin(req.user, ['payroll_disburse', 'finance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const payroll = await PayrollRun.findOne({ $or: [{ id: body.payrollId }, { _id: mongoose.isValidObjectId(body.payrollId) ? body.payrollId : null }] });
    if (!payroll) return res.status(404).json({ message: 'Payroll run not found.' });
    const netAmount = Number(body.netAmount || payroll.netPayableSalary || payroll.totalNet || 0);
    const committed = await atomicOrRespond(req, res, async (session) => {
        const bank = await LedgerAccount.findOne({ accountCode: '1001' }).session(session);
        if (bank) { bank.balancePKR = (Number(bank.balancePKR) || 0) - netAmount; await bank.save({ session }); }
        const salaryExp = await LedgerAccount.findOne({ accountCode: '5002' }).session(session);
        if (salaryExp) { salaryExp.balancePKR = (Number(salaryExp.balancePKR) || 0) + netAmount; await salaryExp.save({ session }); }

        const v = await new FinanceVoucher(applyScope({
            date: pktTodayFin(),
            voucherType: 'Bank_Payment',
            partyType: 'Payroll',
            partyId: body.payrollId || '',
            partyName: 'Payroll Disbursement',
            referenceDoc: body.payrollId || '',
            debitAccount: '5002',
            creditAccount: '1001',
            amountPKR: netAmount,
            paymentMode: 'Online Bank Transfer',
            status: 'Posted_Approved',
            createdBy: req.user.username,
            approvedBy: req.user.username,
            remarks: 'HR payroll disbursement'
        }, req)).save({ session });

        payroll.status = 'Disbursed_By_Finance';
        await payroll.save({ session });

        return { voucher: v.toObject(), netAmount };
    }, 'PAYROLL-DISBURSE');
    if (!committed) return;
    res.json(committed);
}));

// Bridge 4: Batch costing
router.get('/batch-costing', asyncHandler(async (req, res) => {
    const batchId = req.query.batchId || req.query.batchNumber;
    const batch = await ProductionBatch.findOne(batchId ? { $or: [{ batchNumber: batchId }, { _id: mongoose.isValidObjectId(batchId) ? batchId : null }] } : {}).sort({ createdAt: -1 });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    // find active corn rate
    const CommodityRate = require('../models/CommodityRate');
    const rate = await CommodityRate.findOne({}).sort({ createdAt: -1 }).lean();
    const cornRate = (rate && rate.cornRatePerTon) ? Number(rate.cornRatePerTon) : 0;
    const fuelRate = (rate && rate.patayHuskRatePerTon) ? Number(rate.patayHuskRatePerTon) : 0;
    const cornCost = (Number(batch.cornConsumedTons) || 0) * cornRate;
    const boilerFuelTons = 0; // placeholder
    const fuelCost = boilerFuelTons * fuelRate;
    const overhead = 50000; // fixed overhead placeholder
    const totalCost = cornCost + fuelCost + overhead;
    const bags = (Number(batch.outputs.nativeStarchBags50kg) || 0) + (Number(batch.outputs.dextroseBags50kg) || 0) + (Number(batch.outputs.cornGlutenBags50kg) || 0);
    const costPerBag = bags > 0 ? totalCost / bags : 0;
    const sellingPrice = 2500; // placeholder per bag
    const marginPct = sellingPrice > 0 ? ((sellingPrice - costPerBag) / sellingPrice) * 100 : 0;
    res.json({
        batchNumber: batch.batchNumber,
        cornCost, fuelCost, overhead, totalCost,
        bagsProduced: bags,
        costPer50kgBagPKR: Math.round(costPerBag * 100) / 100,
        sellingPricePKR: sellingPrice,
        marginPercent: Math.round(marginPct * 100) / 100
    });
}));

// Summary KPI
router.get('/finance-summary', asyncHandler(async (req, res) => {
    const bank = await LedgerAccount.findOne({ accountCode: '1001' }).lean();
    const cash = await LedgerAccount.findOne({ accountCode: '1002' }).lean();
    const bankBal = (bank ? bank.balancePKR : 0) + (cash ? cash.balancePKR : 0);
    const payables = await FinanceVoucher.countDocuments({ status: 'Pending_CFO_Approval' });
    const customers = await Customer.find({}).lean();
    const receivables = customers.reduce((s, c) => s + (Number(c.currentReceivablePKR) || 0), 0);
    const monthStart = new Date(); monthStart.setDate(1);
    const vouchers = await FinanceVoucher.find({ status: 'Posted_Approved', createdAt: { $gte: monthStart } }).lean();
    const mtd = vouchers.reduce((s, v) => s + (Number(v.amountPKR) || 0), 0);
    res.json({
        bankAndCashBalance: bankBal,
        totalSupplierPayables: payables,
        totalCustomerReceivables: receivables,
        mtdNetCashflow: mtd
    });
}));

// Pending payables queue (invoices pending)
router.get('/pending-payables', asyncHandler(async (req, res) => {
    const data = await Invoice.find({ status: 'Pending' }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

module.exports = router;
// Shared with the corn weighbridge bridge (tare weight -> exact PKR payable).
module.exports.resolveCornRate = resolveCornRate;
module.exports.computeCornPayment = computeCornPayment;
module.exports.pktDateKey = pktDateKey;
module.exports.resolveCornRate = resolveCornRate;
module.exports.computeCornPayment = computeCornPayment;
module.exports.pktDateKey = pktDateKey;
