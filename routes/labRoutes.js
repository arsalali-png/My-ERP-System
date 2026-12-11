/**
 * LAB DEPARTMENT PORTAL + INTERNAL REQUISITION WORKFLOW  (/api/v1/lab)
 *
 * The 4-step enterprise workflow (one actor per transition):
 *
 *   1. POST   /requisitions            - Lab Assistant ('lab_requisition'):
 *                                        raise a demand -> Pending_Head_Approval
 *   2. PUT    /requisitions/:id/approve - Lab Head ('lab_head'):
 *                                        approve -> Approved_By_Head
 *   3. PUT    /requisitions/:id/issue   - Store ('inventory' EDIT right):
 *                                        ATOMIC stock deduction -> Issued_Pending_Acceptance
 *   4. PUT    /requisitions/:id/receive - Lab Assistant:
 *                                        accept receipt -> Received_By_Department
 *
 * READ-ONLY portals for granular RBAC:
 *   GET /inventory   - store stock for inventory_view holders (read-only)
 *   GET /production  - production output for production_view holders (read-only)
 *   GET /requisitions - the workflow list (any authenticated staff)
 */
const express = require('express');

const LabRequisition = require('../models/LabRequisition');
const PurchaseDemand = require('../models/PurchaseDemand');
const Inventory = require('../models/Inventory');
const ProductionOrder = require('../models/ProductionOrder');
const ProductionBatch = require('../models/ProductionBatch');
const User = require('../models/User');
const { authenticate, requireAnyRight, requireEditRight, requireAnyEditRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { asyncHandler, genRef, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

/** Field rules for raising a requisition. */
const requisitionRules = {
    items: { required: true, type: 'array' },
    notes: { type: 'string', maxLength: 400, default: '' }
};

/** Field rules for raising a Purchase Demand (Stage 1 of the Matco chain). */
const demandRules = {
    items: { required: true, type: 'array' },
    notes: { type: 'string', maxLength: 400, default: '' }
};

// ===========================================================================
// PURCHASE DEMAND WORKFLOW (Stage 1: Lab -> Procurement -> Gate)
//
//   1. POST /demands             - Lab Assistant ('lab_requisition'):
//                                  demand items that must be BOUGHT
//                                  (not in stock) -> Pending_Head_Approval
//   2. PUT  /demands/:id/approve - Lab Head ('lab_head')
//                                  -> Approved_By_Head (alerts Procurement)
//   3. PUT  /demands/:id/order   - Procurement ('procurement')
//                                  -> Ordered_By_Procurement (alerts Gate)
//
// GET /demands - the demand list (any authenticated staff member).
// ===========================================================================

/** GET /demands - the purchase demand workflow list. */
router.get('/demands', asyncHandler(async (req, res) => {
    const query = Object.assign({ department: 'lab' }, scopeFilter(req));
    if (req.query.status) query.status = String(req.query.status);
    res.json({ data: await PurchaseDemand.find(query).sort({ createdAt: -1 }).lean() });
}));

/**
 * POST /demands - Lab Assistant raises a Purchase Demand.
 * Status lands on Pending_Head_Approval; the Lab Head is alerted.
 */
router.post('/demands', requireEditRight('lab_requisition'), validate(demandRules), asyncHandler(async (req, res) => {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const items = [];
    for (const raw of rawItems.slice(0, 50)) {
        if (!raw || typeof raw !== 'object') continue;
        const name = String(raw.name || '').trim();
        const qty = Number(raw.qty);
        if (!name || !Number.isFinite(qty) || qty <= 0) continue;
        items.push({ name, qty: Math.round(qty * 100) / 100 });
    }
    if (!items.length) {
        return res.status(400).json({ message: 'Add at least one item with a name and a quantity > 0.' });
    }

    const created = await new PurchaseDemand(applyScope({
        id: genRef('PD'),
        requestedBy: req.user.sub,
        requestedByName: req.user.username,
        department: 'lab',
        items,
        status: 'Pending_Head_Approval',
        notes: String(req.body.notes || '').trim()
    }, req)).save();

    // Alert the Lab Head: there is a purchase demand waiting for approval.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Purchase demand ${created.id} awaiting approval`,
        message: `${req.user.username} requested ${items.length} item(s) to be purchased for the Lab (total ${items.reduce((s, i) => s + i.qty, 0)} units). Awaiting Head approval.`,
        right: 'lab_head',
        sourceModule: 'lab',
        refType: 'purchase-demand',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    });

    // BRIDGE: the demand lands in Procurement's queue immediately and rings the
    // Senior Procurement Officer (adeel, 'po_create') and the Head
    // (tariq.mahmood, 'procurement_head') so it is never missed.
    const procurementAlert = {
        type: 'MATERIAL_REQUEST',
        title: `New Lab purchase demand ${created.id}`,
        message: `${req.user.username} raised demand ${created.id} for ${items.map((i) => `${i.qty} x ${i.name}`).join(', ')}. It is now in the Purchase Demands & 3-Vendor CS queue.`,
        sourceModule: 'lab',
        refType: 'purchase-demand',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    };
    for (const right of ['procurement_head', 'po_create']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({ ...procurementAlert, right });
    }

    await writeAudit(req, 'CREATE', 'purchase-demand', created.id, { items: items.length });
    res.status(201).json(created);
}));

/**
 * PUT /demands/:id/approve - Lab Head only.
 * Pending_Head_Approval -> Approved_By_Head. Procurement (Adeel) is alerted
 * that there is an approved demand waiting to be ordered/purchased.
 */
router.put('/demands/:id/approve', requireEditRight('lab_head'), asyncHandler(async (req, res) => {
    const demandId = decodeURIComponent(req.params.id);

    const demand = await PurchaseDemand.findOne({ id: demandId, department: 'lab' });
    if (!demand) return res.status(404).json({ message: `Purchase demand "${demandId}" was not found.` });
    if (demand.status !== 'Pending_Head_Approval') {
        return res.status(409).json({ message: `Purchase demand ${demandId} is "${demand.status}" - only Pending_Head_Approval demands can be approved.` });
    }

    demand.status = 'Approved_By_Head';
    demand.approvedBy = req.user.sub;
    demand.approvedByName = req.user.username;
    demand.approvedAt = new Date();
    await demand.save();

    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Purchase demand ${demand.id} approved by Lab Head`,
        message: `${req.user.username} approved ${demand.items.length} item(s) for purchase. Please mark the demand as Ordered/Purchased.`,
        right: 'procurement',
        sourceModule: 'lab',
        refType: 'purchase-demand',
        refId: demand.id,
        raisedBy: req.user.username,
        company: demand.company
    });

    await writeAudit(req, 'APPROVE', 'purchase-demand', demand.id, { approvedBy: req.user.username });
    res.json(demand);
}));

/**
 * PUT /demands/:id/order - Procurement only ('procurement' EDIT right).
 * Approved_By_Head -> Ordered_By_Procurement. The Gate + Lab are alerted that
 * the goods were ordered; the Gatekeeper logs the delivery when it arrives.
 */
router.put('/demands/:id/order', requireEditRight('procurement'), asyncHandler(async (req, res) => {
    const demandId = decodeURIComponent(req.params.id);

    const demand = await PurchaseDemand.findOne({ id: demandId, department: 'lab' });
    if (!demand) return res.status(404).json({ message: `Purchase demand "${demandId}" was not found.` });
    if (demand.status !== 'Approved_By_Head') {
        return res.status(409).json({ message: `Purchase demand ${demandId} is "${demand.status}" - only Approved_By_Head demands can be marked as ordered.` });
    }

    demand.status = 'Ordered_By_Procurement';
    demand.orderedBy = req.user.sub;
    demand.orderedByName = req.user.username;
    demand.orderedAt = new Date();
    await demand.save();

    // Alert the Gatekeeper: goods for this demand will arrive at the gate.
    await pushNotification({
        type: 'DISPATCH_PENDING',
        title: `Goods ordered - demand ${demand.id}`,
        message: `${req.user.username} marked the Lab purchase demand ${demand.id} (${demand.items.map(i => `${i.qty} x ${i.name}`).join(', ')}) as Ordered/Purchased. Log the inward entry when the goods arrive at the gate.`,
        right: 'gate',
        sourceModule: 'procurement',
        refType: 'purchase-demand',
        refId: demand.id,
        raisedBy: req.user.username,
        company: demand.company
    });
    // Alert the Lab: their demand has been purchased.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Purchase demand ${demand.id} ordered by Procurement`,
        message: `${req.user.username} marked demand ${demand.id} as Ordered/Purchased. The goods will pass the Gate and be stocked automatically.`,
        right: 'lab_requisition',
        sourceModule: 'procurement',
        refType: 'purchase-demand',
        refId: demand.id,
        raisedBy: req.user.username,
        company: demand.company
    });

    await writeAudit(req, 'ORDER', 'purchase-demand', demand.id, { orderedBy: req.user.username });
    res.json(demand);
}));

/**
 * GET /inventory - READ-ONLY mirror of the store for the Lab portal.
 * Same data as GET /api/v1/inventory but scoped to this module's use.
 */
router.get('/inventory', requireAnyRight('inventory', 'inventory_view', 'lab_requisition', 'lab_head'), asyncHandler(async (req, res) => {
    res.json({ data: await Inventory.find(scopeFilter(req)).sort({ code: 1 }).lean() });
}));

/**
 * GET /production - READ-ONLY production output for the Lab portal
 * ('production_view' holders see reports, never create orders or BOMs).
 */
router.get('/production', requireAnyRight('production', 'production_view', 'lab_requisition', 'lab_head'), asyncHandler(async (req, res) => {
    const orders = await ProductionOrder.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    const completed = orders.filter(o => o.status === 'Completed');
    res.json({
        data: orders,
        summary: {
            totalOrders: orders.length,
            completedOrders: completed.length,
            unitsProduced: completed.reduce((sum, o) => sum + (Number(o.actualQuantity) || 0), 0)
        }
    });
}));

/** GET /requisitions - the workflow list (any authenticated staff member). */
router.get('/requisitions', asyncHandler(async (req, res) => {
    const query = Object.assign({ department: 'lab' }, scopeFilter(req));
    if (req.query.status) query.status = String(req.query.status);
    res.json({ data: await LabRequisition.find(query).sort({ createdAt: -1 }).lean() });
}));

/**
 * POST /requisitions - Lab Assistant raises a demand.
 * Status lands on Pending_Head_Approval; the Lab Head is alerted.
 */
router.post('/requisitions', requireEditRight('lab_requisition'), validate(requisitionRules), asyncHandler(async (req, res) => {
    const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
    const items = [];
    for (const raw of rawItems.slice(0, 50)) {
        if (!raw || typeof raw !== 'object') continue;
        const itemId = String(raw.itemId || '').trim();
        const qty = Number(raw.qty);
        if (!itemId || !Number.isFinite(qty) || qty <= 0) continue;
        // Join with the store item so the printed record carries the name.
        const storeItem = await Inventory.findOne({ code: itemId }).lean();
        items.push({
            itemId,
            itemName: String(raw.itemName || (storeItem && storeItem.sku) || '').trim(),
            qty: Math.round(qty * 100) / 100
        });
    }
    if (!items.length) {
        return res.status(400).json({ message: 'Add at least one item with an item code and a quantity > 0.' });
    }

    const created = await new LabRequisition(applyScope({
        id: genRef('LREQ'),
        requestedBy: req.user.sub,
        requestedByName: req.user.username,
        department: 'lab',
        items,
        status: 'Pending_Head_Approval',
        notes: String(req.body.notes || '').trim()
    }, req)).save();

    // Alert the Lab Head: there is a demand waiting for approval.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Lab requisition ${created.id} awaiting approval`,
        message: `${req.user.username} requested ${items.length} item(s) for the Lab (total ${items.reduce((s, i) => s + i.qty, 0)} units). Awaiting Head approval.`,
        right: 'lab_head',
        sourceModule: 'lab',
        refType: 'lab-requisition',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    });

    await writeAudit(req, 'CREATE', 'lab-requisition', created.id, { items: items.length });
    res.status(201).json(created);
}));

/**
 * PUT /requisitions/:id/approve - Lab Head only.
 * Pending_Head_Approval -> Approved_By_Head. The Store is alerted that there
 * is approved demand waiting for issuance.
 */
router.put('/requisitions/:id/approve', requireEditRight('lab_head'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);

    const requisition = await LabRequisition.findOne({ id: reqId, department: 'lab' });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });
    if (requisition.status !== 'Pending_Head_Approval') {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - only Pending_Head_Approval requests can be approved.` });
    }

    requisition.status = 'Approved_By_Head';
    requisition.approvedBy = req.user.sub;
    requisition.approvedByName = req.user.username;
    requisition.approvedAt = new Date();
    await requisition.save();

    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Lab requisition ${requisition.id} approved by Head`,
        message: `${req.user.username} approved ${requisition.items.length} item(s) for the Lab. Waiting for Store issuance.`,
        right: 'inventory',
        sourceModule: 'lab',
        refType: 'lab-requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'APPROVE', 'lab-requisition', requisition.id, { approvedBy: req.user.username });
    res.json(requisition);
}));

/**
 * PUT /requisitions/:id/reject - Lab Head only ('lab_head' EDIT right).
 * Pending_Head_Approval -> Rejected_By_Head. The requester (Lab Assistant) is
 * told immediately. The Store NEVER sees a rejected requisition.
 */
router.put('/requisitions/:id/reject', requireEditRight('lab_head'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);

    const requisition = await LabRequisition.findOne({ id: reqId, department: 'lab' });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });
    if (requisition.status !== 'Pending_Head_Approval') {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - only Pending_Head_Approval requests can be rejected.` });
    }

    requisition.status = 'Rejected_By_Head';
    requisition.approvedBy = req.user.sub;
    requisition.approvedByName = req.user.username;
    requisition.approvedAt = new Date();
    if (req.body.reason) requisition.notes = String(req.body.reason).slice(0, 400);
    await requisition.save();

    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Lab requisition ${requisition.id} rejected by Lab Head`,
        message: `${req.user.username} rejected the requisition (${requisition.items.map(i => `${i.qty} x ${i.itemName || i.itemId}`).join(', ')}). Raise a new one if the items are still needed.`,
        right: 'lab_requisition',
        sourceModule: 'lab',
        refType: 'lab-requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'REJECT', 'lab-requisition', requisition.id, { rejectedBy: req.user.username });
    res.json(requisition);
}));

/**
 * PUT /requisitions/:id/issue - Store Management ('inventory' EDIT right).
 *
 * ONE ATOMIC TRANSACTION - stock stands or falls together with the status:
 *   1. for EVERY item: guarded decrement (qty >= requested is part of the
 *      MATCH) so concurrent issues can never drive stock negative
 *   2. any shortfall -> abort EVERYTHING with a precise message
 *   3. status -> Issued_By_Store, stamped issuedBy/issuedAt
 *   4. the Lab (requester) is alerted to come and mark it received
 */
router.put('/requisitions/:id/issue', requireEditRight('inventory'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const requisition = await LabRequisition.findOne({ id: reqId, department: 'lab' }).session(session);
        if (!requisition) throw httpError(404, `Requisition "${reqId}" was not found.`);
        if (requisition.status !== 'Approved_By_Head') {
            throw httpError(409, `Requisition ${reqId} is "${requisition.status}" - only Approved_By_Head requests can be issued.`);
        }

        const shortfalls = [];
        for (const item of requisition.items) {
            const updated = await Inventory.findOneAndUpdate(
                { code: item.itemId, qty: { $gte: item.qty } },
                { $inc: { qty: -item.qty } },
                { new: true, session, runValidators: true }
            );
            if (!updated) {
                const current = await Inventory.findOne({ code: item.itemId }).session(session);
                shortfalls.push({ itemId: item.itemId, available: current ? current.qty : 0 });
            }
        }

        // ALL-OR-NOTHING: any shortfall aborts the whole transaction, so the
        // store can never be half-issued.
        if (shortfalls.length) {
            throw httpError(409,
                `Cannot issue! Insufficient stock for: ${shortfalls.map(s => `${s.itemId} (available ${s.available})`).join(', ')}. Nothing was deducted.`
            );
        }

        requisition.status = 'Issued_Pending_Acceptance';
        requisition.issuedBy = req.user.username;
        requisition.issuedAt = new Date();
        await requisition.save({ session });

        // Alert the Lab assistant: the material is ready for collection and
        // waits for the department's acceptance.
        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Lab requisition ${requisition.id} issued by Store`,
            message: `Items issued by store. Confirm receipt ("Accept Receipt") - ${requisition.items.length} item(s) are waiting at the Store.`,
            right: 'lab_requisition',
            sourceModule: 'store',
            refType: 'lab-requisition',
            refId: requisition.id,
            raisedBy: req.user.username,
            company: requisition.company
        }, session);

        return { requisition: requisition.toObject() };
    }, 'LAB-REQUISITION');

    if (!committed) return;

    await writeAudit(req, 'ISSUE', 'lab-requisition', reqId, {
        items: committed.requisition.items.length,
        issuedBy: committed.requisition.issuedBy
    });

    res.json(committed);
}));

/**
 * PUT /requisitions/:id/receive - Lab Assistant ('lab_requisition').
 * Issued_By_Store -> Received_By_Department. Closes the loop; the Lab Head is
 * informed that the department physically received its material.
 */
router.put('/requisitions/:id/receive', requireEditRight('lab_requisition'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);

    const requisition = await LabRequisition.findOne({ id: reqId, department: 'lab' });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });
    if (requisition.status !== 'Issued_Pending_Acceptance') {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - only Issued_Pending_Acceptance requests can be accepted.` });
    }

    requisition.status = 'Received_By_Department';
    requisition.receivedAt = new Date();
    await requisition.save();

    // Close the loop back to the Store: the bell in Ali's browser pops a
    // "Lab has accepted the issued items" toast for this alert.
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Lab has accepted the issued items - ${requisition.id}`,
        message: `${req.user.username} accepted ${requisition.items.length} item(s) issued from the Store (${requisition.id}). Internal requisition workflow complete.`,
        right: 'inventory',
        sourceModule: 'lab',
        refType: 'lab-requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'RECEIVE', 'lab-requisition', requisition.id, { receivedBy: req.user.username });
    res.json(requisition);
})); 

// ===========================================================================
// FINISHED GOODS BATCH QC (Bridge 3) - Lab tests starch production batches
// ===========================================================================
router.get('/finished-goods-qc', asyncHandler(async (req, res) => {
    const q = {};
    if (req.query.qcStatus) q.qcStatus = String(req.query.qcStatus);
    if (req.query.status) q.status = String(req.query.status);
    const data = await ProductionBatch.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.get('/production-batches', asyncHandler(async (req, res) => {
    const q = {};
    if (req.query.qcStatus) q.qcStatus = String(req.query.qcStatus);
    if (req.query.status) q.status = String(req.query.status);
    const data = await ProductionBatch.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.put('/finished-goods-qc/:id/qc', requireAnyEditRight('qc', 'lab_head', 'lab_requisition', 'production', 'production_head', 'batch_approve'), asyncHandler(async (req, res) => {
    const mongoose = require('mongoose');
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne(filter);
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    const qcStatus = String(req.body && req.body.qcStatus ? req.body.qcStatus : '').trim();
    const finalStatus = qcStatus === 'QC_Passed' || qcStatus.toLowerCase() === 'pass' || qcStatus.toLowerCase() === 'passed' ? 'QC_Passed'
        : (qcStatus === 'QC_Hold' || qcStatus.toLowerCase() === 'hold' ? 'QC_Hold' : qcStatus);
    if (!['QC_Passed', 'QC_Hold'].includes(finalStatus)) {
        return res.status(400).json({ message: 'qcStatus must be QC_Passed or QC_Hold.' });
    }
    batch.qcStatus = finalStatus;
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();
    res.json(batch.toObject());
}));

// convenience pass/hold
router.put('/finished-goods-qc/:id/pass', requireAnyEditRight('qc', 'lab_head', 'lab_requisition', 'production', 'production_head', 'batch_approve'), asyncHandler(async (req, res) => {
    const mongoose = require('mongoose');
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne(filter);
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    batch.qcStatus = 'QC_Passed';
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();
    res.json(batch.toObject());
}));

router.put('/finished-goods-qc/:id/hold', requireAnyEditRight('qc', 'lab_head', 'lab_requisition', 'production', 'production_head', 'batch_approve'), asyncHandler(async (req, res) => {
    const mongoose = require('mongoose');
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne(filter);
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    batch.qcStatus = 'QC_Hold';
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();
    res.json(batch.toObject());
}));

module.exports = router;
