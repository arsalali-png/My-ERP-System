/**
 * R&D Formulation Trial - custom modified-starch trial + client sample dispatch (R&D Patch 1).
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

const rndFormulationTrialSchema = new mongoose.Schema({
    trialCode: { type: String, unique: true, trim: true, index: true },
    datePKT: { type: String, default: pktToday, trim: true },
    targetClientName: { type: String, default: '', trim: true },
    industrySegment: { type: String, enum: ['Biscuit & Confectionery', 'Pharmaceutical Grade', 'Textile Sizing', 'Paper & Corrugation'], default: 'Biscuit & Confectionery' },
    productBase: { type: String, enum: ['Modified Corn Starch', 'High-Maltose Glucose', 'Pharma Dextrose Monohydrate', 'Cationic Starch'], default: 'Modified Corn Starch' },
    recipeComposition: { type: String, default: '', trim: true },
    targetViscosityBU: { type: Number, default: 0, min: 0 },
    actualViscosityBU: { type: Number, default: 0, min: 0 },
    moisturePercent: { type: Number, default: 0, min: 0 },
    sampleDispatchedToClient: { type: Boolean, default: false },
    courierTrackingNo: { type: String, default: '', trim: true },
    clientFeedback: { type: String, enum: ['Pending_Trial', 'Sample_Sent', 'Client_Approved_Commercialize', 'Revision_Needed'], default: 'Pending_Trial' },
    status: { type: String, enum: ['In_Lab_Trial', 'Submitted_For_Head_Approval', 'Commercial_Ready'], default: 'In_Lab_Trial', index: true },
    createdBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

rndFormulationTrialSchema.pre('save', async function autoTrialCode() {
    if (this.trialCode) return;
    const Model = mongoose.models.RndFormulationTrial || mongoose.model('RndFormulationTrial');
    const count = await Model.countDocuments();
    this.trialCode = `RND-2026-${String(count + 1).padStart(3, '0')}`;
    if (!this.datePKT) this.datePKT = pktToday();
});

const RndFormulationTrial = mongoose.models.RndFormulationTrial || mongoose.model('RndFormulationTrial', rndFormulationTrialSchema);
module.exports = RndFormulationTrial;
