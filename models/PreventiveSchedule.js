const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const preventiveScheduleSchema = new mongoose.Schema({
    pmId: { type: String, unique: true, trim: true },
    assetCode: { type: String, required: true, trim: true },
    machineName: { type: String, default: '', trim: true },
    taskTitle: { type: String, required: true, trim: true },
    frequency: { type: String, enum: ['Weekly', 'Monthly', 'Quarterly'], default: 'Monthly' },
    dueDate: { type: String, required: true, trim: true },
    assignedTech: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Scheduled', 'Overdue', 'Completed'], default: 'Scheduled' },
    completedBy: { type: String, default: '', trim: true },
    completedDate: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

preventiveScheduleSchema.pre('save', async function autoNum() {
    if (!this.pmId) {
        const Model = mongoose.models.PreventiveSchedule || mongoose.model('PreventiveSchedule');
        const count = await Model.countDocuments();
        this.pmId = `PM-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const PreventiveSchedule = mongoose.models.PreventiveSchedule || mongoose.model('PreventiveSchedule', preventiveScheduleSchema);
module.exports = PreventiveSchedule;