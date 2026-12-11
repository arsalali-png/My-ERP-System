const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const shiftHandoverSchema = new mongoose.Schema({
    handoverId: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    department: { type: String, required: true, trim: true },
    fromShift: { type: String, enum: ['Shift A (Morning)', 'Shift B (Evening)', 'Shift C (Night)'], required: true },
    toShift: { type: String, enum: ['Shift B (Evening)', 'Shift C (Night)', 'Shift A (Morning)'], required: true },
    runningStatusSummary: { type: String, default: '', trim: true },
    pendingTasksForNextShift: { type: String, default: '', trim: true },
    equipmentOrTrucksOnHold: { type: String, default: '', trim: true },
    handedOverBy: { type: String, default: '', trim: true },
    acceptedByNextShift: { type: String, default: null },
    acceptedAtPKT: { type: Date },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

shiftHandoverSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.handoverId) {
        const Model = mongoose.models.ShiftHandover || mongoose.model('ShiftHandover');
        const count = await Model.countDocuments();
        this.handoverId = `SHF-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const ShiftHandover = mongoose.models.ShiftHandover || mongoose.model('ShiftHandover', shiftHandoverSchema);
module.exports = ShiftHandover;