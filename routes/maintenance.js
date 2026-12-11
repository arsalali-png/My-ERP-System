const express = require('express');
const mongoose = require('mongoose');

const PlantAsset = require('../models/PlantAsset');
const MaintenanceTicket = require('../models/MaintenanceTicket');
const PreventiveSchedule = require('../models/PreventiveSchedule');
const LabRequisition = require('../models/LabRequisition');
const PurchaseDemand = require('../models/PurchaseDemand');
const Inventory = require('../models/Inventory');
const { authenticate, requireRight, requireAnyEditRight, hasEditRight } = require('../middleware/auth');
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

// ---------------------------------------------------------------------------
// ASSETS
// ---------------------------------------------------------------------------
router.get('/assets', asyncHandler(async (req, res) => {
    const data = await PlantAsset.find(scopeFilter(req)).sort({ assetCode: 1 }).lean();
    res.json({ data });
}));

router.post('/assets', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['maintenance_head', 'maint_approve', 'maintenance'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await new PlantAsset(applyScope({
        machineName: String(body.machineName || '').trim(),
        section: body.section,
        manufacturer: String(body.manufacturer || '').trim(),
        criticality: body.criticality || 'Normal',
        status: body.status || 'Operational',
        lastServiceDate: body.lastServiceDate || '',
        nextServiceDueDate: body.nextServiceDueDate || ''
    }, req)).save();
    res.status(201).json(asset.toObject());
}));

// ---------------------------------------------------------------------------
// TICKETS
// ---------------------------------------------------------------------------
router.get('/tickets', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    if (req.query.priority) q.priority = String(req.query.priority);
    const data = await MaintenanceTicket.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/tickets', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ticket_work', 'maintenance', 'maintenance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await PlantAsset.findOne({ assetCode: body.assetCode });
    const ticket = await new MaintenanceTicket(applyScope({
        assetCode: String(body.assetCode || '').trim(),
        machineName: asset ? asset.machineName : String(body.machineName || '').trim(),
        section: asset ? asset.section : String(body.section || '').trim(),
        faultType: body.faultType,
        priority: body.priority || 'Routine',
        description: String(body.description || '').trim(),
        reportedBy: req.user.username,
        assignedTo: String(body.assignedTo || '').trim(),
        breakdownStartTime: body.breakdownStartTime ? new Date(body.breakdownStartTime) : new Date()
    }, req)).save();

    // Bridge 1: Emergency stop -> asset stopped + notify production
    if (ticket.priority === 'Emergency_Stop' && asset) {
        asset.status = 'Breakdown_Stopped';
        await asset.save();
        await pushNotification({
            type: 'CORN_HOLD',
            title: `MACHINE DOWN - ${asset.machineName}`,
            message: `${req.user.username} logged Emergency_Stop ticket ${ticket.ticketNumber} on ${asset.machineName}. Machine offline.`,
            right: 'production',
            sourceModule: 'maintenance',
            refType: 'maintenance-ticket',
            refId: ticket.ticketNumber,
            raisedBy: req.user.username,
            company: ticket.company
        });
    }

    // Automated Alert Engine: emergency machine breakdown -> WhatsApp/Email dispatch.
    if (ticket.priority === 'Emergency_Stop') {
        try {
            await dispatchMillAlert({
                triggerEvent: 'Emergency_Breakdown',
                recipientRole: 'maintHead',
                recipientName: 'Maintenance Head',
                messageBody: `Emergency Breakdown (${ticket.priority}) on ${asset ? asset.machineName : 'Unknown Machine'} - section ${ticket.section || 'N/A'}. Ticket ${ticket.ticketNumber} logged by ${req.user.username}. Immediate maintenance response required.`,
                referenceDoc: ticket.ticketNumber,
                meta: { machineName: asset ? asset.machineName : '', section: ticket.section, priority: ticket.priority, ticketNumber: ticket.ticketNumber }
            });
        } catch (alertError) {
            console.warn('[ALERT] Emergency breakdown dispatch failed:', alertError.message);
        }
    }

    res.status(201).json(ticket.toObject());
}));

router.put('/tickets/:id/progress', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ticket_work', 'maintenance', 'maintenance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const t = await MaintenanceTicket.findOne({ $or: [{ ticketNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] });
    if (!t) return res.status(404).json({ message: 'Ticket not found.' });
    if (req.body.status) t.status = req.body.status;
    if (req.body.assignedTo) t.assignedTo = req.body.assignedTo;
    if (req.body.rootCauseAndFix) t.rootCauseAndFix = req.body.rootCauseAndFix;
    await t.save();
    res.json(t.toObject());
}));

router.put('/tickets/:id/close', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['maintenance_head', 'maint_approve'])) return res.status(403).json({ message: 'Forbidden' });
    const committed = await atomicOrRespond(req, res, async (session) => {
        const t = await MaintenanceTicket.findOne({ $or: [{ ticketNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] }).session(session);
        if (!t) throw httpError(404, 'Ticket not found.');
        if (t.status === 'Closed_Operational') throw httpError(409, 'Already closed.');
        const asset = await PlantAsset.findOne({ assetCode: t.assetCode }).session(session);
        const resolved = new Date();
        t.resolvedTime = resolved;
        const mins = Math.round((resolved.getTime() - new Date(t.breakdownStartTime).getTime()) / 60000);
        t.downtimeMinutes = mins > 0 ? mins : 0;
        t.status = 'Closed_Operational';
        t.closedBy = req.user.username;
        if (req.body.rootCauseAndFix) t.rootCauseAndFix = req.body.rootCauseAndFix;
        await t.save({ session });

        if (asset) {
            asset.status = 'Operational';
            asset.totalDowntimeHours = (Number(asset.totalDowntimeHours) || 0) + (t.downtimeMinutes / 60);
            asset.lastServiceDate = pktToday();
            await asset.save({ session });
        }

        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Machine back online - ${t.machineName}`,
            message: `Ticket ${t.ticketNumber} closed by ${req.user.username}. Downtime ${t.downtimeMinutes} min. ${t.machineName} operational.`,
            right: 'production',
            sourceModule: 'maintenance',
            refType: 'maintenance-ticket',
            refId: t.ticketNumber,
            raisedBy: req.user.username,
            company: t.company
        }, session);

        return { ticket: t.toObject(), asset: asset ? asset.toObject() : null };
    }, 'MAINT-CLOSE');
    if (!committed) return;
    res.json(committed);
}));

// ---------------------------------------------------------------------------
// PREVENTIVE SCHEDULES
// ---------------------------------------------------------------------------
router.get('/pm-schedules', asyncHandler(async (req, res) => {
    const data = await PreventiveSchedule.find(scopeFilter(req)).sort({ dueDate: 1 }).lean();
    res.json({ data });
}));

router.post('/pm-schedules', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['maintenance_head', 'maint_approve', 'maintenance'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await PlantAsset.findOne({ assetCode: body.assetCode });
    const pm = await new PreventiveSchedule(applyScope({
        assetCode: String(body.assetCode || '').trim(),
        machineName: asset ? asset.machineName : String(body.machineName || '').trim(),
        taskTitle: String(body.taskTitle || '').trim(),
        frequency: body.frequency || 'Monthly',
        dueDate: body.dueDate,
        assignedTech: String(body.assignedTech || '').trim(),
        status: 'Scheduled'
    }, req)).save();
    res.status(201).json(pm.toObject());
}));

router.put('/pm-schedules/:id/complete', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['ticket_work', 'maintenance', 'maintenance_head'])) return res.status(403).json({ message: 'Forbidden' });
    const pm = await PreventiveSchedule.findOne({ $or: [{ pmId: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] });
    if (!pm) return res.status(404).json({ message: 'PM not found.' });
    pm.status = 'Completed';
    pm.completedBy = req.user.username;
    pm.completedDate = pktToday();
    await pm.save();
    const asset = await PlantAsset.findOne({ assetCode: pm.assetCode });
    if (asset) {
        asset.lastServiceDate = pktToday();
        await asset.save();
    }
    res.json(pm.toObject());
}));

// ---------------------------------------------------------------------------
// SPARE PARTS REQUISITIONS (uses LabRequisition model, dept maintenance)
// ---------------------------------------------------------------------------
router.get('/spare-requisitions', asyncHandler(async (req, res) => {
    const q = { department: 'maintenance', ...scopeFilter(req) };
    if (req.query.status) q.status = String(req.query.status);
    const data = await LabRequisition.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/spare-requisitions', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['spare_request', 'ticket_work', 'maintenance'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length) return res.status(400).json({ message: 'Items required.' });
    const items = rawItems.map(r => ({ itemId: String(r.itemCode || r.itemId || '').trim(), itemName: String(r.itemName || '').trim(), qty: Number(r.qty) || 0 }));
    const User = require('../models/User').User;
    const userDoc = await User.findById(req.user.sub);
    const reqDoc = await new LabRequisition(applyScope({
        id: `MREQ-${Date.now().toString().slice(-6)}`,
        requestedBy: req.user.sub,
        requestedByName: req.user.username,
        department: 'maintenance',
        items,
        status: 'Pending_Head_Approval',
        notes: String(body.notes || '').trim(),
        sourceTicketNumber: String(body.ticketNumber || '').trim()
    }, req)).save();
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Maintenance spare request ${reqDoc.id}`,
        message: `${req.user.username} requested ${items.length} spare part(s) for ticket ${body.ticketNumber || 'N/A'}. Awaiting maintenance head approval.`,
        right: 'maintenance',
        sourceModule: 'maintenance',
        refType: 'maintenance-requisition',
        refId: reqDoc.id,
        raisedBy: req.user.username,
        company: reqDoc.company
    });
    res.status(201).json(reqDoc.toObject());
}));

router.put('/spare-requisitions/:id/approve', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['maintenance_head', 'maint_approve'])) return res.status(403).json({ message: 'Forbidden' });
    const r = await LabRequisition.findOne({ id: req.params.id });
    if (!r) return res.status(404).json({ message: 'Requisition not found.' });
    if (r.status !== 'Pending_Head_Approval') return res.status(409).json({ message: `Status ${r.status}` });
    r.status = 'Approved_By_Head';
    r.approvedBy = req.user.sub;
    r.approvedByName = req.user.username;
    r.approvedAt = new Date();
    await r.save();
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Spare requisition approved - ${r.id}`,
        message: `${req.user.username} approved spare requisition ${r.id}. Ready for store issuance.`,
        right: 'inventory',
        sourceModule: 'maintenance',
        refType: 'maintenance-requisition',
        refId: r.id,
        raisedBy: req.user.username,
        company: r.company
    });
    res.json(r.toObject());
}));

router.put('/spare-requisitions/:id/issue', asyncHandler(async (req, res) => {
    // store issues
    if (!((req.user.rights||[]).includes('inventory') || (req.user.editRights||[]).includes('inventory'))) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const committed = await atomicOrRespond(req, res, async (session) => {
        const r = await LabRequisition.findOne({ id: req.params.id }).session(session);
        if (!r) throw httpError(404, 'Requisition not found.');
        if (r.status !== 'Approved_By_Head') throw httpError(409, `Status ${r.status}`);
        // deduct stock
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

        // update ticket sparePartsUsed if sourceTicketNumber
        if (r.sourceTicketNumber) {
            const ticket = await MaintenanceTicket.findOne({ ticketNumber: r.sourceTicketNumber }).session(session);
            if (ticket) {
                r.items.forEach(it => {
                    ticket.sparePartsUsed.push({ itemCode: it.itemId, itemName: it.itemName, qty: it.qty, reqId: r.id });
                });
                ticket.status = 'In_Progress_Awaiting_Parts';
                await ticket.save({ session });
            }
        }

        return { requisition: r.toObject() };
    }, 'MAINT-ISSUE');
    if (!committed) return;
    res.json(committed);
}));

router.put('/spare-requisitions/:id/receive', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['spare_request', 'ticket_work', 'maintenance'])) return res.status(403).json({ message: 'Forbidden' });
    const r = await LabRequisition.findOne({ id: req.params.id });
    if (!r) return res.status(404).json({ message: 'Requisition not found.' });
    if (r.status !== 'Issued_Pending_Acceptance') return res.status(409).json({ message: `Status ${r.status}` });
    r.status = 'Received_By_Department';
    r.receivedAt = new Date();
    await r.save();
    res.json(r.toObject());
}));

// Trigger procurement demand for out-of-stock spare
router.post('/spare-requisitions/:id/trigger-procurement', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['spare_request', 'ticket_work', 'maintenance'])) return res.status(403).json({ message: 'Forbidden' });
    const r = await LabRequisition.findOne({ id: req.params.id });
    if (!r) return res.status(404).json({ message: 'Requisition not found.' });
    const pd = await new PurchaseDemand(applyScope({
        id: `PD-${Date.now().toString().slice(-6)}`,
        requestedBy: req.user.sub,
        requestedByName: req.user.username,
        department: 'maintenance',
        items: r.items.map(it => ({ name: `${it.itemName || it.itemId} (URGENT - ${r.sourceTicketNumber || ''})`, qty: it.qty })),
        status: 'Pending_Head_Approval',
        notes: `Urgent maintenance spare demand linked to ticket ${r.sourceTicketNumber || ''}`
    }, req)).save();
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Urgent maintenance purchase demand ${pd.id}`,
        message: `${req.user.username} raised urgent spare demand ${pd.id} linked to ticket ${r.sourceTicketNumber || ''}.`,
        right: 'procurement',
        sourceModule: 'maintenance',
        refType: 'purchase-demand',
        refId: pd.id,
        raisedBy: req.user.username,
        company: pd.company
    });
    res.status(201).json(pd.toObject());
}));

// Summary KPI
router.get('/maintenance-summary', asyncHandler(async (req, res) => {
    const assets = await PlantAsset.find(scopeFilter(req)).lean();
    const operational = assets.filter(a => a.status === 'Operational').length;
    const breakdowns = assets.filter(a => a.status === 'Breakdown_Stopped').length;
    const tickets = await MaintenanceTicket.find(scopeFilter(req)).lean();
    const openTickets = tickets.filter(t => t.status !== 'Closed_Operational').length;
    const pms = await PreventiveSchedule.find(scopeFilter(req)).lean();
    const overduePM = pms.filter(p => p.status === 'Overdue' || (p.status === 'Scheduled' && p.dueDate < pktToday())).length;
    const downtimeHours = assets.reduce((s, a) => s + (Number(a.totalDowntimeHours) || 0), 0);
    // monthly downtime = total (simple)
    res.json({
        operationalMachines: operational,
        activeBreakdowns: breakdowns,
        overduePreventiveTasks: overduePM,
        monthlyDowntimeHours: Math.round(downtimeHours * 100) / 100
    });
}));

module.exports = router;