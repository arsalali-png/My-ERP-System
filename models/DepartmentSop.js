const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const departmentSopSchema = new mongoose.Schema({
    sopCode: { type: String, unique: true, trim: true },
    department: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true },
    version: { type: String, default: 'v1.0', trim: true },
    procedureSteps: { type: String, default: '', trim: true },
    safetyPrecautions: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    lastUpdatedPKT: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

departmentSopSchema.pre('save', async function autoCode() {
    if (!this.sopCode) {
        const Model = mongoose.models.DepartmentSop || mongoose.model('DepartmentSop');
        const count = await Model.countDocuments();
        const deptCode = (this.department || 'GEN').slice(0, 3).toUpperCase();
        this.sopCode = `SOP-${deptCode}-${String(count + 1).padStart(2, '0')}`;
    }
    if (!this.lastUpdatedPKT) this.lastUpdatedPKT = pktToday();
});

const DepartmentSop = mongoose.models.DepartmentSop || mongoose.model('DepartmentSop', departmentSopSchema);

DepartmentSop.SEED_SOPS = [
    { department: 'Lab', title: 'SOP-LAB-01: 2-Stage Corn Moisture & Mold Sampling', version: 'v1.0', procedureSteps: '1. Take 3kg sample. 2. Test moisture. 3. Hold if mold.', safetyPrecautions: 'Wear gloves and mask.', approvedBy: 'nadeem.tahir' },
    { department: 'Boiler', title: 'SOP-BLR-01: Husk & Shell Boiler Pressure Emergency Shutdown', version: 'v1.0', procedureSteps: '1. Reduce fuel. 2. Open safety valve. 3. Notify maintenance.', safetyPrecautions: 'High pressure hazard.', approvedBy: 'tariq.ehs' },
    { department: 'Gate', title: 'SOP-GATE-01: Weighbridge Tare & QR Outward Verification', version: 'v1.0', procedureSteps: '1. Weigh gross. 2. Unload. 3. Weigh tare. 4. Verify QR.', safetyPrecautions: 'Vehicle movement hazard.', approvedBy: 'ahmad' }
];

module.exports = DepartmentSop;