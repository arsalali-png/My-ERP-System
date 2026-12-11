const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const boilerLogSchema = new mongoose.Schema({
    logId: { type: String, unique: true, trim: true },
    date: { type: String, required: true, trim: true },
    shift: {
        type: String,
        required: true,
        enum: ['Shift A: Morning', 'Shift B: Evening', 'Shift C: Night']
    },
    fuelType: {
        type: String,
        required: true,
        enum: ['Patay / Husk (Boiler Fuel)', 'Corn Shells (Boiler Fuel)']
    },
    fuelConsumedTons: { type: Number, required: true, min: 0 },
    steamGeneratedTons: { type: Number, default: 0, min: 0 },
    avgBoilerPressureBar: { type: Number, default: 0, min: 0 },
    runningHours: { type: Number, default: 0, min: 0 },
    loggedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

boilerLogSchema.index({ date: 1 });
boilerLogSchema.index({ fuelType: 1 });

boilerLogSchema.pre('save', async function autoFields() {
    if (!this.date) this.date = pktToday();
    if (!this.logId) {
        const Model = mongoose.models.BoilerLog || mongoose.model('BoilerLog');
        const count = await Model.countDocuments();
        this.logId = `BLR-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const BoilerLog = mongoose.models.BoilerLog || mongoose.model('BoilerLog', boilerLogSchema);
module.exports = BoilerLog;