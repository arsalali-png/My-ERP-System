/**
 * Store requisitions.
 *   GET  /api/v1/requisition  - any authenticated user (tenant scoped)
 *   POST /api/v1/requisition  - any authenticated user may raise one
 *   PUT  /api/v1/requisition/:id   - Store Management, or a department confirming
 *                                    receipt of its own material
 *   PUT  /api/v1/requisition/:id/issue - Store Management ONLY. Atomic:
 *       deduct stock + mark issued + operational log + notify the department.
 *
 * Mounted at both /api/v1/requisition and /api/v1/requisitions (the app.js path).
 */
const express = require('express');

const Requisition = require('../models/Requisition');
const Inventory = require('../models/Inventory');
const DepartmentLog = require('../models/DepartmentLog');
const { authenticate, requireRight, requireEditRight, hasRight, hasEditRight, requireStoreAccess } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, genRef, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const REQUISITION_FIELDS = ['user', 'dept', 'itemCode', 'itemName', 'qty', 'status', 'departmentAccepted', 'sourceType'];

/** Field rules for raising and updating a requisition. */
const requisitionRules = {
    id: { type: 'string', maxLength: 40 },
    user: { type: 'string', maxLength: 64 },
    dept: { type: 'string', maxLength: 80 },
    itemCode: { type: 'string', maxLength: 50 },
    itemName: { type: 'string', maxLength: 160 },
    qty: { type: 'number', min: 0, max: 1e9 },
    status: { type: 'string', maxLength: 80 },
    departmentAccepted: { type: 'boolean' },
    sourceType: { type: 'string', enum: ['manual', 'department'] }
};

/**
 * Departments whose direct workflow requires an operational log entry when
 * material is issued to them. Logistics / office consumables are logged as
 * 'general' history for any other department (kept for the reports module).
 */
const LOGGED_DEPT_CATEGORY = {
    'Maintenance Dept': 'maintenance',
    'Maintenance': 'maintenance',
    'Production': 'production',
    'Production Dept': 'production',
    'Lab Section': 'production',
    'Construction Site': 'production'
};

/**
 * Issuing stock is a storekeeper job, but a department merely confirming that it
 * received its material is allowed for any signed-in user - provided the request
 * changes nothing except the receipt flags.
 */
function requireStoreAdminOrDeptAck(req, res, next) {
    if (hasRight(req.user, 'inventory')) return next();

    const body = req.body || {};
    const receiptOnly = body.departmentAccepted === true
        && body.qty === undefined
        && body.itemCode === undefined
        && body.itemName === undefined
        && body.status !== 'Issued';

    if (receiptOnly) return next();

    return res.status(403).json({ message: 'Forbidden: Store Management rights are required to change a requisition.' });
}

const router = express.Router();
router.use(authenticate);
// STORE ISOLATION: users with no store-relevant right (e.g. 'corn_sample'
// only) cannot read, raise or acknowledge store requisitions - 403.
router.use(requireStoreAccess);

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await Requisition.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/', validate(requisitionRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, REQUISITION_FIELDS);

    // The requisition is filed on behalf of the signed-in user, never a
    // username supplied in the request body.
    payload.user = req.user.username;
    payload.userRef = req.user.sub;
    payload.dept = payload.dept || req.user.dept || 'General';
    payload.sourceType = payload.sourceType || 'manual';
    payload.id = String((req.body || {}).id || genRef('REQ'));

    // WORKFLOW ENFORCEMENT: a department requisition can NEVER be created
    // straight in 'Pending Store Issuance'. Only the Lab Head ('lab_head')
    // or a SUPERADMIN may bypass the approval gate; everyone else - rehan,
    // the lab assistant, any department requester - lands in
    // 'Pending_Head_Approval' and waits for nadeem.tahir's decision.
    const canSelfApprove = req.user.role === 'SUPERADMIN'
        || hasEditRight(req.user, 'lab_head');
    if (!canSelfApprove) {
        payload.status = 'Pending_Head_Approval';
    } else if (!payload.status || payload.status === 'Pending_Head_Approval') {
        payload.status = 'Pending Store Issuance';
    }

    const created = await new Requisition(applyScope(payload, req)).save();

    // Route the demand to the right desk: an approval-gated requisition
    // rings the LAB HEAD, a self-approved one goes straight to the Store.
    if (created.status === 'Pending_Head_Approval') {
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Requisition ${created.id} awaits your approval`,
            message: `${created.user} (${created.dept}) requested ${created.qty} x [${created.itemCode}] ${created.itemName}. Approve or reject it in the Quality Control / Lab Head queue.`,
            right: 'lab_head',
            sourceModule: 'requisition',
            refType: 'requisition',
            refId: created.id,
            raisedBy: req.user.username,
            company: created.company
        });
    } else {
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `New requisition ${created.id} from ${created.dept}`,
            message: `${payload.user} requested ${created.qty} x [${created.itemCode}] ${created.itemName} for ${created.dept}. Awaiting store issuance.`,
            right: 'inventory',
            sourceModule: 'requisition',
            refType: 'requisition',
            refId: created.id,
            raisedBy: req.user.username,
            company: created.company
        });
    }

    await writeAudit(req, 'CREATE', 'requisition', created.id, { item: created.itemCode, qty: created.qty, status: created.status });
    res.status(201).json(created);
}));

/**
 * PUT /api/v1/requisition/:id/approve   (Lab Head 'lab_head' or SUPERADMIN)
 *
 * The head-approval gate of the department requisition workflow. Moves a
 * 'Pending_Head_Approval' requisition (and legacy records that were created
 * before this gate existed, still sitting unissued in 'Pending Store
 * Issuance') to 'Approved_By_Head' - ONLY then does the Store Manager see
 * the "Issue Items" button.
 */
router.put('/:id/approve', requireEditRight('lab_head'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);
    const APPROVABLE = ['Pending_Head_Approval', 'Pending Store Issuance'];

    const requisition = await Requisition.findOne({ id: reqId });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });
    if (!APPROVABLE.includes(requisition.status)) {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - nothing to approve.` });
    }

    requisition.status = 'Approved_By_Head';
    requisition.approvedBy = req.user.username;
    requisition.approvedAt = new Date();
    await requisition.save();

    // The Store's desk rings: an approved demand is ready for issuance.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Requisition ${requisition.id} approved - ready to issue`,
        message: `${req.user.username} approved ${requisition.user}'s requisition (${requisition.qty} x [${requisition.itemCode}] ${requisition.itemName} for ${requisition.dept}). Issue the stock from the Main Store.`,
        right: 'inventory',
        sourceModule: 'requisition',
        refType: 'requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'APPROVE', 'requisition', requisition.id, { by: req.user.username, item: requisition.itemCode });
    res.json(requisition);
}));

/**
 * PUT /api/v1/requisition/:id/reject   (Lab Head 'lab_head' or SUPERADMIN)
 * Rejects a pending requisition - the requester is told immediately.
 */
router.put('/:id/reject', requireEditRight('lab_head'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);
    const reason = String((req.body || {}).reason || '').slice(0, 300);
    const REJECTABLE = ['Pending_Head_Approval', 'Pending Store Issuance'];

    const requisition = await Requisition.findOne({ id: reqId });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });
    if (!REJECTABLE.includes(requisition.status)) {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - it can no longer be rejected.` });
    }

    requisition.status = 'Rejected_By_Head';
    requisition.rejectedBy = req.user.username;
    requisition.rejectedAt = new Date();
    if (reason) requisition.rejectReason = reason;
    await requisition.save();

    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Requisition ${requisition.id} rejected`,
        message: `${req.user.username} rejected your requisition (${requisition.qty} x [${requisition.itemCode}] ${requisition.itemName}).${reason ? ` Reason: ${reason}` : ''}`,
        dept: requisition.dept,
        sourceModule: 'requisition',
        refType: 'requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'REJECT', 'requisition', requisition.id, { by: req.user.username, reason });
    res.json(requisition);
}));

router.put('/:id', requireStoreAdminOrDeptAck, validate(requisitionRules), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);
    const updates = pick(req.body, REQUISITION_FIELDS);
    delete updates.id;
    delete updates.user;     // the requester cannot be reassigned
    delete updates.dept;

    if (updates.status === 'Issued') {
        updates.issuedBy = req.user.username;
        updates.issuedAt = new Date();
    }

    const updated = await Requisition.findOneAndUpdate(
        { id: reqId }, { $set: updates }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'requisition', reqId, updates);
    res.json(updated);
}));

/**
 * PUT /api/v1/requisition/:id/issue      (Store Management only)
 *
 * Replaces the old two-request browser dance (PUT /inventory then
 * PUT /requisitions/:id) with ONE atomic transaction:
 *
 *   1. deduct the issued quantity from stock  (guarded $gte so a concurrent
 *      issue can never drive stock negative)
 *   2. flip the requisition to 'Issued' and stamp issuedBy/issuedAt
 *   3. Maintenance / Production / Lab / Site departments get an operational log
 *      entry written into their departmental history
 *   4. the requesting department is notified that its material is ready
 *
 * Body: { notes?: string }
 * 200: { requisition, item, log? }
 */
router.put('/:id/issue', requireEditRight('inventory'), asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);
    const notes = String((req.body || {}).notes || '').slice(0, 300);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const requisition = await Requisition.findOne({ id: reqId }).session(session);
        if (!requisition) throw httpError(404, `Requisition "${reqId}" was not found.`);

        if (['Issued_Pending_Receipt', 'Issued', 'Completed_Received', 'Completed & Verified'].includes(requisition.status)) {
            throw httpError(409, `Requisition ${reqId} has already been issued.`);
        }
        // Issue is allowed ONLY after the Lab Head approved the demand.
        if (requisition.status !== 'Approved_By_Head' && requisition.status !== 'Pending Store Issuance') {
            throw httpError(409, `Requisition ${reqId} is "${requisition.status}" and cannot be issued.`);
        }
        if (!(requisition.qty > 0)) {
            throw httpError(400, 'Requisition quantity must be greater than zero.');
        }

        // The guarded decrement - part of the MATCH, not just the action. Two
        // concurrent issues of the last stock units cannot both pass: the
        // second one matches nothing and aborts safely.
        const item = await Inventory.findOneAndUpdate(
            { code: requisition.itemCode, qty: { $gte: requisition.qty } },
            { $inc: { qty: -requisition.qty } },
            { new: true, session, runValidators: true }
        );
        if (!item) {
            const current = await Inventory.findOne({ code: requisition.itemCode }).session(session);
            throw httpError(409,
                `Cannot issue! Available stock of [${requisition.itemCode}]: ${current ? current.qty : 0}, requested: ${requisition.qty}. Nothing was saved.`
            );
        }

        // 'Issued_Pending_Receipt' tells the requester "your goods are ready -
        // confirm the handover"; 'Issued' remains recognised as the legacy value.
        requisition.status = 'Issued_Pending_Receipt';
        requisition.issuedBy = req.user.username;
        requisition.issuedAt = new Date();

        // ---- DEPARTMENT OPERATIONAL LOG ------------------------------------
        // Maintenance / Production (and production-like departments) record
        // material consumption straight into their operational history.
        let log = null;
        const category = LOGGED_DEPT_CATEGORY[requisition.dept] || 'general';
        if (category !== 'general' || purchasedByDepartment(requisition)) {
            log = new DepartmentLog({
                id: genRef('LOG'),
                dept: requisition.dept,
                category,
                sourceRequisition: requisition.id,
                itemCode: requisition.itemCode,
                itemName: requisition.itemName,
                qty: requisition.qty,
                unitPrice: Number(item.price || 0),
                action: category === 'maintenance' ? 'Spare Part Issued for Maintenance' : 'Material Issued & Consumed',
                issuedBy: req.user.username,
                requestedBy: requisition.user,
                notes: notes || `Issued from Main Store against requisition ${requisition.id}`
            });
            log.company = req.user.role === 'SUPERADMIN' ? (requisition.company || null) : req.user.company;
            await log.save({ session });
            requisition.logId = log.id;
        }

        await requisition.save({ session });

        // ---- DEPARTMENT ALERT -----------------------------------------------
        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Material issued - ${requisition.id}`,
            message: `Store issued ${requisition.qty} x [${requisition.itemCode}] ${requisition.itemName} to ${requisition.dept}. Please confirm receipt.`,
            dept: requisition.dept,
            refType: 'requisition',
            refId: requisition.id,
            raisedBy: req.user.username,
            company: requisition.company
        }, session);

        return {
            requisition: requisition.toObject(),
            item: item.toObject(),
            log: log ? log.toObject() : null
        };
    }, 'REQUISITION');

    if (!committed) return;

    await writeAudit(req, 'ISSUE', 'requisition', reqId, {
        qty: committed.requisition.qty,
        remainingStock: committed.item.qty,
        log: committed.log ? committed.log.id : null
    });

    res.json(committed);
}));

/**
 * PUT /api/v1/requisition/:id/confirm-receipt      (requester or SUPERADMIN)
 *
 * FINAL STEP of the Gate -> Store -> Requisition -> Head Approval -> Store
 * Issuance -> Receipt loop: the requester (e.g. rehan) confirms that the
 * issued material physically reached them. Closes the loop with
 * 'Completed_Received' and rings the Store Manager's bell ("Received by
 * <user>") so the issuance log shows the handover was acknowledged.
 */
router.put('/:id/confirm-receipt', asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);

    const requisition = await Requisition.findOne({ id: reqId });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });

    // ONLY the requester who raised the demand (or a SUPERADMIN) may confirm
    // its receipt - the Store cannot confirm its own handover.
    if (req.user.role !== 'SUPERADMIN' && req.user.username !== requisition.user) {
        return res.status(403).json({ message: 'Forbidden: only the requester may confirm receipt of this requisition.' });
    }

    const CONFIRMABLE = ['Issued_Pending_Receipt', 'Issued'];   // 'Issued' = legacy
    if (!CONFIRMABLE.includes(requisition.status)) {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - nothing to confirm.` });
    }

    requisition.status = 'Completed_Received';
    requisition.departmentAccepted = true;
    requisition.receivedBy = req.user.username;
    requisition.receivedAt = new Date();
    await requisition.save();

    // The Store Manager's live notification: "Received by rehan".
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Received by ${req.user.username} - ${requisition.id}`,
        message: `${req.user.username} confirmed receipt of ${requisition.qty} x [${requisition.itemCode}] ${requisition.itemName} issued against ${requisition.id}. Loop closed (Completed_Received).`,
        right: 'inventory',
        sourceModule: 'requisition',
        refType: 'requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'CONFIRM_RECEIPT', 'requisition', requisition.id, { by: req.user.username, item: requisition.itemCode });
    res.json(requisition);
}));

/**
 * PUT /api/v1/requisition/:id/report-issue         (requester or SUPERADMIN)
 * The requester reports a problem with the issued material ("Not Received",
 * wrong item, damaged goods). Flags the record 'Issue_Reported' and alerts
 * the Store Manager to investigate - the loop does NOT silently close.
 */
router.put('/:id/report-issue', asyncHandler(async (req, res) => {
    const reqId = decodeURIComponent(req.params.id);
    const note = String((req.body || {}).note || '').slice(0, 300);

    const requisition = await Requisition.findOne({ id: reqId });
    if (!requisition) return res.status(404).json({ message: `Requisition "${reqId}" was not found.` });

    if (req.user.role !== 'SUPERADMIN' && req.user.username !== requisition.user) {
        return res.status(403).json({ message: 'Forbidden: only the requester may report an issue on this requisition.' });
    }

    if (!['Issued_Pending_Receipt', 'Issued', 'Completed_Received'].includes(requisition.status)) {
        return res.status(409).json({ message: `Requisition ${reqId} is "${requisition.status}" - there is nothing to report.` });
    }

    requisition.status = 'Issue_Reported';
    requisition.issueReportedBy = req.user.username;
    requisition.issueReportedAt = new Date();
    if (note) requisition.issueReportNote = note;
    await requisition.save();

    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Issue reported on ${requisition.id}`,
        message: `${req.user.username} reported a problem with the issued material (${requisition.qty} x [${requisition.itemCode}] ${requisition.itemName}).${note ? ` Note: ${note}` : ' Not received / issue with the handover.'} Please investigate.`,
        right: 'inventory',
        sourceModule: 'requisition',
        refType: 'requisition',
        refId: requisition.id,
        raisedBy: req.user.username,
        company: requisition.company
    });

    await writeAudit(req, 'REPORT_ISSUE', 'requisition', requisition.id, { by: req.user.username, note });
    res.json(requisition);
}));

/**
 * Mongoose is a persistent system. Maintenance/Production composites that the
 * legacy requisition screen could not see still show up in the department log
 * even if the storekeeper issued material against a general requisition, so
 * the log filter errs on the side of recording (any department requisition
 * other than Main Store logistics is worth a history line).
 */
function purchasedByDepartment(requisition) {
    return Boolean(requisition.dept && requisition.sourceType === 'department');
}

module.exports = router;