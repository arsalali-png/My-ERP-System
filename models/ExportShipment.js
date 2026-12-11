/**
 * Export Shipment - Proforma Invoice (PI) + Export Order lifecycle (Export Patch 1).
 * totalAmountFX auto-calculated from line totals; totalAmountPKR = totalAmountFX * exchangeRatePKR.
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

const exportItemSchema = new mongoose.Schema({
    productCode: { type: String, default: '', trim: true },
    productName: { type: String, default: '', trim: true },
    bagsOrDrumsQty: { type: Number, default: 0, min: 0 },
    netWeightTons: { type: Number, default: 0, min: 0 },
    unitPriceFX: { type: Number, default: 0, min: 0 },
    lineTotalFX: { type: Number, default: 0, min: 0 }
}, { _id: false });

const exportShipmentSchema = new mongoose.Schema({
    exportRef: { type: String, unique: true, trim: true, index: true },
    piNumber: { type: String, unique: true, trim: true, index: true },
    datePKT: { type: String, default: pktToday, trim: true },
    buyerId: { type: String, default: '', trim: true },
    buyerName: { type: String, default: '', trim: true },
    country: { type: String, default: '', trim: true },
    portOfLoading: { type: String, default: 'Karachi Port (KICT)', trim: true },
    portOfDischarge: { type: String, default: '', trim: true },
    incoterm: { type: String, enum: ['FOB Karachi', 'CIF', 'CFR'], default: 'FOB Karachi' },
    currency: { type: String, enum: ['USD', 'EUR', 'AED'], default: 'USD' },
    exchangeRatePKR: { type: Number, default: 278.5, min: 0 },
    items: { type: [exportItemSchema], default: [] },
    totalAmountFX: { type: Number, default: 0, min: 0 },
    totalAmountPKR: { type: Number, default: 0, min: 0 },
    containerNumber: { type: String, default: '', trim: true },
    customsSealNumber: { type: String, default: '', trim: true },
    gdNumber: { type: String, default: '', trim: true },
    shippingLine: { type: String, default: '', trim: true },
    certificates: {
        certificateOfOrigin: { type: Boolean, default: false },
        halalCert: { type: Boolean, default: false },
        healthAndPhytosanitary: { type: Boolean, default: false },
        labCoaAttached: { type: Boolean, default: false }
    },
    status: {
        type: String,
        enum: ['PI_Pending_Approval', 'PI_Approved_Awaiting_Stuffing', 'Container_Loaded_At_Warehouse', 'Customs_GD_Cleared_Gate_Out', 'Realized_In_Bank'],
        default: 'PI_Pending_Approval',
        index: true
    },
    createdBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

function recalcTotals(doc) {
    let total = 0;
    for (const it of (doc.items || [])) {
        const lineTotal = Number(it.bagsOrDrumsQty || 0) * Number(it.unitPriceFX || 0);
        it.lineTotalFX = Math.round(lineTotal * 100) / 100;
        total += lineTotal;
    }
    doc.totalAmountFX = Math.round(total * 100) / 100;
    doc.totalAmountPKR = Math.round(doc.totalAmountFX * (Number(doc.exchangeRatePKR) || 0) * 100) / 100;
}

exportShipmentSchema.pre('save', async function autoExport() {
    const Model = mongoose.models.ExportShipment || mongoose.model('ExportShipment');
    const count = await Model.countDocuments();
    const n = count + 1;
    if (!this.exportRef) this.exportRef = `EXP-2026-${String(n).padStart(3, '0')}`;
    if (!this.piNumber) this.piNumber = `PI-2026-${String(n).padStart(3, '0')}`;
    if (!this.datePKT) this.datePKT = pktToday();
    recalcTotals(this);
});

const ExportShipment = mongoose.models.ExportShipment || mongoose.model('ExportShipment', exportShipmentSchema);
module.exports = ExportShipment;
