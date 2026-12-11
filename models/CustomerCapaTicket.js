/**
 * Customer CAPA Ticket - complaint / corrective-action / preventive-action (R&D Patch 1).
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

const customerCapaTicketSchema = new mongoose.Schema({
    capaId: { type: String, unique: true, trim: true, index: true },
    datePKT: { type: String, default: pktToday, trim: true },
    customerName: { type: String, default: '', trim: true },
    linkedOrderOrExportRef: { type: String, default: '', trim: true },
    linkedBatchNumber: { type: String, default: '', trim: true },
    complaintCategory: { type: String, enum: ['High Moisture / Caking', 'Low Viscosity', 'Off-Color / Impurity', 'Damaged Packaging'], default: 'High Moisture / Caking' },
    severity: { type: String, enum: ['Minor', 'Major', 'Critical_Recall_Risk'], default: 'Minor', index: true },
    description: { type: String, default: '', trim: true },
    rootCauseAnalysis: { type: String, default: '', trim: true },
    correctiveAction: { type: String, default: '', trim: true },
    preventiveAction: { type: String, default: '', trim: true },
    assignedDepartment: { type: String, enum: ['Production', 'Lab & QC', 'Warehouse', 'R&D'], default: 'R&D' },
    status: { type: String, enum: ['Open_Investigation', 'Action_Implemented', 'Verified_Closed'], default: 'Open_Investigation', index: true },
    loggedBy: { type: String, default: '', trim: true },
    closedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

customerCapaTicketSchema.pre('save', async function autoCapaId() {
    if (this.capaId) return;
    const Model = mongoose.models.CustomerCapaTicket || mongoose.model('CustomerCapaTicket');
    const count = await Model.countDocuments();
    this.capaId = `CAPA-2026-${String(count + 1).padStart(3, '0')}`;
    if (!this.datePKT) this.datePKT = pktToday();
});

const CustomerCapaTicket = mongoose.models.CustomerCapaTicket || mongoose.model('CustomerCapaTicket', customerCapaTicketSchema);
module.exports = CustomerCapaTicket;
