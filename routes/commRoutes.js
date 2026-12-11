const express = require('express');
const mongoose = require('mongoose');

const MillNotice = require('../models/MillNotice');
const DepartmentSop = require('../models/DepartmentSop');
const ShiftHandover = require('../models/ShiftHandover');
const { authenticate } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

function hasRight(user, right) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return rights.includes(right);
}

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

// Notices
router.get('/notices', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.targetAudience) q.targetAudience = String(req.query.targetAudience);
    const data = await MillNotice.find(q).sort({ isPinned: -1, postedAtPKT: -1 }).lean();
    res.json({ data });
}));

router.get('/notices/pinned', asyncHandler(async (req, res) => {
    const q = { isPinned: true, ...scopeFilter(req) };
    const data = await MillNotice.find(q).sort({ postedAtPKT: -1 }).lean();
    // filter expired
    const today = pktToday();
    const active = data.filter(n => !n.expiresOn || n.expiresOn >= today);
    res.json({ data: active });
}));

router.post('/notices', asyncHandler(async (req, res) => {
    if (!hasRight(req.user, 'comm_publish') && req.user.role !== 'SUPERADMIN') return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const notice = await new MillNotice(applyScope({
        title: String(body.title || '').trim(),
        category: body.category || 'General_Announcement',
        targetAudience: body.targetAudience || 'ALL_MILL',
        content: String(body.content || '').trim(),
        isPinned: !!body.isPinned,
        postedBy: req.user.username,
        postedByRole: req.user.role,
        postedAtPKT: new Date(),
        expiresOn: body.expiresOn || ''
    }, req)).save();

    // Bridge 3: targeted circular notification
    const target = notice.targetAudience;
    if (target && target !== 'ALL_MILL') {
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `New circular: ${notice.title}`,
            message: `${req.user.username} posted a circular for ${target}: ${notice.title}`,
            dept: target,
            sourceModule: 'comm',
            refType: 'mill-notice',
            refId: notice.noticeId,
            raisedBy: req.user.username,
            company: notice.company
        });
    } else {
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `New circular: ${notice.title}`,
            message: `${req.user.username} posted a mill-wide circular: ${notice.title}`,
            sourceModule: 'comm',
            refType: 'mill-notice',
            refId: notice.noticeId,
            raisedBy: req.user.username,
            company: notice.company
        });
    }

    res.status(201).json(notice.toObject());
}));

router.put('/notices/:id/acknowledge', asyncHandler(async (req, res) => {
    const notice = await MillNotice.findOne({ noticeId: req.params.id });
    if (!notice) return res.status(404).json({ message: 'Notice not found.' });
    if (!notice.acknowledgedBy.includes(req.user.username)) {
        notice.acknowledgedBy.push(req.user.username);
        await notice.save();
    }
    res.json(notice.toObject());
}));

// SOPs
router.get('/sops', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.department) q.department = String(req.query.department);
    const data = await DepartmentSop.find(q).sort({ sopCode: 1 }).lean();
    res.json({ data });
}));

router.post('/sops', asyncHandler(async (req, res) => {
    if (!hasRight(req.user, 'comm_publish') && req.user.role !== 'SUPERADMIN') return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const sop = await new DepartmentSop(applyScope({
        department: String(body.department || '').trim(),
        title: String(body.title || '').trim(),
        version: body.version || 'v1.0',
        procedureSteps: String(body.procedureSteps || '').trim(),
        safetyPrecautions: String(body.safetyPrecautions || '').trim(),
        approvedBy: req.user.username,
        lastUpdatedPKT: pktToday()
    }, req)).save();
    res.status(201).json(sop.toObject());
}));

// Shift handovers
router.get('/handovers', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.department) q.department = String(req.query.department);
    if (req.user.role !== 'SUPERADMIN' && !req.query.department) {
        // default to user's dept
        q.department = req.user.dept;
    }
    if (req.query.date) q.date = String(req.query.date);
    const data = await ShiftHandover.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/handovers', asyncHandler(async (req, res) => {
    if (!hasRight(req.user, 'handover_log')) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const ho = await new ShiftHandover(applyScope({
        date: body.date || pktToday(),
        department: String(body.department || req.user.dept).trim(),
        fromShift: body.fromShift,
        toShift: body.toShift,
        runningStatusSummary: String(body.runningStatusSummary || '').trim(),
        pendingTasksForNextShift: String(body.pendingTasksForNextShift || '').trim(),
        equipmentOrTrucksOnHold: String(body.equipmentOrTrucksOnHold || '').trim(),
        handedOverBy: req.user.username
    }, req)).save();

    // notification to department
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Shift handover - ${ho.department}`,
        message: `${req.user.username} submitted ${ho.fromShift} -> ${ho.toShift} handover for ${ho.department}.`,
        dept: ho.department,
        sourceModule: 'comm',
        refType: 'shift-handover',
        refId: ho.handoverId,
        raisedBy: req.user.username,
        company: ho.company
    });

    res.status(201).json(ho.toObject());
}));

router.put('/handovers/:id/accept', asyncHandler(async (req, res) => {
    if (!hasRight(req.user, 'handover_log')) return res.status(403).json({ message: 'Forbidden' });
    const ho = await ShiftHandover.findOne({ handoverId: req.params.id });
    if (!ho) return res.status(404).json({ message: 'Handover not found.' });
    if (ho.acceptedByNextShift) return res.status(409).json({ message: 'Already accepted.' });
    ho.acceptedByNextShift = req.user.username;
    ho.acceptedAtPKT = new Date();
    await ho.save();
    res.json(ho.toObject());
}));

// Summary KPI
router.get('/comm-summary', asyncHandler(async (req, res) => {
    const notices = await MillNotice.find(scopeFilter(req)).lean();
    const pinned = notices.filter(n => n.isPinned).length;
    const unread = notices.filter(n => !(n.acknowledgedBy || []).includes(req.user.username)).length;
    const sops = await DepartmentSop.find(scopeFilter(req)).lean();
    const handovers = await ShiftHandover.find(scopeFilter(req)).lean();
    const pending = handovers.filter(h => !h.acceptedByNextShift).length;
    res.json({
        activePinnedCirculars: pinned,
        unreadNoticesForMe: unread,
        departmentSopsCount: sops.length,
        pendingShiftHandovers: pending
    });
}));

module.exports = router;