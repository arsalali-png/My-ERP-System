const mongoose = require('mongoose');
const crypto = require('crypto');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const dispatchChallanSchema = new mongoose.Schema({
    challanNumber: { type: String, unique: true, trim: true },
    soNumber: { type: String, required: true, trim: true },
    customerName: { type: String, default: '', trim: true },
    vehicleNumber: { type: String, default: '', trim: true },
    driverName: { type: String, default: '', trim: true },
    driverCnic: { type: String, default: '', trim: true },
    biltyNumber: { type: String, default: '', trim: true },
    loadedBy: { type: String, default: '', trim: true },
    gateOutBy: { type: String, default: '', trim: true },
    gateOutTime: { type: Date },
    qrVerificationCode: { type: String, unique: true, trim: true },
    status: {
        type: String,
        enum: ['Loading_Pending', 'Loaded_Ready_For_Gate', 'Dispatched_Completed'],
        default: 'Loading_Pending'
    },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

dispatchChallanSchema.pre('save', async function autoFields() {
    if (!this.challanNumber) {
        const Model = mongoose.models.DispatchChallan || mongoose.model('DispatchChallan');
        const count = await Model.countDocuments();
        this.challanNumber = `DC-2026-${String(count + 1).padStart(3, '0')}`;
    }
    if (!this.qrVerificationCode) {
        this.qrVerificationCode = crypto.randomBytes(16).toString('hex');
    }
});

const DispatchChallan = mongoose.models.DispatchChallan || mongoose.model('DispatchChallan', dispatchChallanSchema);
module.exports = DispatchChallan;