const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const sparePartSchema = new mongoose.Schema({
    itemCode: { type: String, trim: true },
    itemName: { type: String, trim: true },
    qty: { type: Number, default: 0, min: 0 },
    reqId: { type: String, default: '', trim: true }
}, { _id: false });

const maintenanceTicketSchema = new mongoose.Schema({
    ticketNumber: { type: String, unique: true, trim: true },
    assetCode: { type: String, required: true, trim: true },
    machineName: { type: String, default: '', trim: true },
    section: { type: String, default: '', trim: true },
    faultType: { type: String, enum: ['Mechanical', 'Electrical / PLC', 'Boiler / Steam', 'Instrumentation'], required: true },
    priority: { type: String, enum: ['Emergency_Stop', 'Urgent', 'Routine'], default: 'Routine' },
    description: { type: String, default: '', trim: true },
    reportedBy: { type: String, default: '', trim: true },
    assignedTo: { type: String, default: '', trim: true },
    breakdownStartTime: { type: Date, default: Date.now },
    resolvedTime: { type: Date },
    downtimeMinutes: { type: Number, default: 0, min: 0 },
    sparePartsUsed: [sparePartSchema],
    rootCauseAndFix: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Open_Breakdown', 'In_Progress_Awaiting_Parts', 'Resolved_Pending_Signoff', 'Closed_Operational'], default: 'Open_Breakdown' },
    closedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

maintenanceTicketSchema.pre('save', async function autoNum() {
    if (!this.ticketNumber) {
        const Model = mongoose.models.MaintenanceTicket || mongoose.model('MaintenanceTicket');
        const count = await Model.countDocuments();
        this.ticketNumber = `MNT-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const MaintenanceTicket = mongoose.models.MaintenanceTicket || mongoose.model('MaintenanceTicket', maintenanceTicketSchema);
module.exports = MaintenanceTicket;