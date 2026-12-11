/**
 * Gate Outward pass (material leaving the site).
 * `id` is the printed pass number, e.g. GOUT-1234.
 */
const mongoose = require('mongoose');

const gateOutwardSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },
    timestamp: { type: String, default: '' },
    dispatchDept: { type: String, default: '' },
    passType: { type: String, default: '' },
    isReturnable: { type: Boolean, default: false },
    receiverName: { type: String, default: '' },
    receiverAddress: { type: String, default: '' },
    carrierName: { type: String, default: '' },
    trackingNo: { type: String, default: '' },
    purpose: { type: String, default: '' },
    authorizedBy: { type: String, default: '' },
    itemName: { type: String, default: '' },
    itemCode: { type: String, default: '' },
    qty: { type: Number, default: 0, min: 0 },
    returnDate: { type: String, default: '' },
    status: { type: String, default: '' },
    returnedTimestamp: { type: String, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const GateOutward = mongoose.models.GateOutward || mongoose.model('GateOutward', gateOutwardSchema);

module.exports = GateOutward;