/**
 * Security & Gate Pass Management (Patch 1).
 *   Visitor Pass (CNIC-based) + Contractor Entry + Security Blacklist.
 *   CNIC blacklist guard on every check-in; host-department live notification.
 */
const express = require('express');

const VisitorPass = require('../models/VisitorPass');
const ContractorEntry = require('../models/ContractorEntry');
const SecurityBlacklist = require('../models/SecurityBlacklist');
const ContractorAttendance = require('../models/ContractorAttendance');
const SecurityPatrolLog = require('../models/SecurityPatrolLog');
const WorkPermit = require('../models/WorkPermit');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

const SECURITY_RIGHTS = ['security', 'visitor_checkin', 'gate', 'badge_issue'];

function normalizeCnic(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 13) return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
    return String(raw || '').trim();
}

// ---------------------------------------------------------------------------
// VISITOR PASS
// ---------------------------------------------------------------------------

// GET /visitors - list visitor passes (scoped)
router.get('/visitors', requireRight('security'), asyncHandler(async (req, res) => {
    const data = await VisitorPass.find(scopeFilter(req)).sort({ checkInTimePKT: -1 }).lean();
    res.json({ data });
}));

// GET /visitors/inside - live roster of visitors currently inside premises
router.get('/visitors/inside', requireAnyRight(...SECURITY_RIGHTS, 'security_view', 'hr'), asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);
    await sweepVisitorOverstay(scope);   // Patch 3: auto-flag overstay
    const data = await VisitorPass.find({ ...scope, status: { $in: ['Inside_Premises', 'Overstay_Alert'] } }).sort({ checkInTimePKT: -1 }).lean();
    res.json({ data });
}));

// POST /visitors/check-in - register + check in a visitor
router.post('/visitors/check-in', requireAnyRight('security', 'visitor_checkin', 'gate'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const cnic = normalizeCnic(body.cnic);
    if (!body.visitorName || !cnic) throw httpError(400, 'visitorName and cnic are required.');

    // BRIDGE 1: CNIC blacklist guard - block + red alert
    const blacklisted = await SecurityBlacklist.findOne({ cnic });
    if (blacklisted) {
        await pushNotification({
            type: 'SECURITY_BLACKLIST_BLOCK',
            title: `BLACKLIST BLOCK - ${blacklisted.personName || cnic}`,
            message: `Visitor check-in BLOCKED for CNIC ${cnic}. Reason: ${blacklisted.reason || 'security blacklist'}. Attempted by ${req.user.username}.`,
            right: 'security', sourceModule: 'security', refType: 'blacklist', refId: cnic, raisedBy: req.user.username, company: null
        });
        await pushNotification({
            type: 'SECURITY_BLACKLIST_BLOCK',
            title: `BLACKLIST BLOCK - ${blacklisted.personName || cnic}`,
            message: `Visitor check-in BLOCKED for CNIC ${cnic}. Reason: ${blacklisted.reason || 'security blacklist'}.`,
            right: null, dept: null, sourceModule: 'security', refType: 'blacklist', refId: cnic, raisedBy: req.user.username, company: null
        });
        await writeAudit(req, 'BLACKLIST_BLOCK', 'visitor-pass', cnic, { visitorName: body.visitorName });
        return res.status(403).json({ message: `CNIC ${cnic} is on the security blacklist - check-in blocked.`, blacklisted });
    }

    const pass = await new VisitorPass(applyScope({
        visitorName: String(body.visitorName).trim(),
        cnic,
        phone: String(body.phone || '').trim(),
        companyOrOrganization: String(body.companyOrOrganization || body.company || '').trim(),
        purposeOfVisit: body.purposeOfVisit || 'Vendor / Mandi Meeting',
        hostDepartment: body.hostDepartment || 'Procurement',
        hostPersonName: String(body.hostPersonName || '').trim(),
        vehiclePlateNo: String(body.vehiclePlateNo || '').trim(),
        badgeNumber: String(body.badgeNumber || '').trim(),
        itemsCarriedIn: String(body.itemsCarriedIn || '').trim(),
        checkInTimePKT: body.checkInTimePKT ? new Date(body.checkInTimePKT) : new Date(),
        status: 'Inside_Premises',
        checkedInBy: req.user.username
    }, req)).save();

    // BRIDGE 2: host-department live notification
    await pushNotification({
        type: 'VISITOR_CHECKIN',
        title: `Visitor Checked In - ${pass.passNumber}`,
        message: `${pass.visitorName}${pass.companyOrOrganization ? ' (' + pass.companyOrOrganization + ')' : ''} checked in for ${pass.hostDepartment} - ${pass.hostPersonName || 'host'}. Pass ${pass.passNumber}. Badge ${pass.badgeNumber}.`,
        right: null, dept: pass.hostDepartment, sourceModule: 'security', refType: 'visitor-pass', refId: pass.passNumber, raisedBy: req.user.username, company: pass.company
    });

    await writeAudit(req, 'VISITOR_CHECKIN', 'visitor-pass', pass.passNumber, { visitorName: pass.visitorName, hostDepartment: pass.hostDepartment });
    res.status(201).json(pass.toObject());
}));

// PUT /visitors/:id/check-out - check out & return badge
router.put('/visitors/:id/check-out', requireAnyRight('security', 'visitor_checkin', 'gate', 'badge_issue'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const pass = await VisitorPass.findOne({ $or: [{ passNumber: id }, { badgeNumber: id }] });
    if (!pass) return res.status(404).json({ message: 'Visitor pass not found.' });
    if (pass.status === 'Checked_Out') return res.status(409).json({ message: 'Visitor already checked out.' });
    pass.checkOutTimePKT = new Date();
    pass.status = 'Checked_Out';
    pass.checkedOutBy = req.user.username;
    await pass.save();
    await pushNotification({
        type: 'VISITOR_CHECKOUT', title: `Visitor Checked Out - ${pass.passNumber}`,
        message: `${pass.visitorName} checked out; badge ${pass.badgeNumber} returned.`,
        right: 'security', sourceModule: 'security', refType: 'visitor-pass', refId: pass.passNumber, raisedBy: req.user.username, company: pass.company
    });
    await writeAudit(req, 'VISITOR_CHECKOUT', 'visitor-pass', pass.passNumber, { checkedOutBy: req.user.username });
    res.json(pass.toObject());
}));

// ---------------------------------------------------------------------------
// CONTRACTOR ENTRY
// ---------------------------------------------------------------------------

router.get('/contractors', requireRight('security'), asyncHandler(async (req, res) => {
    const data = await ContractorEntry.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/contractors', requireAnyRight('security', 'gate'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const cnic = normalizeCnic(body.cnic);
    // Patch 2: workZone + validity window required; contractors start UNCLEARED.
    if (!body.workerName || !body.companyName || !cnic) throw httpError(400, 'companyName, workerName and cnic are required.');
    if (!body.workZone || !String(body.workZone).trim()) throw httpError(400, 'workZone is required.');
    if (!body.validFrom || !String(body.validFrom).trim()) throw httpError(400, 'validFrom is required (YYYY-MM-DD).');
    if (!body.validUntil || !String(body.validUntil).trim()) throw httpError(400, 'validUntil is required (YYYY-MM-DD).');
    const blacklisted = await SecurityBlacklist.findOne({ cnic });
    if (blacklisted) return res.status(403).json({ message: `CNIC ${cnic} is on the security blacklist - contractor blocked.`, blacklisted });

    const entry = await new ContractorEntry(applyScope({
        companyName: String(body.companyName).trim(),
        workerName: String(body.workerName).trim(),
        cnic,
        phone: String(body.phone || '').trim(),
        workZone: String(body.workZone).trim(),
        validFrom: body.validFrom,
        validUntil: body.validUntil,
        ehsInductionCompleted: false,                       // EHS must verify first
        ehsVerifiedBy: '',
        linkedWorkPermitNo: String(body.linkedWorkPermitNo || '').trim(),
        status: 'Pending_EHS_And_Security'                  // then CSO approves
    }, req)).save();

    // Patch 2 BRIDGE: queue card + live notification to EHS & Safety Compliance
    await pushNotification({
        type: 'CONTRACTOR_INDUCTION', title: `Contractor Safety Induction - ${entry.contractorPassId}`,
        message: `${entry.workerName} (${entry.companyName}) registered for ${entry.workZone}. EHS to verify induction & PPE.`,
        right: 'ehs', sourceModule: 'security', refType: 'contractor-entry', refId: entry.contractorPassId, raisedBy: req.user.username, company: entry.company
    });

    await writeAudit(req, 'CONTRACTOR_REQUEST', 'contractor-entry', entry.contractorPassId, { workerName: entry.workerName });
    res.status(201).json(entry.toObject());
}));

// PUT /contractors/:id/ehs-induction - EHS confirms safety induction & PPE (tariq.ehs / salman.safety / SUPERADMIN)
router.put('/contractors/:id/ehs-induction', requireAnyRight('ehs', 'ehs_head'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const entry = await ContractorEntry.findOne({ contractorPassId: id });
    if (!entry) return res.status(404).json({ message: 'Contractor entry not found.' });
    if (entry.status === 'Revoked_Expired') return res.status(409).json({ message: 'Contractor pass is revoked/expired.' });

    // Boiler House / Silo Area -> verify linked active WorkPermit (PTW-2026-XXX), if provided
    const linkedPermitNo = String((req.body && req.body.linkedWorkPermitNo) || entry.linkedWorkPermitNo || '').trim();
    if (['Boiler House', 'Silo Area'].includes(entry.workZone) && linkedPermitNo) {
        const permit = await WorkPermit.findOne({ permitNumber: linkedPermitNo }).lean();
        if (!permit || permit.status !== 'Approved_Active') {
            return res.status(409).json({ message: `Linked work permit ${linkedPermitNo} is not Approved_Active.` });
        }
        entry.linkedWorkPermitNo = linkedPermitNo;
    } else if (linkedPermitNo) {
        entry.linkedWorkPermitNo = linkedPermitNo;
    }

    entry.ehsInductionCompleted = true;
    entry.ehsVerifiedBy = req.user.username;
    await entry.save();
    await pushNotification({
        type: 'CONTRACTOR_INDUCTION', title: `Safety Induction Verified - ${entry.contractorPassId}`,
        message: `${entry.workerName} (${entry.companyName}) induction & PPE verified by ${req.user.username}. Awaiting CSO gate-pass approval.`,
        right: 'security', sourceModule: 'ehs', refType: 'contractor-entry', refId: entry.contractorPassId, raisedBy: req.user.username, company: entry.company
    });
    await writeAudit(req, 'CONTRACTOR_EHS_INDUCTION', 'contractor-entry', entry.contractorPassId, { by: req.user.username });
    res.json(entry.toObject());
}));

// PUT /contractors/:id/approve - CSO gate-pass approval (security_head / contractor_approve / SUPERADMIN)
router.put('/contractors/:id/approve', requireAnyRight('security_head', 'contractor_approve'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const entry = await ContractorEntry.findOne({ contractorPassId: id });
    if (!entry) return res.status(404).json({ message: 'Contractor entry not found.' });
    // Patch 2: BOTH EHS induction AND CSO approval are required
    if (!entry.ehsInductionCompleted) return res.status(409).json({ message: 'EHS safety induction must be completed before gate-pass approval.' });
    entry.status = 'Active_Cleared';
    entry.approvedBy = req.user.username;
    await entry.save();
    await pushNotification({
        type: 'CONTRACTOR_CLEARANCE', title: `Contractor Cleared - ${entry.contractorPassId}`,
        message: `${entry.workerName} (${entry.companyName}) cleared for ${entry.workZone}.`,
        right: 'security', sourceModule: 'security', refType: 'contractor-entry', refId: entry.contractorPassId, raisedBy: req.user.username, company: entry.company
    });
    await writeAudit(req, 'CONTRACTOR_APPROVE', 'contractor-entry', entry.contractorPassId, { approvedBy: req.user.username });
    res.json(entry.toObject());
}));

// ---------------------------------------------------------------------------
// NIGHT SHIFT PATROL LOGS (Patch 3) - Shift Patrol & Perimeter Logbook
// ---------------------------------------------------------------------------
router.get('/patrols', requireRight('security'), asyncHandler(async (req, res) => {
    const data = await SecurityPatrolLog.find(scopeFilter(req)).sort({ timestampPKT: -1 }).limit(500).lean();
    res.json({ data });
}));

router.post('/patrols', requireRight('security'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const log = await new SecurityPatrolLog({
        datePKT: body.datePKT || undefined,
        shift: body.shift || 'Shift C: Night',
        checkpointZone: body.checkpointZone || 'Main Gate & Weighbridge',
        status: body.status || 'All_Clear_Secure',
        remarks: String(body.remarks || '').trim(),
        loggedBy: req.user.username,
        timestampPKT: body.timestampPKT ? new Date(body.timestampPKT) : new Date(),
        company: (req.user && req.user.company) || null
    }).save();

    // Patch 3 BRIDGE: boundary-light fault -> maintenance alert to electrical + chief maintenance
    if (log.status === 'Boundary_Light_Fault') {
        await pushNotification({
            type: 'MAINTENANCE_ALERT', title: `Boundary Light Fault - ${log.patrolId}`,
            message: `Patrol at ${log.checkpointZone} reported boundary-light fault. ${log.remarks}`,
            right: 'maintenance', sourceModule: 'security', refType: 'patrol-log', refId: log.patrolId, raisedBy: req.user.username, company: log.company
        });
    }

    await writeAudit(req, 'PATROL_LOG', 'patrol-log', log.patrolId, { zone: log.checkpointZone, status: log.status });
    res.status(201).json(log.toObject());
}));

router.get('/patrols/:id', requireRight('security'), asyncHandler(async (req, res) => {
    const log = await SecurityPatrolLog.findOne({ patrolId: req.params.id }).lean();
    if (!log) return res.status(404).json({ message: 'Patrol log not found.' });
    res.json(log);
}));

router.put('/patrols/:id', requireRight('security'), asyncHandler(async (req, res) => {
    const log = await SecurityPatrolLog.findOne({ patrolId: req.params.id });
    if (!log) return res.status(404).json({ message: 'Patrol log not found.' });
    const body = req.body || {};
    for (const f of ['shift', 'checkpointZone', 'status', 'remarks', 'datePKT']) if (body[f] !== undefined) log[f] = body[f];
    await log.save();
    if (log.status === 'Boundary_Light_Fault') {
        await pushNotification({ type: 'MAINTENANCE_ALERT', title: `Boundary Light Fault - ${log.patrolId}`, message: `Patrol at ${log.checkpointZone} reported boundary-light fault. ${log.remarks}`, right: 'maintenance', sourceModule: 'security', refType: 'patrol-log', refId: log.patrolId, raisedBy: req.user.username, company: log.company });
    }
    await writeAudit(req, 'PATROL_UPDATE', 'patrol-log', log.patrolId, { status: log.status });
    res.json(log.toObject());
}));

// ---------------------------------------------------------------------------
// VISITOR OVERSTAY ESCALATION (Patch 3)
// ---------------------------------------------------------------------------
async function sweepVisitorOverstay(scope) {
    const nowMs = new Date().getTime();
    const nowPKT = new Date(nowMs + 5 * 60 * 60 * 1000);
    const pktHour = nowPKT.getUTCHours();
    const today = nowPKT.toISOString().slice(0, 10);
    const inside = await VisitorPass.find({ ...(scope || {}), status: 'Inside_Premises' });
    const newly = [];
    for (const v of inside) {
        const checkInMs = new Date(v.checkInTimePKT).getTime();
        const checkInPKTDate = new Date(checkInMs + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const hoursInside = (nowMs - checkInMs) / 3600000;
        const past18 = pktHour >= 18 && checkInPKTDate === today;   // still inside past 18:00 PKT
        const over8 = hoursInside >= 8;                              // exceeding 8 hours
        if (past18 || over8) {
            v.status = 'Overstay_Alert';
            await v.save();
            await pushNotification({
                type: 'VISITOR_OVERSTAY', title: `Visitor Overstay - ${v.passNumber}`,
                message: `${v.visitorName} still on premises${over8 ? ' (>8h)' : ' past 18:00 PKT'}. Pass ${v.passNumber}. Badge ${v.badgeNumber}.`,
                right: 'security', sourceModule: 'security', refType: 'visitor-pass', refId: v.passNumber, raisedBy: 'system', company: v.company
            });
            newly.push(v.toObject());
        }
    }
    return newly;
}

// POST /overstay-check - run the overstay sweep on demand
router.post('/overstay-check', requireAnyRight('security', 'security_view', 'gate'), asyncHandler(async (req, res) => {
    const flagged = await sweepVisitorOverstay(scopeFilter(req));
    res.json({ flagged, count: flagged.length });
}));

// ---------------------------------------------------------------------------
// SECURITY BLACKLIST
// ---------------------------------------------------------------------------

router.get('/blacklist', requireRight('blacklist_manage'), asyncHandler(async (req, res) => {
    const data = await SecurityBlacklist.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/blacklist', requireRight('blacklist_manage'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const cnic = normalizeCnic(body.cnic);
    if (!cnic) throw httpError(400, 'cnic is required.');
    const entry = await new SecurityBlacklist({
        cnic, personName: String(body.personName || '').trim(), reason: String(body.reason || '').trim(),
        flaggedBy: req.user.username, company: (req.user && req.user.company) || null
    }).save();
    await writeAudit(req, 'BLACKLIST_ADD', 'security-blacklist', entry.cnic, { personName: entry.personName });
    res.status(201).json(entry.toObject());
}));

router.delete('/blacklist/:cnic', requireRight('blacklist_manage'), asyncHandler(async (req, res) => {
    const cnic = normalizeCnic(decodeURIComponent(req.params.cnic));
    const r = await SecurityBlacklist.deleteOne({ cnic });
    await writeAudit(req, 'BLACKLIST_REMOVE', 'security-blacklist', cnic, {});
    res.json({ removed: r.deletedCount > 0 });
}));

// ---------------------------------------------------------------------------
// CONTRACTOR DAILY GATE IN / OUT ATTENDANCE (Patch 2) - 'security' (bilal.guard)
// ---------------------------------------------------------------------------

function pktTodayStr() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

// POST /contractors/:id/gate-in - log daily entry for an Active_Cleared contractor
router.post('/contractors/:id/gate-in', requireAnyRight('security', 'gate'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const entry = await ContractorEntry.findOne({ contractorPassId: id });
    if (!entry) return res.status(404).json({ message: 'Contractor entry not found.' });

    // expired pass -> revoke + block
    const today = pktTodayStr();
    if (entry.validUntil && today > entry.validUntil) {
        entry.status = 'Revoked_Expired';
        await entry.save();
        return res.status(403).json({ message: `Contractor pass expired (${entry.validUntil}); entry blocked.`, status: 'Revoked_Expired' });
    }
    if (entry.status !== 'Active_Cleared') return res.status(403).json({ message: `Contractor not cleared (${entry.status}); entry blocked.` });

    const rec = await new ContractorAttendance({
        contractorPassId: entry.contractorPassId, workerName: entry.workerName, companyName: entry.companyName,
        cnic: entry.cnic, workZone: entry.workZone, datePKT: today, checkInTimePKT: new Date(), checkedInBy: req.user.username, company: entry.company
    }).save();
    await writeAudit(req, 'CONTRACTOR_GATE_IN', 'contractor-entry', entry.contractorPassId, { by: req.user.username });
    res.status(201).json(rec.toObject());
}));

// PUT /contractors/:id/gate-out - log daily exit
router.put('/contractors/:id/gate-out', requireAnyRight('security', 'gate'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const entry = await ContractorEntry.findOne({ contractorPassId: id });
    if (!entry) return res.status(404).json({ message: 'Contractor entry not found.' });
    const today = pktTodayStr();
    const rec = await ContractorAttendance.findOne({ contractorPassId: id, datePKT: today, checkOutTimePKT: null }).sort({ checkInTimePKT: -1 });
    if (!rec) return res.status(404).json({ message: 'No open gate-in for today.' });
    rec.checkOutTimePKT = new Date();
    rec.checkedOutBy = req.user.username;
    await rec.save();
    await writeAudit(req, 'CONTRACTOR_GATE_OUT', 'contractor-entry', id, { by: req.user.username });
    res.json(rec.toObject());
}));

// GET /contractors/attendance - daily contractor attendance log
router.get('/contractors/attendance', requireAnyRight('security', 'gate', 'security_view'), asyncHandler(async (req, res) => {
    const data = await ContractorAttendance.find(scopeFilter(req)).sort({ checkInTimePKT: -1 }).limit(500).lean();
    res.json({ data });
}));

// ---------------------------------------------------------------------------
// PENDING CONTRACTOR SAFETY INDUCTIONS (EHS panel) + KPI SUMMARY
// ---------------------------------------------------------------------------
router.get('/contractors/pending-inductions', requireAnyRight('ehs', 'ehs_head', 'security', 'security_view'), asyncHandler(async (req, res) => {
    const data = await ContractorEntry.find({ ...scopeFilter(req), ehsInductionCompleted: false, status: 'Pending_EHS_And_Security' }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// ---------------------------------------------------------------------------
// KPI SUMMARY
// ---------------------------------------------------------------------------
router.get('/summary', requireAnyRight(...SECURITY_RIGHTS, 'security_view'), asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);
    await sweepVisitorOverstay(scope);   // Patch 3
    const today = new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const [inside, todayIn, activeContractors, blacklistBlocks, totalToday, overstay] = await Promise.all([
        VisitorPass.countDocuments({ ...scope, status: { $in: ['Inside_Premises', 'Overstay_Alert'] } }),
        VisitorPass.countDocuments({ ...scope, datePKT: today }),
        ContractorEntry.countDocuments({ ...scope, status: 'Active_Cleared' }),
        require('../models/Notification').countDocuments({ type: 'SECURITY_BLACKLIST_BLOCK', createdAt: { $gte: new Date(new Date().getTime() - 24 * 60 * 60 * 1000) } }),
        VisitorPass.countDocuments({ ...scope, datePKT: today }),
        VisitorPass.countDocuments({ ...scope, status: 'Overstay_Alert' })
    ]);
    res.json({ visitorsInside: inside, todayCheckIns: todayIn, activeContractors, blacklistBlocks24h: blacklistBlocks, todayTotal: totalToday, overstayAlerts: overstay });
}));

module.exports = router;
