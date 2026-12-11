/**
 * Disciplinary record - warnings (Verbal / Show-Cause / Final) and the
 * Employee Exit Clearance lifecycle (Open_Pending_Clearance -> Completed_Finalized).
 *
 * Exit Clearance is the cross-department offboarding engine:
 *   HR issues warnings / initiates exit
 *     -> Store Manager confirms asset return      (PUT /:id/store-clear)
 *     -> HR finalizes: loan settlement + ERP login deactivation
 *                                        (PUT /:id/finalize)
 */
const mongoose = require('mongoose');

const disciplinaryRecordSchema = new mongoose.Schema({
    recordId: { type: String, unique: true, trim: true, index: true },
    empCode: { type: String, required: true, trim: true, index: true },
    employeeName: { type: String, default: '', trim: true },
    department: { type: String, default: '', trim: true },
    type: {
        type: String,
        enum: ['Verbal Warning', 'Show-Cause Notice', 'Final Warning', 'Exit Clearance'],
        default: 'Verbal Warning'
    },
    reasonAndRemarks: { type: String, default: '', trim: true },
    // Bridge 1 - Store asset clearance (Store Manager 'ali' confirms return).
    storeAssetsCleared: { type: Boolean, default: false },
    storeClearedBy: { type: String, default: '', trim: true },
    // Bridge 2 - loan balance cleared via settlement (finalSettlementPKR).
    loanBalanceCleared: { type: Boolean, default: false },
    finalSettlementPKR: { type: Number, default: 0, min: 0 },
    status: {
        type: String,
        enum: ['Open_Pending_Clearance', 'Completed_Finalized'],
        default: 'Open_Pending_Clearance',
        index: true
    },
    issuedBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    datePKT: { type: Date, default: Date.now },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

disciplinaryRecordSchema.pre('save', async function autoRecordId() {
    if (this.recordId) return;
    const Model = mongoose.models.DisciplinaryRecord || mongoose.model('DisciplinaryRecord');
    const count = await Model.countDocuments();
    this.recordId = `DSC-2026-${String(count + 1).padStart(3, '0')}`;
});

const DisciplinaryRecord = mongoose.models.DisciplinaryRecord || mongoose.model('DisciplinaryRecord', disciplinaryRecordSchema);
module.exports = DisciplinaryRecord;
