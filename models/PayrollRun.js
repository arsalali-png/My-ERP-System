/**
 * Payroll run - one processed salary period.
 *
 * Created by POST /api/v1/hr/payroll inside a transaction that simultaneously
 * issues the finance payment-voucher invoice (source: 'payroll'), so HR and
 * Finance can never disagree about whether a payroll was booked.
 *
 * The employee snapshot (name/role/base/tax/net at the moment of the run) is
 * intentionally denormalised: later edits to HrEmployee must not silently
 * rewrite historical payslips.
 */
const mongoose = require('mongoose');

// add spec-aligned fields to payrollLineSchema
// (insert after overtimePay field definition line)
const payrollLineSchema = new mongoose.Schema({
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'HrEmployee' },
    empCode: { type: String, default: '', trim: true },
    department: { type: String, default: '', trim: true },
    username: { type: String, default: '', trim: true },
    name: { type: String, default: '', trim: true },
    role: { type: String, default: '', trim: true },
    designation: { type: String, default: '', trim: true },
    shift: { type: String, default: '', trim: true },
    base: { type: Number, default: 0, min: 0 },
    tax: { type: Number, default: 0, min: 0 },
    presentDays: { type: Number, default: 0, min: 0 },
    paidLeaves: { type: Number, default: 0, min: 0 },
    unpaidLWP: { type: Number, default: 0, min: 0 },
    absentDays: { type: Number, default: 0, min: 0 },
    lateCount: { type: Number, default: 0, min: 0 },
    overtimeHours: { type: Number, default: 0, min: 0 },
    overtimePay: { type: Number, default: 0, min: 0 },
    overtimePayPKR: { type: Number, default: 0, min: 0 },
    basicAndAllowancesPKR: { type: Number, default: 0, min: 0 },
    nightAllowancePKR: { type: Number, default: 0, min: 0 },
    grossEarnings: { type: Number, default: 0, min: 0 },
    grossEarningsPKR: { type: Number, default: 0, min: 0 },
    absentAndLWPDeductionPKR: { type: Number, default: 0, min: 0 },
    latePenaltyDeductionPKR: { type: Number, default: 0, min: 0 },
    loanInstallmentDeductedPKR: { type: Number, default: 0, min: 0 },
    eobiAndTaxPKR: { type: Number, default: 0, min: 0 },
    totalDeductions: { type: Number, default: 0, min: 0 },
    totalDeductionsPKR: { type: Number, default: 0, min: 0 },
    net: { type: Number, default: 0, min: 0 },
    netPayableSalaryPKR: { type: Number, default: 0, min: 0 },
    unpaidAbsents: { type: Number, default: 0, min: 0 },
    lateDays: { type: Number, default: 0, min: 0 },
    approvedLeaveDays: { type: Number, default: 0, min: 0 },
    unpaidLeaveDays: { type: Number, default: 0, min: 0 },
    halfDays: { type: Number, default: 0, min: 0 },
    workingHours: { type: Number, default: 0, min: 0 },
    deductions: { type: Number, default: 0, min: 0 },
    overtimePayLegacy: { type: Number, default: 0, min: 0 },
    grossEarningsLegacy: { type: Number, default: 0, min: 0 }
}, { _id: false });

const payrollRunSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },  // e.g. PAY-2610
    payrollId: { type: String, default: '', trim: true, index: true }, // e.g. PAY-2026-11
    period: { type: String, required: true, trim: true },            // e.g. '2026-10'
    monthYear: { type: String, default: '', trim: true },            // YYYY-MM (alias)
    status: {
        type: String,
        enum: ['Processed', 'Cancelled', 'Draft', 'Approved_By_HR_Head', 'Disbursed_By_Finance'],
        default: 'Processed'
    },
    generatedBy: { type: String, default: '', trim: true },
    runBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    disbursedBy: { type: String, default: '', trim: true },
    employees: { type: [payrollLineSchema], default: [] },
    netPayableSalary: { type: Number, default: 0, min: 0 },
    netPayableSalaryPKR: { type: Number, default: 0, min: 0 },
    totalDeductions: { type: Number, default: 0, min: 0 },
    totalDeductionsPKR: { type: Number, default: 0, min: 0 },
    // Sum of overtime pay across all lines (overtimeHours x 1.5x straight time).
    totalOvertimePay: { type: Number, default: 0, min: 0 },
    totalNet: { type: Number, default: 0, min: 0 },
    employeeCount: { type: Number, default: 0, min: 0 },
    invoiceId: { type: String, default: null },   // finance payment voucher
    company: { type: String, default: null, index: true }
}, { timestamps: true });

module.exports = mongoose.models.PayrollRun || mongoose.model('PayrollRun', payrollRunSchema);
