/**
 * Contractor Entry - third-party contractor access pass (Patch 1).
 * Multi-day clearance gated on EHS induction + security approval.
 */
const mongoose = require('mongoose');

function normalizeCnic(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 13) return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
    return String(raw || '').trim();
}

const contractorEntrySchema = new mongoose.Schema({
    contractorPassId: { type: String, unique: true, trim: true, index: true },
    companyName: { type: String, required: true, trim: true },
    workerName: { type: String, required: true, trim: true },
    cnic: { type: String, required: true, trim: true, index: true },
    phone: { type: String, default: '', trim: true },
    workZone: { type: String, enum: ['Boiler House', 'Silo Area', 'Wet Milling Plant', 'Warehouse', 'Admin Block'], default: 'Warehouse' },
    validFrom: { type: String, default: '', trim: true },
    validUntil: { type: String, default: '', trim: true },
    ehsInductionCompleted: { type: Boolean, default: false },
    ehsVerifiedBy: { type: String, default: '', trim: true },
    linkedWorkPermitNo: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Pending_EHS_And_Security', 'Active_Cleared', 'Revoked_Expired'], default: 'Pending_EHS_And_Security', index: true },
    approvedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

contractorEntrySchema.pre('save', async function autoContractor() {
    const Model = mongoose.models.ContractorEntry || mongoose.model('ContractorEntry');
    const count = await Model.countDocuments();
    if (!this.contractorPassId) this.contractorPassId = `CNT-2026-${String(count + 1).padStart(3, '0')}`;
    if (this.cnic) this.cnic = normalizeCnic(this.cnic);
});

const ContractorEntry = mongoose.models.ContractorEntry || mongoose.model('ContractorEntry', contractorEntrySchema);
module.exports = ContractorEntry;
