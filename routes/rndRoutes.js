/**
 * R&D & Customer CAPA (Patch 1).
 *   RndFormulationTrial + CustomerCapaTicket.
 *   Commercialization handover -> Production + Sales; Lab QC read access.
 */
const express = require('express');

const RndFormulationTrial = require('../models/RndFormulationTrial');
const CustomerCapaTicket = require('../models/CustomerCapaTicket');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

// ---------------------------------------------------------------------------
// FORMULATION TRIALS
// ---------------------------------------------------------------------------
// read: rnd OR lab_head (nadeem.tahir Lab QC benchmarking)
router.get('/trials', requireAnyRight('rnd', 'rnd_view', 'lab_head'), asyncHandler(async (req, res) => {
    const data = await RndFormulationTrial.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.get('/trials/:id', requireAnyRight('rnd', 'rnd_view', 'lab_head'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const trial = await RndFormulationTrial.findOne({ trialCode: id }).lean();
    if (!trial) return res.status(404).json({ message: 'Trial not found.' });
    res.json(trial);
}));

// POST /trials - sara.rnd logs a lab-scale trial
router.post('/trials', requireAnyRight('rnd', 'trial_create'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    if (!body.targetClientName) throw httpError(400, 'targetClientName is required.');
    const trial = await new RndFormulationTrial(applyScope({
        targetClientName: String(body.targetClientName).trim(),
        industrySegment: body.industrySegment || 'Biscuit & Confectionery',
        productBase: body.productBase || 'Modified Corn Starch',
        recipeComposition: String(body.recipeComposition || '').trim(),
        targetViscosityBU: Number(body.targetViscosityBU) || 0,
        actualViscosityBU: Number(body.actualViscosityBU) || 0,
        moisturePercent: Number(body.moisturePercent) || 0,
        sampleDispatchedToClient: Boolean(body.sampleDispatchedToClient),
        courierTrackingNo: String(body.courierTrackingNo || '').trim(),
        clientFeedback: body.clientFeedback || 'Pending_Trial',
        status: 'In_Lab_Trial',
        createdBy: req.user.username
    }, req)).save();
    await writeAudit(req, 'CREATE', 'rnd-trial', trial.trialCode, { targetClientName: trial.targetClientName });
    res.status(201).json(trial.toObject());
}));

// PUT /trials/:id - update trial params / sample dispatch / client feedback
router.put('/trials/:id', requireAnyRight('rnd', 'trial_create'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const trial = await RndFormulationTrial.findOne({ trialCode: id });
    if (!trial) return res.status(404).json({ message: 'Trial not found.' });
    const body = req.body || {};
    for (const f of ['targetViscosityBU', 'actualViscosityBU', 'moisturePercent', 'recipeComposition', 'courierTrackingNo', 'clientFeedback', 'sampleDispatchedToClient', 'industrySegment', 'productBase', 'targetClientName']) if (body[f] !== undefined) trial[f] = body[f];
    await trial.save();
    await writeAudit(req, 'UPDATE', 'rnd-trial', trial.trialCode, {});
    res.json(trial.toObject());
}));

// PUT /trials/:id/submit - submit for head approval
router.put('/trials/:id/submit', requireAnyRight('rnd', 'trial_create'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const trial = await RndFormulationTrial.findOne({ trialCode: id });
    if (!trial) return res.status(404).json({ message: 'Trial not found.' });
    trial.status = 'Submitted_For_Head_Approval';
    await trial.save();
    res.json(trial.toObject());
}));

// PUT /trials/:id/approve - Head approves commercial formula -> Commercial_Ready + notify Production & Sales
router.put('/trials/:id/approve', requireAnyRight('rnd_head', 'formula_approve'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const trial = await RndFormulationTrial.findOne({ trialCode: id });
    if (!trial) return res.status(404).json({ message: 'Trial not found.' });
    if (trial.status !== 'Submitted_For_Head_Approval' && trial.status !== 'In_Lab_Trial') return res.status(409).json({ message: `Trial is ${trial.status}.` });
    trial.status = 'Commercial_Ready';
    trial.approvedBy = req.user.username;
    trial.clientFeedback = trial.clientFeedback === 'Pending_Trial' ? 'Client_Approved_Commercialize' : trial.clientFeedback;
    await trial.save();

    // Commercialization handover -> Production Head + Sales Manager
    await pushNotification({
        type: 'RND_COMMERCIAL_READY', title: `Commercial Formula Ready - ${trial.trialCode}`,
        message: `${trial.productBase} for ${trial.targetClientName} approved commercial-ready by ${req.user.username}. Production can run commercial batches; Sales can quote.`,
        right: 'production', sourceModule: 'rnd', refType: 'rnd-trial', refId: trial.trialCode, raisedBy: req.user.username, company: trial.company
    });
    await pushNotification({
        type: 'RND_COMMERCIAL_READY', title: `Commercial Formula Ready - ${trial.trialCode}`,
        message: `${trial.productBase} for ${trial.targetClientName} approved commercial-ready by ${req.user.username}. Production can run commercial batches; Sales can quote.`,
        right: 'sales', sourceModule: 'rnd', refType: 'rnd-trial', refId: trial.trialCode, raisedBy: req.user.username, company: trial.company
    });

    await writeAudit(req, 'APPROVE', 'rnd-trial', trial.trialCode, { approvedBy: req.user.username });
    res.json(trial.toObject());
}));

// ---------------------------------------------------------------------------
// CUSTOMER CAPA
// ---------------------------------------------------------------------------
router.get('/capa', requireAnyRight('rnd', 'rnd_view', 'lab_head'), asyncHandler(async (req, res) => {
    const data = await CustomerCapaTicket.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/capa', requireAnyRight('rnd', 'capa_log', 'sales', 'export'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const t = await new CustomerCapaTicket(applyScope({
        customerName: String(body.customerName || '').trim(),
        linkedOrderOrExportRef: String(body.linkedOrderOrExportRef || '').trim(),
        linkedBatchNumber: String(body.linkedBatchNumber || '').trim(),
        complaintCategory: body.complaintCategory || 'High Moisture / Caking',
        severity: body.severity || 'Minor',
        description: String(body.description || '').trim(),
        rootCauseAnalysis: String(body.rootCauseAnalysis || '').trim(),
        correctiveAction: String(body.correctiveAction || '').trim(),
        preventiveAction: String(body.preventiveAction || '').trim(),
        assignedDepartment: body.assignedDepartment || 'R&D',
        status: 'Open_Investigation',
        loggedBy: req.user.username
    }, req)).save();
    await writeAudit(req, 'CREATE', 'capa', t.capaId, { severity: t.severity, category: t.complaintCategory });

    // Patch 2 BRIDGE: automated department escalation
    await escalateCapa(t, req.user.username);
    res.status(201).json(t.toObject());
}));

async function escalateCapa(t, raisedBy) {
    const map = { 'Production': 'production', 'Lab & QC': 'lab_head', 'Warehouse': 'warehouse', 'R&D': 'rnd' };
    const right = map[t.assignedDepartment] || 'rnd';
    await pushNotification({
        type: 'CAPA_TICKET', title: `Customer CAPA - ${t.capaId}`,
        message: `CAPA ${t.capaId} (${t.severity}) for ${t.customerName} assigned to ${t.assignedDepartment}. Category: ${t.complaintCategory}. Linked: ${t.linkedOrderOrExportRef || '-'} / batch ${t.linkedBatchNumber || '-'}.`,
        right, sourceModule: 'rnd', refType: 'capa', refId: t.capaId, raisedBy, company: t.company
    });
    // Critical recall risk -> immediate SUPERADMIN alert
    if (t.severity === 'Critical_Recall_Risk') {
        await pushNotification({
            type: 'CAPA_TICKET', title: `CRITICAL RECALL RISK - ${t.capaId}`,
            message: `Critical recall-risk CAPA ${t.capaId} for ${t.customerName}. Batch ${t.linkedBatchNumber || '-'}. Immediate review required.`,
            right: null, dept: null, sourceModule: 'rnd', refType: 'capa', refId: t.capaId, raisedBy, company: t.company
        });
    }
}

router.put('/capa/:id', requireAnyRight('rnd', 'capa_log', 'rnd_head', 'capa_close', 'production', 'lab_head', 'lab_requisition', 'warehouse', 'inventory'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const t = await CustomerCapaTicket.findOne({ capaId: id });
    if (!t) return res.status(404).json({ message: 'CAPA ticket not found.' });
    const body = req.body || {};
    // Patch 2: two-step CAPA - only verify-close via PUT /capa/:id/close.
    for (const f of ['rootCauseAnalysis', 'correctiveAction', 'preventiveAction', 'assignedDepartment', 'severity']) if (body[f] !== undefined) t[f] = body[f];
    if (body.status !== undefined) {
        // assigned dept / sara can mark Action_Implemented but NOT Verified_Closed
        if (body.status === 'Verified_Closed') return res.status(403).json({ message: 'Use PUT /capa/:id/close to verify & close CAPA.' });
        if (!['Open_Investigation', 'Action_Implemented'].includes(body.status)) return res.status(400).json({ message: 'Invalid status.' });
        t.status = body.status;
    }
    await t.save();
    await writeAudit(req, 'UPDATE', 'capa', t.capaId, {});
    res.json(t.toObject());
}));

// PUT /capa/:id/close - Head closes CAPA
router.put('/capa/:id/close', requireAnyRight('rnd_head', 'capa_close'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const t = await CustomerCapaTicket.findOne({ capaId: id });
    if (!t) return res.status(404).json({ message: 'CAPA ticket not found.' });
    t.status = 'Verified_Closed';
    t.closedBy = req.user.username;
    await t.save();
    await pushNotification({ type: 'CAPA_CLOSED', title: `CAPA Closed - ${t.capaId}`, message: `Customer complaint CAPA ${t.capaId} closed by ${req.user.username}.`, right: 'rnd', sourceModule: 'rnd', refType: 'capa', refId: t.capaId, raisedBy: req.user.username, company: t.company });
    await writeAudit(req, 'CLOSE', 'capa', t.capaId, { closedBy: req.user.username });
    res.json(t.toObject());
}));

// ---------------------------------------------------------------------------
// KPI SUMMARY
// ---------------------------------------------------------------------------
router.get('/summary', requireAnyRight('rnd', 'rnd_view', 'lab_head'), asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);
    const [activeTrials, commercialReady, submitted, openCapa, samplesAwaiting, capaClosed] = await Promise.all([
        RndFormulationTrial.countDocuments({ ...scope, status: 'In_Lab_Trial' }),
        RndFormulationTrial.countDocuments({ ...scope, status: 'Commercial_Ready' }),
        RndFormulationTrial.countDocuments({ ...scope, status: 'Submitted_For_Head_Approval' }),
        CustomerCapaTicket.countDocuments({ ...scope, status: { $ne: 'Verified_Closed' } }),
        RndFormulationTrial.countDocuments({ ...scope, sampleDispatchedToClient: true, clientFeedback: { $in: ['Pending_Trial', 'Sample_Sent'] } }),
        CustomerCapaTicket.countDocuments({ ...scope, status: 'Verified_Closed' })
    ]);
    res.json({ activeTrials, commercialReady, submitted, openCapa, samplesAwaitingFeedback: samplesAwaiting, capaClosed });
}));

module.exports = router;
