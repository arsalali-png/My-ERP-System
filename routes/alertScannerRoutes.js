const express = require('express');
const mongoose = require('mongoose');

const CornToken = require('../models/CornToken');
const DispatchChallan = require('../models/DispatchChallan');
const PurchaseOrder = require('../models/PurchaseOrder');
const WorkPermit = require('../models/WorkPermit');
const FinishedGoodsStock = require('../models/FinishedGoodsStock');
const ExportShipment = require('../models/ExportShipment');
const VisitorPass = require('../models/VisitorPass');
const ContractorEntry = require('../models/ContractorEntry');
const AlertGatewayConfig = require('../models/AlertGatewayConfig');
const AlertDispatchLog = require('../models/AlertDispatchLog');
const { dispatchMillAlert } = require('../utils/alerts');
const { asyncHandler, httpError } = require('../utils/helpers');
const { scopeFilter } = require('../middleware/tenant');
const { authenticate, hasRight, hasEditRight, requireSuperAdmin } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');

const router = express.Router();
router.use(authenticate);

const API = '/api/v1';

function userCanDo(user, right) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.rights) ? user.rights : [];
    const editRights = Array.isArray(user.editRights) ? user.editRights : [];
    return rights.includes(right) || editRights.includes(right);
}

function buildScannerActions(user, doc, type) {
    const actions = [];
    const tn = doc.tokenNumber || doc.challanNumber || doc.permitNumber || doc.poNumber || doc.id || '';

    if (type === 'corn_token') {
        const status = doc.status;
        const tokenNumber = doc.tokenNumber;
        const base = `${API}/corn/tokens/${tokenNumber}`;
        if (userCanDo(user, 'corn_sample') && ['Awaiting_Sample_Collection', 'Sample1_Pending_Lab'].includes(status)) {
            actions.push({ id: 'collect_sample', label: 'Log 3kg Sample Collected', method: 'PUT', endpoint: `${base}/collect-sample`, payload: {} });
        }
        if (userCanDo(user, 'warehouse')) {
            if (status === 'Pending_Warehouse_Allocation') {
                actions.push({ id: 'assign_silo', label: 'Assign Silo & Record Gross/Tare Weight', method: 'PUT', endpoint: `${API}/corn/tokens/${tokenNumber}/allocate`, payload: { location: doc.warehouseAllocation?.location || 'Silo 1', stackNumber: doc.warehouseAllocation?.stackNumber || '' } });
            }
            if (['Unloading_In_Progress', 'Ready_For_Tare_Weight'].includes(status)) {
                actions.push({ id: 'unloading_complete', label: 'Complete Unloading & Proceed', method: 'PUT', endpoint: `${API}/corn/tokens/${tokenNumber}/unloading-complete`, payload: {} });
            }
        }
        if (userCanDo(user, 'gate')) {
            if (['Ready_For_Tare_Weight', 'Partial_Rejected_To_Tare', 'Initial_Rejected'].includes(status)) {
                actions.push({ id: 'authorize_gate_out', label: 'Authorize Gate Out & Print Final Pass', method: 'PUT', endpoint: `${API}/corn/tokens/${tokenNumber}/gate-out`, payload: { verifiedToken: tokenNumber } });
            }
        }
    }

    if (type === 'dispatch_challan') {
        const challanNumber = doc.challanNumber;
        const base = `${API}/sales/dispatch-challans/${challanNumber}`;
        if (userCanDo(user, 'warehouse') && doc.status === 'Loading_Pending') {
            actions.push({ id: 'confirm_loaded', label: 'Confirm Truck Loaded', method: 'PUT', endpoint: `${base}/loaded`, payload: {} });
        }
        if (userCanDo(user, 'gate') && doc.status === 'Loaded_Ready_For_Gate') {
            actions.push({ id: 'authorize_gate_out', label: 'Authorize Gate Out & Print Final Pass', method: 'PUT', endpoint: `${base}/gate-out`, payload: {} });
        }
    }

    if (type === 'work_permit') {
        const permitNumber = doc.permitNumber;
        const base = `${API}/ehs/work-permits/${permitNumber}`;
        if (userCanDo(user, 'ehs_head') || userCanDo(user, 'ehs')) {
            actions.push({ id: 'approve_permit', label: 'Approve Work Permit', method: 'PUT', endpoint: `${base}/approve`, payload: {} });
        }
    }

    if (type === 'visitor_pass') {
        // Visitor badge scan at the gate -> instant Check-Out for Security/Gate.
        const passNumber = doc.passNumber;
        const canBadge = userCanDo(user, 'security') || userCanDo(user, 'badge_issue') || userCanDo(user, 'gate') || userCanDo(user, 'visitor_checkin');
        if (canBadge && doc.status === 'Inside_Premises') {
            actions.push({ id: 'visitor_check_out', label: 'Check Out & Return Badge', method: 'PUT', endpoint: `${API}/security/visitors/${encodeURIComponent(passNumber)}/check-out`, payload: {} });
        }
    }

    if (type === 'contractor_entry') {
        const contractorPassId = doc.contractorPassId;
        const canApprove = userCanDo(user, 'security') || userCanDo(user, 'contractor_approve') || userCanDo(user, 'security_head');
        if (canApprove && doc.status === 'Pending_EHS_And_Security') {
            actions.push({ id: 'contractor_approve', label: 'Approve Contractor', method: 'PUT', endpoint: `${API}/security/contractors/${encodeURIComponent(contractorPassId)}/approve`, payload: {} });
        }
    }

    if (type === 'export_shipment') {
        const exportRef = doc.exportRef;
        const base = `${API}/export/shipments/${encodeURIComponent(exportRef)}`;
        const canStuff = userCanDo(user, 'inventory') || userCanDo(user, 'warehouse');
        const canGate = userCanDo(user, 'gate') || userCanDo(user, 'shipment_clear');
        if (canStuff && doc.status === 'PI_Approved_Awaiting_Stuffing') {
            actions.push({ id: 'confirm_stuffed', label: 'Confirm Container Stuffed & Sealed', method: 'PUT', endpoint: `${base}/confirm-stuffed`, payload: {} });
        }
        if (canGate && doc.status === 'Container_Loaded_At_Warehouse') {
            actions.push({ id: 'authorize_export_gate_out', label: 'Authorize Export Container Gate Out', method: 'PUT', endpoint: `${base}/gate-out`, payload: {} });
        }
    }

    return actions;
}

// ---------------------------------------------------------------------------
// QR CODE RESOLVE - scan -> document -> role specific instant action
// ---------------------------------------------------------------------------
router.post('/resolve', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const rawCode = String(body.code || body.qrCode || body.tokenNumber || body.challanNumber || '').trim();
    if (!rawCode) return res.status(400).json({ message: 'A scanned QR code or manual code is required.' });

    const code = rawCode.toUpperCase();
    let type = '';
    let doc = null;

    if (code.startsWith('TKN-')) {
        type = 'corn_token';
        doc = await CornToken.findOne({ tokenNumber: code }).lean();
    } else if (code.startsWith('DC-')) {
        type = 'dispatch_challan';
        doc = await DispatchChallan.findOne({ challanNumber: code }).lean();
    } else if (code.startsWith('PO-')) {
        type = 'purchase_order';
        doc = await PurchaseOrder.find({ $or: [{ poNumber: code }, { id: code }] }).sort({ createdAt: -1 }).limit(1).lean();
    } else if (code.startsWith('PTW-')) {
        type = 'work_permit';
        doc = await WorkPermit.findOne({ permitNumber: code }).lean();
    } else if (code.startsWith('VST-')) {
        type = 'visitor_pass';
        doc = await VisitorPass.findOne({ passNumber: code }).lean();
    } else if (code.startsWith('CNT-')) {
        type = 'contractor_entry';
        doc = await ContractorEntry.findOne({ contractorPassId: code }).lean();
    } else if (code.startsWith('EXP-') || code.startsWith('PI-')) {
        type = 'export_shipment';
        doc = await ExportShipment.findOne(code.startsWith('EXP-') ? { exportRef: code } : { piNumber: code }).lean();
    }

    if (!doc) {
        return res.status(404).json({ message: `No live document matched QR code "${rawCode}".`, code: rawCode });
    }

    const gateway = await AlertGatewayConfig.findOne().lean();
    const config = gateway || await AlertGatewayConfig.create(AlertGatewayConfig.SEED);
    await AlertGatewayConfig.updateOne({ _id: config._id }, { $inc: { scannedCount: 1 } });

    const actions = buildScannerActions(req.user, doc, type);
    res.json({ type, code, scannedCount: config.scannedCount, document: doc, actions });
}));

// ---------------------------------------------------------------------------
// ALERT DISPATCH LOG - list / retry / test
// ---------------------------------------------------------------------------
router.get('/alerts', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.triggerEvent) q.triggerEvent = String(req.query.triggerEvent);
    if (req.query.status) q.deliveryStatus = String(req.query.status);
    const data = await AlertDispatchLog.find(q).sort({ timestampPKT: -1, createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/alerts/test', requireSuperAdmin, asyncHandler(async (req, res) => {
    const log = await dispatchMillAlert({
        triggerEvent: 'ALERT_TEST',
        recipientRole: 'ceo',
        recipientName: req.user.username,
        recipientPhoneOrEmail: (req.user && req.user.phone) || undefined,
        messageBody: `Test alert from Matco ERP Alert Gateway - ${new Date().toISOString()}`,
        referenceDoc: 'SYSTEM-TEST',
        channel: 'WhatsApp'
    });
    res.status(201).json(log);
}));

router.put('/alerts/:id/retry', requireSuperAdmin, asyncHandler(async (req, res) => {
    const log = await AlertDispatchLog.findOne({ alertId: req.params.id });
    if (!log) return res.status(404).json({ message: 'Alert log not found.' });
    const gateway = await AlertGatewayConfig.findOne().lean();
    const config = gateway || await AlertGatewayConfig.create(AlertGatewayConfig.SEED);
    log.deliveryStatus = config.providerMode === 'Simulation_Queue_Log' ? 'Delivered_Simulated' : 'Failed_Retry';
    await log.save();
    res.json(log.toObject());
}));

router.get('/alerts/summary', asyncHandler(async (req, res) => {
    const todayPKT = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const pktDayStart = new Date(Date.UTC(todayPKT.getUTCFullYear(), todayPKT.getUTCMonth(), todayPKT.getUTCDate()) - (5 * 60 * 60 * 1000));
    const todayAlerts = await AlertDispatchLog.countDocuments({ timestampPKT: { $gte: pktDayStart } });
    const failedAlerts = await AlertDispatchLog.countDocuments({ deliveryStatus: 'Failed_Retry' });
    const gateway = await AlertGatewayConfig.findOne().lean();
    const config = gateway || await AlertGatewayConfig.create(AlertGatewayConfig.SEED);
    res.json({
        alertsDispatchedToday: todayAlerts,
        failedAlerts,
        totalAlerts: await AlertDispatchLog.countDocuments({}),
        scansProcessed: config.scannedCount || 0,
        activeWebhookMode: config.providerMode !== 'Simulation_Queue_Log'
    });
}));

// ---------------------------------------------------------------------------
// ALERT GATEWAY SETTINGS - SUPERADMIN ONLY
// ---------------------------------------------------------------------------
router.get('/gateway-config', asyncHandler(async (req, res) => {
    const config = await AlertGatewayConfig.findOne().lean();
    res.json({ data: config || AlertGatewayConfig.SEED });
}));

router.put('/gateway-config', requireSuperAdmin, asyncHandler(async (req, res) => {
    const body = req.body || {};
    const config = await AlertGatewayConfig.findOneAndUpdate(
        {},
        {
            $set: {
                providerMode: body.providerMode || 'Simulation_Queue_Log',
                webhookUrl: body.webhookUrl || '',
                apiToken: body.apiToken || '',
                defaultCountryCode: body.defaultCountryCode || '+92',
                enabledTriggers: {
                    labRejection: body.enabledTriggers?.labRejection !== undefined ? body.enabledTriggers.labRejection : true,
                    poAbove100k: body.enabledTriggers?.poAbove100k !== undefined ? body.enabledTriggers.poAbove100k : true,
                    etpViolation: body.enabledTriggers?.etpViolation !== undefined ? body.enabledTriggers.etpViolation : true,
                    emergencyBreakdown: body.enabledTriggers?.emergencyBreakdown !== undefined ? body.enabledTriggers.emergencyBreakdown : true,
                    gateOutDispatch: body.enabledTriggers?.gateOutDispatch !== undefined ? body.enabledTriggers.gateOutDispatch : true
                },
                recipientPhones: {
                    ceo: body.recipientPhones?.ceo || '0300-0000000',
                    labHead: body.recipientPhones?.labHead || '0300-0000001',
                    procHead: body.recipientPhones?.procHead || '0300-0000002',
                    ehsHead: body.recipientPhones?.ehsHead || '0300-0000003',
                    maintHead: body.recipientPhones?.maintHead || '0300-0000004'
                }
            }
        },
        { new: true, upsert: true }
    );
    res.json({ data: config });
}));

module.exports = router;
