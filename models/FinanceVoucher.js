const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const financeVoucherSchema = new mongoose.Schema({
    voucherNumber: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    voucherType: { type: String, enum: ['Bank_Payment', 'Cash_Payment', 'Receipt_Voucher', 'Journal_Voucher'], required: true },
    partyType: { type: String, enum: ['Vendor', 'Customer', 'Payroll', 'General'], default: 'General' },
    partyId: { type: String, default: '', trim: true },
    partyName: { type: String, default: '', trim: true },
    referenceDoc: { type: String, default: '', trim: true },
    debitAccount: { type: String, required: true, trim: true },
    creditAccount: { type: String, required: true, trim: true },
    amountPKR: { type: Number, required: true, min: 0 },
    paymentMode: { type: String, enum: ['Online Bank Transfer', 'Cheque', 'Cash'], default: 'Online Bank Transfer' },
    status: { type: String, enum: ['Pending_CFO_Approval', 'Posted_Approved', 'Rejected'], default: 'Pending_CFO_Approval' },
    createdBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    approvedAt: { type: Date },
    remarks: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

financeVoucherSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.voucherNumber) {
        const Model = mongoose.models.FinanceVoucher || mongoose.model('FinanceVoucher');
        const count = await Model.countDocuments();
        const prefix = this.voucherType === 'Bank_Payment' || this.voucherType === 'Cash_Payment' ? 'BPV'
            : (this.voucherType === 'Receipt_Voucher' ? 'BRV' : 'JV');
        this.voucherNumber = `${prefix}-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const FinanceVoucher = mongoose.models.FinanceVoucher || mongoose.model('FinanceVoucher', financeVoucherSchema);
module.exports = FinanceVoucher;