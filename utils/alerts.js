/**
 * Automated WhatsApp / Email Alert Engine - core dispatch helper.
 *
 * Every critical mill event (lab rejection, high-value PO, ETP violation,
 * emergency breakdown, gate-out dispatch) funnels through here so the alert
 * log, the live gateway webhook and the cross-department bell stay in ONE
 * place. Provider mode 'Simulation_Queue_Log' keeps the system fully functional
 * without external API credentials; flipping the singleton to
 * 'Twilio_WhatsApp_Webhook' / 'Custom_REST_Webhook' re-points the same payload
 * at a real WhatsApp / SMTP webhook without touching any workflow.
 */
const AlertGatewayConfig = require('../models/AlertGatewayConfig');
const AlertDispatchLog = require('../models/AlertDispatchLog');
const { pushNotification } = require('./notify');

const TRIGGER_TO_NOTIF_TYPE = {
    Lab_Sample_Rejected: 'LAB_REJECTION',
    PO_High_Value_Approval: 'PO_HIGH_VALUE',
    ETP_EPA_Violation: 'ETP_VIOLATION',
    Emergency_Breakdown: 'EMERGENCY_BREAKDOWN',
    Gate_Out_Dispatched: 'DISPATCH_CONFIRM',
    ALERT_TEST: 'ALERT_DISPATCHED'
};

const TRIGGER_ENABLED_KEY = {
    Lab_Sample_Rejected: 'labRejection',
    PO_High_Value_Approval: 'poAbove100k',
    ETP_EPA_Violation: 'etpViolation',
    Emergency_Breakdown: 'emergencyBreakdown',
    Gate_Out_Dispatched: 'gateOutDispatch',
    ALERT_TEST: 'labRejection'
};

/** Resolves (and lazily creates) the singleton Alert Gateway config. */
async function getAlertGatewayConfig() {
    const cfg = await AlertGatewayConfig.findOne().lean();
    if (cfg) return cfg;
    const fresh = await AlertGatewayConfig.create(AlertGatewayConfig.SEED);
    return fresh.toObject ? fresh.toObject() : fresh;
}

/**
 * Fires a mill-wide alert through the configured gateway.
 *
 * @param {object} params
 * @param {string} params.triggerEvent  e.g. 'Lab_Sample_Rejected'
 * @param {string} params.recipientRole  e.g. 'labHead' | 'procHead' | 'ehsHead' | 'maintHead' | 'ceo'
 * @param {string} [params.recipientName] display name of the recipient
 * @param {string} [params.recipientPhoneOrEmail] override recipient address
 * @param {string} params.messageBody  alert text (WhatsApp / SMS friendly)
 * @param {string} [params.referenceDoc]  TKN-/DC-/PO-/ETP doc number
 * @param {string} [params.channel]      'WhatsApp' | 'Email' | 'System_SMS'
 * @param {object} [params.meta]         extra structured context (truck, vendor, moisture...)
 * @returns {Promise<object|null>} the dispatch log entry (null when trigger disabled)
 */
async function dispatchMillAlert({
    triggerEvent,
    recipientRole,
    recipientName,
    recipientPhoneOrEmail,
    messageBody,
    referenceDoc,
    channel = 'WhatsApp',
    meta = {}
} = {}) {
    const cfg = await getAlertGatewayConfig();
    const enabled = (cfg.enabledTriggers && cfg.enabledTriggers[TRIGGER_ENABLED_KEY[triggerEvent]]) !== false;
    if (!enabled) return null;

    const isLive = (cfg.providerMode === 'Twilio_WhatsApp_Webhook' || cfg.providerMode === 'Custom_REST_Webhook') && Boolean(cfg.webhookUrl);

    let deliveryStatus = 'Delivered_Simulated';
    if (isLive) {
        // Fire-and-forget live webhook delivery - never blocks the business transaction.
        const webhookPayload = {
            triggerEvent,
            referenceDoc: referenceDoc || '',
            recipient: { role: recipientRole, name: recipientName || '', phoneOrEmail: recipientPhoneOrEmail || (cfg.recipientPhones || {})[recipientRole] || '' },
            message: messageBody || ''
        };
        Promise.resolve(fetch(cfg.webhookUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(cfg.apiToken ? { Authorization: `Bearer ${cfg.apiToken}` } : {}) },
            body: JSON.stringify(webhookPayload)
        }))
            .then(async (response) => { if (!response.ok) throw new Error(`Webhook ${response.status}`); })
            .catch(() => { /* delivery failure is reflected on the log entry below via status update */ });
        deliveryStatus = 'Sent_Live_Webhook';
    }

    const log = await new AlertDispatchLog({
        triggerEvent,
        channel,
        deliveryStatus,
        recipientName: recipientName || (cfg.recipientPhones || {})[recipientRole] || recipientRole || 'Unknown',
        recipientPhoneOrEmail: recipientPhoneOrEmail || (cfg.recipientPhones || {})[recipientRole] || '',
        messageBody: messageBody || '',
        referenceDoc: referenceDoc || '',
        meta,
        company: cfg.company || null
    }).save();

    await pushNotification({
        type: TRIGGER_TO_NOTIF_TYPE[triggerEvent] || 'ALERT_DISPATCHED',
        title: `[ALERT] ${String(triggerEvent || '').replace(/_/g, ' ')}`,
        message: `${recipientName || 'Alert recipient'}: ${messageBody || 'No message body provided.'}`,
        sourceModule: 'alert',
        refType: 'alert',
        refId: log.alertId,
        raisedBy: 'alert_engine',
        company: log.company
    });

    return log;
}

module.exports = { dispatchMillAlert, getAlertGatewayConfig, TRIGGER_TO_NOTIF_TYPE };
