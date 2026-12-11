const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const etpComplianceLogSchema = new mongoose.Schema({
    logId: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    shift: { type: String, default: 'Shift A: Morning', trim: true },
    outletWaterPH: { type: Number, required: true },
    codMgPerL: { type: Number, required: true },
    bodMgPerL: { type: Number, required: true },
    tssMgPerL: { type: Number, default: 0 },
    flowRateM3Hr: { type: Number, default: 0 },
    complianceStatus: { type: String, enum: ['Compliant_EPA_Safe', 'Violation_Alert'], default: 'Compliant_EPA_Safe' },
    correctiveAction: { type: String, default: '', trim: true },
    loggedBy: { type: String, default: '', trim: true },
    verifiedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

etpComplianceLogSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.logId) {
        const Model = mongoose.models.EtpComplianceLog || mongoose.model('EtpComplianceLog');
        const count = await Model.countDocuments();
        this.logId = `ETP-2026-${String(count + 1).padStart(3, '0')}`;
    }
    const ph = Number(this.outletWaterPH);
    const cod = Number(this.codMgPerL);
    const bod = Number(this.bodMgPerL);
    const tss = Number(this.tssMgPerL);
    const violation = (ph < 6.5 || ph > 8.5 || cod > 150 || bod > 80 || tss > 150);
    this.complianceStatus = violation ? 'Violation_Alert' : 'Compliant_EPA_Safe';
});

const EtpComplianceLog = mongoose.models.EtpComplianceLog || mongoose.model('EtpComplianceLog', etpComplianceLogSchema);
module.exports = EtpComplianceLog;