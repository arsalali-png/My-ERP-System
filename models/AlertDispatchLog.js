const mongoose = require('mongoose');

const ALERT_STATUSES = ['Delivered_Simulated', 'Sent_Live_Webhook', 'Failed_Retry'];

const alertDispatchLogSchema = new mongoose.Schema({
    alertId: { type: String, unique: true, trim: true },
    timestampPKT: { type: Date, default: Date.now },
    channel: { type: String, enum: ['WhatsApp', 'Email', 'System_SMS'], default: 'WhatsApp', index: true },
    triggerEvent: { type: String, enum: ['Lab_Sample_Rejected', 'PO_High_Value_Approval', 'ETP_EPA_Violation', 'Emergency_Breakdown', 'Gate_Out_Dispatched', 'ALERT_TEST'], default: '', trim: true, index: true },
    recipientName: { type: String, default: '', trim: true },
    recipientPhoneOrEmail: { type: String, default: '', trim: true },
    messageBody: { type: String, default: '', trim: true, maxLength: 2000 },
    referenceDoc: { type: String, default: '', trim: true },
    deliveryStatus: { type: String, enum: ['Delivered_Simulated', 'Sent_Live_Webhook', 'Failed_Retry'], default: 'Delivered_Simulated', index: true },
    // Extra context stamped on live dispatches (e.g. truck / vendor / moisture).
    meta: { type: Object, default: {} },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

alertDispatchLogSchema.pre('save', async function autoNum() {
    if (!this.alertId) {
        const Model = mongoose.models.AlertDispatchLog || mongoose.model('AlertDispatchLog');
        const count = await Model.countDocuments();
        this.alertId = `ALT-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const AlertDispatchLog = mongoose.models.AlertDispatchLog || mongoose.model('AlertDispatchLog', alertDispatchLogSchema);

AlertDispatchLog.STATUSES = ALERT_STATUSES;

module.exports = AlertDispatchLog;
