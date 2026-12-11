const mongoose = require('mongoose');

const OUTPUTS_DEFAULT = {
    nativeStarchBags50kg: 0,
    liquidGlucoseDrums: 0,
    dextroseBags50kg: 0,
    cornGlutenBags50kg: 0
};

function pktToday() {
    const now = new Date();
    // PKT is UTC+5
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const productionBatchSchema = new mongoose.Schema({
    batchNumber: { type: String, unique: true, trim: true },
    date: { type: String, required: true, trim: true },
    shift: {
        type: String,
        required: true,
        enum: ['Shift A: Morning', 'Shift B: Evening', 'Shift C: Night']
    },
    sourceSiloId: { type: String, required: true, trim: true },
    cornConsumedTons: { type: Number, required: true, min: 0 },
    outputs: {
        nativeStarchBags50kg: { type: Number, default: 0, min: 0 },
        liquidGlucoseDrums: { type: Number, default: 0, min: 0 },
        dextroseBags50kg: { type: Number, default: 0, min: 0 },
        cornGlutenBags50kg: { type: Number, default: 0, min: 0 }
    },
    totalOutputTons: { type: Number, default: 0, min: 0 },
    yieldPercentage: { type: Number, default: 0, min: 0 },
    processLossTons: { type: Number, default: 0 },
    qcStatus: {
        type: String,
        enum: ['Pending_Lab_QC', 'QC_Passed', 'QC_Hold'],
        default: 'Pending_Lab_QC'
    },
    qcRemarks: { type: String, default: '', trim: true },
    qcVerifiedBy: { type: String, default: '', trim: true },
    qcVerifiedAt: { type: Date },
    status: {
        type: String,
        enum: ['In_Progress', 'Submitted_For_Approval', 'Approved_Stocked'],
        default: 'In_Progress'
    },
    createdBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    approvedAt: { type: Date },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

productionBatchSchema.index({ date: 1 });
productionBatchSchema.index({ status: 1 });
productionBatchSchema.index({ qcStatus: 1 });

function calcOutputs(outputs) {
    const o = Object.assign({}, OUTPUTS_DEFAULT, outputs || {});
    const tons =
        (Number(o.nativeStarchBags50kg) || 0) * 0.05 +
        (Number(o.liquidGlucoseDrums) || 0) * 0.3 +
        (Number(o.dextroseBags50kg) || 0) * 0.05 +
        (Number(o.cornGlutenBags50kg) || 0) * 0.05;
    return { o, tons: Math.round(tons * 1000) / 1000 };
}

productionBatchSchema.pre('save', async function autoFields() {
    if (!this.date) this.date = pktToday();
    if (!this.batchNumber) {
        const Model = mongoose.models.ProductionBatch || mongoose.model('ProductionBatch');
        const count = await Model.countDocuments();
        this.batchNumber = `BCH-2026-${String(count + 1).padStart(3, '0')}`;
    }
    const { o, tons } = calcOutputs(this.outputs);
    this.outputs = o;
    this.totalOutputTons = tons;
    const consumed = Number(this.cornConsumedTons) || 0;
    this.yieldPercentage = consumed > 0 ? Math.round((tons / consumed) * 10000) / 100 : 0;
    if (this.processLossTons === undefined || this.processLossTons === null) {
        this.processLossTons = Math.round((consumed - tons) * 1000) / 1000;
    }
});

const ProductionBatch = mongoose.models.ProductionBatch || mongoose.model('ProductionBatch', productionBatchSchema);
module.exports = ProductionBatch;