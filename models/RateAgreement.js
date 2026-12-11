/**
 * SUPPLIER RATE AGREEMENT (Corn Procurement - 3-Way Match leg 1).
 *
 * The agreed purchase rate per unit for a corn supplier, set by Procurement
 * (adeel) or the Admin. Finance's 3-Way Match engine converts the weighbridge
 * FINAL PAYABLE WEIGHT into the agreed unit and multiplies by this rate:
 *
 *   Maund (40 kg)  -> payableMaunds = finalPayableWeight / 40
 *   Ton   (1000 kg)-> payableTons   = finalPayableWeight / 1000
 *
 *   Total Payable Amount = quantity x ratePerUnit (PKR)
 *
 * Payment history (updated by the Finance "Approve & Disburse" action):
 *   totalPaidAmount - sum of every disbursed corn payment
 *   paymentCount    - number of disbursements
 */
const mongoose = require('mongoose');

const RATE_UNITS = ['Maund', 'Ton'];
const KG_PER_UNIT = { Maund: 40, Ton: 1000 };

const rateAgreementSchema = new mongoose.Schema({
    supplierName: { type: String, required: true, unique: true, trim: true, maxLength: 120 },
    unit: { type: String, enum: RATE_UNITS, default: 'Maund' },
    ratePerUnit: { type: Number, required: true, min: 0 },
    setBy: { type: String, default: '' },
    setAt: { type: Date, default: null },
    // Supplier payment ledger (updated on each disbursement).
    totalPaidAmount: { type: Number, default: 0, min: 0 },
    paymentCount: { type: Number, default: 0, min: 0 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const RateAgreement = mongoose.models.RateAgreement || mongoose.model('RateAgreement', rateAgreementSchema);
RateAgreement.UNITS = RATE_UNITS;
RateAgreement.KG_PER_UNIT = KG_PER_UNIT;

module.exports = RateAgreement;
