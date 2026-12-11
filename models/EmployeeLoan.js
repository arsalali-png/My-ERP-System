const mongoose = require('mongoose');

const employeeLoanSchema = new mongoose.Schema({
    loanId: { type: String, unique: true, trim: true, index: true },
    empCode: { type: String, required: true, trim: true, index: true },
    employeeName: { type: String, default: '', trim: true },
    department: { type: String, default: '', trim: true },
    type: { type: String, enum: ['Salary Advance (Peshgi)', 'Emergency Loan'], default: 'Salary Advance (Peshgi)' },
    totalAmountPKR: { type: Number, required: true, min: 0 },
    monthlyInstallmentPKR: { type: Number, default: 0, min: 0 },
    remainingBalancePKR: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['Pending_HR_Head', 'Active', 'Completed', 'Rejected'], default: 'Pending_HR_Head', index: true },
    requestedBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    username: { type: String, default: '', trim: true, lowercase: true, index: true },
    datePKT: { type: Date, default: Date.now },
    // backward-compat aliases
    totalAmount: { type: Number, default: 0, min: 0 },
    monthlyInstallment: { type: Number, default: 0, min: 0 },
    remainingBalance: { type: Number, default: 0, min: 0 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

employeeLoanSchema.pre('save', async function autoLoanId() {
    if (this.loanId) return;
    const Model = mongoose.models.EmployeeLoan || mongoose.model('EmployeeLoan');
    const count = await Model.countDocuments();
    this.loanId = `LN-2026-${String(count + 1).padStart(3, '0')}`;
    if (!this.remainingBalancePKR && this.totalAmountPKR) this.remainingBalancePKR = this.totalAmountPKR;
    if (!this.totalAmount && this.totalAmountPKR) this.totalAmount = this.totalAmountPKR;
    if (!this.monthlyInstallment && this.monthlyInstallmentPKR) this.monthlyInstallment = this.monthlyInstallmentPKR;
    if (!this.remainingBalance && this.remainingBalancePKR) this.remainingBalance = this.remainingBalancePKR;
});

const EmployeeLoan = mongoose.models.EmployeeLoan || mongoose.model('EmployeeLoan', employeeLoanSchema);
module.exports = EmployeeLoan;
