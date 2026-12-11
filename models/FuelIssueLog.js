const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const fuelIssueLogSchema = new mongoose.Schema({
    slipNumber: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    assetCode: { type: String, required: true, trim: true },
    assetName: { type: String, default: '', trim: true },
    litersIssued: { type: Number, required: true, min: 0 },
    previousReading: { type: Number, default: 0, min: 0 },
    currentReading: { type: Number, default: 0, min: 0 },
    distanceOrHoursCovered: { type: Number, default: 0 },
    actualEfficiency: { type: Number, default: 0 },
    varianceAlert: { type: Boolean, default: false },
    issuedBy: { type: String, default: '', trim: true },
    driverSignatureName: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

fuelIssueLogSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.slipNumber) {
        const Model = mongoose.models.FuelIssueLog || mongoose.model('FuelIssueLog');
        const count = await Model.countDocuments();
        this.slipNumber = `DSL-2026-${String(count + 1).padStart(3, '0')}`;
    }
    const dist = (Number(this.currentReading) || 0) - (Number(this.previousReading) || 0);
    this.distanceOrHoursCovered = dist > 0 ? dist : 0;
    // efficiency: km/liter or liters/hour depending; store km per liter if dist>0
    if (dist > 0 && this.litersIssued > 0) {
        this.actualEfficiency = Math.round((dist / Number(this.litersIssued)) * 100) / 100;
    } else {
        this.actualEfficiency = 0;
    }
});

const FuelIssueLog = mongoose.models.FuelIssueLog || mongoose.model('FuelIssueLog', fuelIssueLogSchema);
module.exports = FuelIssueLog;