/**
 * Export Buyer - international customer directory for export trade (Export Patch 1).
 */
const mongoose = require('mongoose');

const exportBuyerSchema = new mongoose.Schema({
    buyerCode: { type: String, unique: true, trim: true, index: true },
    companyName: { type: String, required: true, trim: true },
    country: { type: String, default: '', trim: true },
    portOfDischarge: { type: String, default: '', trim: true },
    contactPerson: { type: String, default: '', trim: true },
    email: { type: String, default: '', trim: true },
    currency: { type: String, enum: ['USD', 'EUR', 'AED'], default: 'USD' },
    paymentTerm: { type: String, enum: ['Irrevocable LC', '100% Advance TT', '30% Advance / 70% CAD'], default: '100% Advance TT' },
    receivableForeignCurrency: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['Active', 'Hold'], default: 'Active', index: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

exportBuyerSchema.pre('save', async function autoBuyerCode() {
    if (this.buyerCode) return;
    const Model = mongoose.models.ExportBuyer || mongoose.model('ExportBuyer');
    const count = await Model.countDocuments();
    this.buyerCode = `EXP-CUST-${String(count + 1).padStart(3, '0')}`;
});

const ExportBuyer = mongoose.models.ExportBuyer || mongoose.model('ExportBuyer', exportBuyerSchema);
module.exports = ExportBuyer;
