const express = require('express');
const mongoose = require('mongoose');

const EtpComplianceLog = require('../models/EtpComplianceLog');
const SafetyEquipment = require('../models/SafetyEquipment');
const SafetyIncident = require('../models/SafetyIncident');
const WorkPermit = require('../models/WorkPermit');
const LabRequisition = require('../models/LabRequisition');
const Inventory = require('../models/Inventory');
const { authenticate } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');
const { dispatchMillAlert } = require('../utils/alerts');

const router = express.Router();
router.use(authenticate);

function hasAnyEdit(user, keys) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return keys.some(k => rights.includes(k));
}

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

// ETP logs
router.get('/etp-logs', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.date) q.date = String(req.query.date);
    const data = await EtpComplianceLog.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/etp-logs', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['etp_log', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const log = await new EtpComplianceLog(applyScope({
        date: body.date || pktToday(),
        shift: body.shift || 'Shift A: Morning',
        outletWaterPH: Number(body.outletWaterPH),
        codMgPerL: Number(body.codMgPerL),
        bodMgPerL: Number(body.bodMgPerL),
        tssMgPerL: Number(body.tssMgPerL) || 0,
        flowRateM3Hr: Number(body.flowRateM3Hr) || 0,
        correctiveAction: String(body.correctiveAction || '').trim(),
        loggedBy: req.user.username
    }, req)).save();

    // Bridge 1: violation alert
    if (log.complianceStatus === 'Violation_Alert') {
        const msg = `ETP violation on ${log.date}: pH ${log.outletWaterPH}, COD ${log.codMgPerL}, BOD ${log.bodMgPerL}. Corrective action required.`;
        for (const right of ['ehs', 'lab_head', 'lab_requisition']) {
            // ehs_head is tariq; lab_head nadeem; superadmin arsal (handled by right? arsal is superadmin)
        }
        await pushNotification({ type: 'CORN_HOLD', title: 'ETP Violation Alert', message: msg, right: 'ehs', sourceModule: 'ehs', refType: 'etp-log', refId: log.logId, raisedBy: req.user.username, company: log.company });
        await pushNotification({ type: 'CORN_HOLD', title: 'ETP Violation Alert', message: msg, right: 'lab_head', sourceModule: 'ehs', refType: 'etp-log', refId: log.logId, raisedBy: req.user.username, company: log.company });

        // Automated Alert Engine: EPA wastewater violation -> WhatsApp/Email dispatch.
        try {
            await dispatchMillAlert({
                triggerEvent: 'ETP_EPA_Violation',
                recipientRole: 'ehsHead',
                recipientName: 'EHS Head',
                messageBody: `ETP Wastewater EPA Violation on ${log.date}: pH ${log.outletWaterPH}, COD ${log.codMgPerL}, BOD ${log.bodMgPerL}, TSS ${log.tssMgPerL}. Status: ${log.complianceStatus}. Corrective action: ${log.correctiveAction || 'pending'}.`,
                referenceDoc: log.logId,
                meta: { outletWaterPH: log.outletWaterPH, codMgPerL: log.codMgPerL, bodMgPerL: log.bodMgPerL, tssMgPerL: log.tssMgPerL, complianceStatus: log.complianceStatus }
            });
        } catch (alertError) {
            console.warn('[ALERT] ETP violation dispatch failed:', alertError.message);
        }
    }

    res.status(201).json(log.toObject());
}));

router.put('/etp-logs/:id/verify', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ehs_head', 'compliance_approve', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const log = await EtpComplianceLog.findOne({ logId: req.params.id });
    if (!log) return res.status(404).json({ message: 'Log not found.' });
    log.verifiedBy = req.user.username;
    if (req.body.correctiveAction) log.correctiveAction = req.body.correctiveAction;
    await log.save();
    res.json(log.toObject());
}));

// Safety equipment
router.get('/safety-equipment', asyncHandler(async (req, res) => {
    const data = await SafetyEquipment.find(scopeFilter(req)).sort({ equipCode: 1 }).lean();
    res.json({ data });
}));

// Incidents
router.get('/incidents', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    const data = await SafetyIncident.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/incidents', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['incident_report', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const inc = await new SafetyIncident(applyScope({
        date: body.date || pktToday(),
        locationZone: String(body.locationZone || '').trim(),
        severity: body.severity,
        description: String(body.description || '').trim(),
        injuredPersonName: String(body.injuredPersonName || '').trim(),
        reportedBy: req.user.username
    }, req)).save();
    res.status(201).json(inc.toObject());
}));

router.put('/incidents/:id/close', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ehs_head', 'compliance_approve', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const inc = await SafetyIncident.findOne({ incidentId: req.params.id });
    if (!inc) return res.status(404).json({ message: 'Incident not found.' });
    inc.status = 'Closed_Resolved';
    inc.closedBy = req.user.username;
    if (req.body.rootCause) inc.rootCause = req.body.rootCause;
    if (req.body.preventiveAction) inc.preventiveAction = req.body.preventiveAction;
    await inc.save();
    res.json(inc.toObject());
}));

// Work permits
router.get('/work-permits', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    const data = await WorkPermit.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/work-permits', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['permit_issue', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const wp = await new WorkPermit(applyScope({
        permitType: body.permitType,
        locationZone: String(body.locationZone || '').trim(),
        contractorOrTechName: String(body.contractorOrTechName || '').trim(),
        validFrom: body.validFrom || pktToday(),
        validUntil: body.validUntil || pktToday(),
        safetyChecklistVerified: !!body.safetyChecklistVerified,
        status: 'Pending_EHS_Head'
    }, req)).save();
    res.status(201).json(wp.toObject());
}));

router.put('/work-permits/:id/approve', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ehs_head', 'compliance_approve', 'permit_issue'])) return res.status(403).json({ message: 'Forbidden' });
    const wp = await WorkPermit.findOne({ permitNumber: req.params.id });
    if (!wp) return res.status(404).json({ message: 'Permit not found.' });
    if (!wp.safetyChecklistVerified) return res.status(409).json({ message: 'Safety checklist must be verified.' });
    wp.status = 'Approved_Active';
    wp.approvedBy = req.user.username;
    await wp.save();
    res.json(wp.toObject());
}));

// PPE requisitions (LabRequisition department ehs)
router.get('/ppe-requisitions', asyncHandler(async (req, res) => {
    const q = { department: 'ehs', ...scopeFilter(req) };
    if (req.query.status) q.status = String(req.query.status);
    const data = await LabRequisition.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/ppe-requisitions', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ppe_request', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length) return res.status(400).json({ message: 'Items required.' });
    const items = rawItems.map(r => ({ itemId: String(r.itemCode || r.itemId || '').trim(), itemName: String(r.itemName || '').trim(), qty: Number(r.qty) || 0 }));
    const User = require('../models/User').User;
    const reqDoc = await new LabRequisition(applyScope({
        id: `EHSPPE-${Date.now().toString().slice(-6)}`,
        requestedBy: req.user.sub,
        requestedByName: req.user.username,
        department: 'ehs',
        items,
        status: 'Pending_Head_Approval',
        notes: String(body.notes || '').trim()
    }, req)).save();
    await pushNotification({ type: 'MATERIAL_REQUEST', title: `EHS PPE request ${reqDoc.id}`, message: `${req.user.username} requested PPE gear. Awaiting EHS head approval.`, right: 'ehs', sourceModule: 'ehs', refType: 'ehs-ppe', refId: reqDoc.id, raisedBy: req.user.username, company: reqDoc.company });
    res.status(201).json(reqDoc.toObject());
}));

router.put('/ppe-requisitions/:id/approve', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ehs_head', 'compliance_approve', 'ehs'])) return res.status(403).json({ message: 'Forbidden' });
    const r = await LabRequisition.findOne({ id: req.params.id });
    if (!r) return res.status(404).json({ message: 'Requisition not found.' });
    if (r.status !== 'Pending_Head_Approval') return res.status(409).json({ message: `Status ${r.status}` });
    r.status = 'Approved_By_Head';
    r.approvedBy = req.user.sub;
    r.approvedByName = req.user.username;
    r.approvedAt = new Date();
    await r.save();
    await pushNotification({ type: 'MATERIAL_REQUEST', title: `PPE requisition approved - ${r.id}`, message: `${req.user.username} approved PPE requisition ${r.id}. Ready for store issuance.`, right: 'inventory', sourceModule: 'ehs', refType: 'ehs-ppe', refId: r.id, raisedBy: req.user.username, company: r.company });
    res.json(r.toObject());
}));

router.put('/ppe-requisitions/:id/issue', asyncHandler(async (req, res) => {
    if (!((req.user.rights||[]).includes('inventory') || (req.user.editRights||[]).includes('inventory'))) return res.status(403).json({ message: 'Forbidden' });
    const committed = await atomicOrRespond(req, res, async (session) => {
        const r = await LabRequisition.findOne({ id: req.params.id }).session(session);
        if (!r) throw httpError(404, 'Requisition not found.');
        if (r.status !== 'Approved_By_Head') throw httpError(409, `Status ${r.status}`);
        for (const it of r.items) {
            const inv = await Inventory.findOne({ code: it.itemId, ...scopeFilter(req) }).session(session);
            if (!inv) throw httpError(404, `Item ${it.itemId} not in store.`);
            if (Number(inv.qty) < Number(it.qty)) throw httpError(409, `Insufficient stock for ${it.itemId}.`);
            inv.qty = Number(inv.qty) - Number(it.qty);
            await inv.save({ session });
        }
        r.status = 'Issued_Pending_Acceptance';
        r.issuedBy = req.user.username;
        r.issuedAt = new Date();
        await r.save({ session });
        return { requisition: r.toObject() };
    }, 'EHS-PPE-ISSUE');
    if (!committed) return;
    res.json(committed);
}));

// KPI summary
router.get('/ehs-summary', asyncHandler(async (req, res) => {
    const assets = await SafetyEquipment.find(scopeFilter(req)).lean();
    const expiring = assets.filter(a => a.status !== 'Active_Valid').length;
    const permits = await WorkPermit.find(scopeFilter(req)).lean();
    const activePermits = permits.filter(p => p.status === 'Approved_Active').length;
    const etpToday = await EtpComplianceLog.findOne({ date: pktToday(), ...scopeFilter(req) }).sort({ createdAt: -1 }).lean();
    const etpStatus = etpToday ? etpToday.complianceStatus : 'N/A';
    const incidents = await SafetyIncident.find(scopeFilter(req)).lean();
    const openIncidents = incidents.filter(i => i.status === 'Open_Investigation').length;
    // days without lost-time injury: simple placeholder 365
    res.json({
        daysWithoutLostTimeInjury: 365,
        todayEtpComplianceStatus: etpStatus,
        expiringFireExtinguishers: expiring,
        activeWorkPermits: activePermits,
        openIncidents
    });
}));

module.exports = router;