const mongoose = require('mongoose');

const ALERT_TRIGGER_EVENTS = [
    'Lab_Sample_Rejected',
    'PO_High_Value_Approval',
    'ETP_EPA_Violation',
    'Emergency_Breakdown',
    'Gate_Out_Dispatched',
    'ALERT_TEST'
];

const ALERT_CHANNELS = ['WhatsApp', 'Email', 'System_SMS'];

const alertGatewayConfigSchema = new mongoose.Schema({
    providerMode: {
        type: String,
        enum: ['Simulation_Queue_Log', 'Twilio_WhatsApp_Webhook', 'Custom_REST_Webhook'],
        default: 'Simulation_Queue_Log',
        index: true
    },
    webhookUrl: { type: String, default: '', trim: true },
    apiToken: { type: String, default: '', trim: true },
    defaultCountryCode: { type: String, default: '+92', trim: true },
    enabledTriggers: {
        labRejection: { type: Boolean, default: true },
        poAbove100k: { type: Boolean, default: true },
        etpViolation: { type: Boolean, default: true },
        emergencyBreakdown: { type: Boolean, default: true },
        gateOutDispatch: { type: Boolean, default: true }
    },
    recipientPhones: {
        ceo: { type: String, default: '0300-0000000' },
        labHead: { type: String, default: '0300-0000001' },
        procHead: { type: String, default: '0300-0000002' },
        ehsHead: { type: String, default: '0300-0000003' },
        maintHead: { type: String, default: '0300-0000004' }
    },
    // Running counter of successfully resolved QR scans (scanner command center KPI).
    scannedCount: { type: Number, default: 0, min: 0 },

    company: { type: String, default: null, index: true }
}, { timestamps: true });

const AlertGatewayConfig = mongoose.models.AlertGatewayConfig || mongoose.model('AlertGatewayConfig', alertGatewayConfigSchema);

AlertGatewayConfig.SEED = {
    providerMode: 'Simulation_Queue_Log',
    webhookUrl: '',
    apiToken: '',
    defaultCountryCode: '+92',
    enabledTriggers: {
        labRejection: true,
        poAbove100k: true,
        etpViolation: true,
        emergencyBreakdown: true,
        gateOutDispatch: true
    },
    recipientPhones: {
        ceo: '0300-0000000',
        labHead: '0300-0000001',
        procHead: '0300-0000002',
        ehsHead: '0300-0000003',
        maintHead: '0300-0000004'
    },
    scannedCount: 0
};

module.exports = AlertGatewayConfig;
module.exports.TRIGGER_EVENTS = ALERT_TRIGGER_EVENTS;
module.exports.ALERT_CHANNELS = ALERT_CHANNELS;
module.exports.AlertGatewayConfigSchema = alertGatewayConfigSchema;
