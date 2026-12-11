const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const vehicleTripLogSchema = new mongoose.Schema({
    tripId: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    assetCode: { type: String, required: true, trim: true },
    assetName: { type: String, default: '', trim: true },
    driverName: { type: String, default: '', trim: true },
    purpose: { type: String, enum: ['Finished Goods Delivery', 'Mandi Corn Pickup', 'Store / Local Purchase', 'Staff Shuttle'], default: 'Finished Goods Delivery' },
    linkedDispatchChallan: { type: String, default: '', trim: true },
    routeFromTo: { type: String, default: '', trim: true },
    startReading: { type: Number, default: 0, min: 0 },
    endReading: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ['On_Route', 'Completed_Gate_In'], default: 'On_Route' },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

vehicleTripLogSchema.pre('save', async function autoNum() {
    if (!this.date) this.date = pktToday();
    if (!this.tripId) {
        const Model = mongoose.models.VehicleTripLog || mongoose.model('VehicleTripLog');
        const count = await Model.countDocuments();
        this.tripId = `TRP-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const VehicleTripLog = mongoose.models.VehicleTripLog || mongoose.model('VehicleTripLog', vehicleTripLogSchema);
module.exports = VehicleTripLog;