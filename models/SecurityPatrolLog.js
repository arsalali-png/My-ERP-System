/**
 * Security Patrol Log - Night Shift Patrol & Perimeter Logbook (Patch 3).
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

const securityPatrolLogSchema = new mongoose.Schema({
    patrolId: { type: String, unique: true, trim: true, index: true },
    datePKT: { type: String, default: pktToday, trim: true },
    shift: { type: String, enum: ['Shift A: Morning', 'Shift B: Evening', 'Shift C: Night'], default: 'Shift C: Night' },
    checkpointZone: {
        type: String,
        enum: ['Main Gate & Weighbridge', '10,000-Ton Silo Perimeter', 'Boiler & Husk Yard', 'Finished Goods Warehouse', 'ETP & Boundary Wall'],
        default: 'Main Gate & Weighbridge'
    },
    status: { type: String, enum: ['All_Clear_Secure', 'Suspicious_Activity', 'Boundary_Light_Fault', 'Seal_Tamper_Alert'], default: 'All_Clear_Secure', index: true },
    remarks: { type: String, default: '', trim: true },
    loggedBy: { type: String, default: '', trim: true },
    timestampPKT: { type: Date, default: Date.now },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

securityPatrolLogSchema.pre('save', async function autoPatrolId() {
    const Model = mongoose.models.SecurityPatrolLog || mongoose.model('SecurityPatrolLog');
    const count = await Model.countDocuments();
    if (!this.patrolId) this.patrolId = `PTL-2026-${String(count + 1).padStart(3, '0')}`;
    if (!this.datePKT) this.datePKT = pktToday();
});

const SecurityPatrolLog = mongoose.models.SecurityPatrolLog || mongoose.model('SecurityPatrolLog', securityPatrolLogSchema);
module.exports = SecurityPatrolLog;
