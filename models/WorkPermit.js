const mongoose = require('mongoose');

const workPermitSchema = new mongoose.Schema({
    permitNumber: { type: String, unique: true, trim: true },
    permitType: { type: String, enum: ['Hot Work (Welding/Cutting)', 'Confined Space (Silo/Tank)', 'Working at Height', 'Electrical Isolation'], required: true },
    locationZone: { type: String, required: true, trim: true },
    contractorOrTechName: { type: String, default: '', trim: true },
    validFrom: { type: String, default: '', trim: true },
    validUntil: { type: String, default: '', trim: true },
    safetyChecklistVerified: { type: Boolean, default: false },
    status: { type: String, enum: ['Pending_EHS_Head', 'Approved_Active', 'Expired_Closed'], default: 'Pending_EHS_Head' },
    approvedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

workPermitSchema.pre('save', async function autoNum() {
    if (!this.permitNumber) {
        const Model = mongoose.models.WorkPermit || mongoose.model('WorkPermit');
        const count = await Model.countDocuments();
        this.permitNumber = `PTW-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const WorkPermit = mongoose.models.WorkPermit || mongoose.model('WorkPermit', workPermitSchema);
module.exports = WorkPermit;