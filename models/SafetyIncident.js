const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const safetyIncidentSchema = new mongoose.Schema({
    incidentId: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    locationZone: { type: String, required: true, trim: true },
    severity: { type: String, enum: ['Near_Miss', 'Minor_First_Aid', 'Lost_Time_Injury', 'Environmental_Spill'], required: true },
    description: { type: String, default: '', trim: true },
    injuredPersonName: { type: String, default: '', trim: true },
    rootCause: { type: String, default: '', trim: true },
    preventiveAction: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Open_Investigation', 'Closed_Resolved'], default: 'Open_Investigation' },
    reportedBy: { type: String, default: '', trim: true },
    closedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

safetyIncidentSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.incidentId) {
        const Model = mongoose.models.SafetyIncident || mongoose.model('SafetyIncident');
        const count = await Model.countDocuments();
        this.incidentId = `INC-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const SafetyIncident = mongoose.models.SafetyIncident || mongoose.model('SafetyIncident', safetyIncidentSchema);
module.exports = SafetyIncident;