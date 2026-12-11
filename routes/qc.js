/**
 * Quality Control (QC / QA) routes.
 *
 * ACCESS: restricted to SUPERADMIN for now - the same lockdown Procurement
 * went through while the module stabilises.
 *
 *   GET  /api/v1/qc                - list inspection records (newest first)
 *   GET  /api/v1/qc/tasks          - the QC work queue: gate passes still in
 *                                    status 'Pending Store Acceptance', each
 *                                    annotated with an existing inspection id
 *                                    when one is already open for the pass
 *   GET  /api/v1/qc/:id            - one inspection (accepts the QCI number or
 *                                    the Mongo _id)
 *   PUT  /api/v1/qc/:id/inspect    - submit an inspection result
 *
 * `:id` on the inspect endpoint accepts EITHER an inspection number ("QCI-...")
 * OR a gate pass number ("GIN-..."). Addressing by gate pass is the normal
 * flow: if no inspection record exists for the pass yet, the transaction
 * creates one as a snapshot of the pass, so the frontend needs exactly one
 * call to move goods from the gate into the store.
 *
 * QC INSPECT = ONE atomic transaction, mirroring the direct gate-accept flow:
 *   1. inspection record written (result + inspector + merge/invoice refs)
 *   2. the PASSED quantity merged into the Main Store's Inventory (existing
 *      item incremented, or a new item created)
 *   3. the gate pass flipped to 'QC Checked / Store Accepted' (accepted by the
 *      QC inspector - the store acceptance happened through QC)
 *   4. auto vendor invoice into Finance for the ACCEPTED quantity only
 *      (passedQty x unit price - rejected goods are never invoiced) + the
 *      pending payment alert for the accounts right-holders
 *   5. a return-to-supplier dispatch alert to the gate team when units were
 *      rejected, so logistics can physically reclaim them
 * Either everything commits or nothing does - the store can never hold stock
 * whose inspection was not recorded, and Finance can never invoice goods QC
 * rejected.
 *
 * NOTE: while QC is the checkpoint, the stock merge happens HERE, so the old
 * direct PUT /gate/inward/:id/accept is no longer exercised for inbound goods
 * (the route itself stays for manual keepers' use).
 */
const express = require('express');

const QCInspection = require('../models/QCInspection');
const GateEntry = require('../models/GateEntry');
const Inventory = require('../models/Inventory');
const Invoice = require('../models/Invoice');
const { authenticate, requireSuperAdmin, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate, toNumber } = require('../middleware/validate');
const { asyncHandler, genRef, httpError, isValidObjectId, pick } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);
// QC access: SUPERADMIN, or any holder of the 'qc' / 'qc_view' right (the
// Lab Head, nadeem.tahir, works out of this module alongside his approval
// queue). One guard covers the work queue, the inspection list, the detail
// lookup and the inspect transaction.
router.use(requireAnyRight('qc', 'qc_view'));

/** Business pass/inspection keys ("QCI-1234", "GIN-1234"). */
const BUSINESS_KEY = /^[A-Za-z0-9_.-]{1,40}$/;

/** A gate pass is QC-inspectable only while it still awaits store acceptance. */
const QC_READY_STATUS = 'Pending Store Acceptance';
/** The gate pass status stamped by a committed inspection. */
const QC_CLEARED_STATUS = 'QC Checked / Store Accepted';

/** Body rules for submitting an inspection result. */
const inspectRules = {
    passedQty: { type: 'number', min: 0, max: 1e9, required: true },
    rejectedQty: { type: 'number', min: 0, max: 1e9, default: 0 },
    remarks: { type: 'string', maxLength: 400 },
    rejectReasons: { type: 'array' },
    assignedCode: { type: 'string', maxLength: 50, pattern: /^[A-Za-z0-9._-]*$/ },
    targetRack: { type: 'string', maxLength: 40, default: 'Rack A-1' },
    targetCategory: { type: 'string', maxLength: 80, default: 'General Store' }
};

/**
 * Vendor-quality breakdown of the rejected units. Rules owned by the server:
 *   - every row needs a reason and a positive quantity
 *   - the reasons may not claim MORE units than were rejected
 *   - an unexplained remainder is stored as an explicit 'Unspecified' row (so
 *     the analytics table can surface lazy inspectors rather than hide them)
 * Returns [] when nothing was rejected.
 */
function sanitizeRejectReasons(raw, rejectedQty) {
    if (rejectedQty === 0) return [];

    const rows = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    let total = 0;
    const list = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
            throw httpError(400, 'Every rejection reason must be an object { reason, qty }.');
        }
        const reason = typeof row.reason === 'string' ? row.reason.trim().slice(0, 160) : '';
        if (!reason) throw httpError(400, 'Rejection reasons need a description (max 160 chars).');
        const qty = toNumber(row.qty);
        if (qty === null || qty < 0) throw httpError(400, `Reason "${reason}": qty must be a number >= 0.`);
        if (qty > 0) {
            list.push({ reason, qty: Math.round(qty * 100) / 100 });
            total += Math.round(qty * 100) / 100;
        }
    }
    total = Math.round(total * 100) / 100;
    if (total > rejectedQty) {
        throw httpError(400,
            `The reject reasons describe ${total} unit(s), but only ${rejectedQty} were rejected. Their quantities must not exceed the rejected total.`);
    }

    const remainder = Math.round((rejectedQty - total) * 100) / 100;
    if (remainder > 0) list.push({ reason: 'Unspecified', qty: remainder });
    return list;
}

/**
 * Status derivation - the exact rule the schema enum describes:
 *   all units good            -> 'Passed'
 *   all units rejected        -> 'Rejected'
 *   a mix                     -> 'Partially Passed'
 */
function inspectionOutcome(passedQty, rejectedQty) {
    if (rejectedQty === 0) return 'Passed';
    if (passedQty === 0) return 'Rejected';
    return 'Partially Passed';
}

/** Mongo filter for `:id`, accepting a QC number, a gate pass number, or an _id. */
function inspectionKey(idParam) {
    const key = decodeURIComponent(idParam).trim();
    if (isValidObjectId(key)) return { _id: key };
    if (BUSINESS_KEY.test(key)) {
        // The inspect endpoint must NOT confuse an inspection id with a gate
        // pass id: QCI-* addresses the record, GIN-* addresses its target.
        if (/^QCI-/i.test(key)) return { id: key };
        return { gatePassId: key };
    }
    return null;
}

// ---------------------------------------------------------------------------
// READ
// ---------------------------------------------------------------------------

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await QCInspection.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

/**
 * The QC work queue: inbound passes that still await store acceptance, i.e.
 * the materials sitting between Gate Inward and the Main Store. Each row is
 * the gate pass itself (supplier, item, qty, price) plus the open inspection
 * id when QC already picked the pass up.
 */
router.get('/tasks', asyncHandler(async (req, res) => {
    const passes = await GateEntry.find(
        Object.assign({ status: QC_READY_STATUS }, scopeFilter(req))
    ).sort({ createdAt: -1 }).lean();

    // Annotate with any open inspection per pass, in one query instead of N.
    const passIds = passes.map(p => p.id);
    const openInspections = await QCInspection.find({
        gatePassId: { $in: passIds }
    }).lean();

    const inspectionByPass = new Map(openInspections.map(i => [i.gatePassId, i]));
    const tasks = passes.map(pass => {
        const open = inspectionByPass.get(pass.id);
        return Object.assign({}, pass, {
            inspectionId: open ? open.id : null,
            inspectionStatus: open ? open.status : null
        });
    });

    res.json({ data: tasks });
}));

router.get('/:id', asyncHandler(async (req, res) => {
    const key = inspectionKey(req.params.id);
    let inspection = null;
    if (key && key.id) inspection = await QCInspection.findOne({ id: key.id }).lean();
    else if (key && key._id) inspection = await QCInspection.findById(key._id).lean();

    if (!inspection) return res.status(404).json({ message: 'Inspection record was not found.' });
    res.json(inspection);
}));

// ---------------------------------------------------------------------------
// INSPECT  (the atomic gate -> store merge)
// ---------------------------------------------------------------------------

/**
 * PUT /:id/inspect
 *
 * Every number the client sends is sanitized here: rejectedQty is derived from
 * totalReceivedQty - passedQty when omitted, and the sum can never exceed nor
 * fall short of the received quantity. The client cannot merge one unit more
 * than the gate recorded.
 */
router.put('/:id/inspect', validate(inspectRules), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const committed = await atomicOrRespond(req, res, async (session) => {
        const key = inspectionKey(req.params.id);

        // ---- resolve the inspection record (and the targeted gate pass) ----
        let inspection = null;
        let gateEntry = null;

        if (key && key.id) {
            inspection = await QCInspection.findOne({ id: key.id }).session(session);
        } else if (key && key.gatePassId) {
            gateEntry = await GateEntry.findOne({ id: key.gatePassId }).session(session);
        } else if (key && key._id) {
            inspection = await QCInspection.findById(key._id).session(session);
        }

        if (!gateEntry) {
            gateEntry = inspection
                ? await GateEntry.findOne({ id: inspection.gatePassId }).session(session)
                : null;
        }

        if (!gateEntry) {
            throw httpError(404, `Gate pass "${decodeURIComponent(req.params.id)}" was not found.`);
        }

        // Only passes between the gate and the store are inspectable. A pass
        // that was accepted, lab-flagged or QC-checked is out of QC's reach.
        if (gateEntry.status !== QC_READY_STATUS) {
            throw httpError(409,
                `"${gateEntry.id}" is currently "${gateEntry.status}" - only a gate pass still in "${QC_READY_STATUS}" can be inspected.`);
        }

        // Find-or-create: a QCI-number submit updates its open record; a GIN-
        // number submit adopts an existing one or opens a fresh snapshot.
        if (!inspection) {
            inspection = await QCInspection.findOne({ gatePassId: gateEntry.id, status: 'Pending' }).session(session);
        }
        if (inspection && inspection.status !== 'Pending') {
            throw httpError(409,
                `Inspection "${inspection.id}" was already submitted as "${inspection.status}" - an inspection result is final.`);
        }

        // ---- arithmetic owned by the server ---------------------------------
        const receivedQty = Number(gateEntry.qty || 0);
        if (!(receivedQty > 0)) {
            throw httpError(400, 'This pass records no quantity, so there is nothing to inspect.');
        }

        const passedQty = Math.round(Number(body.passedQty) * 100) / 100;
        if (passedQty == null || !(passedQty >= 0) || passedQty > receivedQty) {
            throw httpError(400,
                `passedQty must be between 0 and the received quantity (${receivedQty}).`);
        }
        // rejectedQty is whatever the supplier did NOT pass - the two must
        // always add up to the received quantity.
        const rejectedQty = Math.round((receivedQty - passedQty) * 100) / 100;

        if (!inspection) {
            inspection = new QCInspection({
                id: genRef('QCI'),
                gatePassId: gateEntry.id,
                itemCode: gateEntry.assignedCode || '',
                itemName: gateEntry.itemName || '',
                totalReceivedQty: receivedQty,
                passedQty,
                rejectedQty,
                status: 'Pending',
                remarks: String(body.remarks || '').trim().slice(0, 400),
                rejectReasons: sanitizeRejectReasons(body.rejectReasons, rejectedQty)
            });
            inspection.company = req.user.role === 'SUPERADMIN' ? (gateEntry.company || null) : req.user.company;
        } else {
            inspection.itemCode = gateEntry.assignedCode || inspection.itemCode;
            inspection.itemName = gateEntry.itemName || inspection.itemName;
            inspection.totalReceivedQty = receivedQty;
            inspection.passedQty = passedQty;
            inspection.rejectedQty = rejectedQty;
            inspection.remarks = String(body.remarks || '').trim().slice(0, 400);
            inspection.rejectReasons = sanitizeRejectReasons(body.rejectReasons, rejectedQty);
        }

        // ---- 1. stock merge (the Main Store only ever receives PASSED units) --
        let item = null;
        let created = false;
        if (passedQty > 0) {
            const assignedCode = String(body.assignedCode || gateEntry.assignedCode || '').trim();
            const targetRack = String(body.targetRack || 'Rack A-1').trim();
            const targetCategory = String(body.targetCategory || 'General Store').trim();

            // Same locate-and-merge rule as the direct gate-accept flow: the
            // chosen code first, then the item name from the pass.
            if (assignedCode) item = await Inventory.findOne({ code: assignedCode }).session(session);
            if (!item && gateEntry.itemName) {
                item = await Inventory.findOne({ sku: gateEntry.itemName }).session(session);
            }

            if (item) {
                item.code = assignedCode || item.code;
                item.qty = Number(item.qty || 0) + passedQty;
                if (Number(gateEntry.price) > 0) item.price = Number(gateEntry.price);
                await item.save({ session });
            } else {
                item = new Inventory({
                    code: assignedCode,
                    sku: gateEntry.itemName,
                    category: targetCategory,
                    rack: targetRack,
                    qty: passedQty,
                    minQty: 10,
                    price: Number(gateEntry.price || 0)
                });
                if (!item.company) item.company = req.user.role === 'SUPERADMIN' ? null : req.user.company;
                await item.save({ session });   // validation failure aborts the whole transaction
                created = true;
            }

            inspection.mergedItemCode = item.code;
            inspection.mergedItemCreated = created;
        }

        // ---- 2. the inspection verdict --------------------------------------
        inspection.status = inspectionOutcome(passedQty, rejectedQty);
        inspection.inspectedBy = req.user.username;
        inspection.inspectedAt = new Date();
        await inspection.save({ session });

        // ---- 3. gate pass cleared through QC (acceptance happened here) ------
        gateEntry.status = QC_CLEARED_STATUS;
        gateEntry.acceptedBy = req.user.username;
        gateEntry.acceptedAt = new Date();

        // ---- 4. Finance: vendor invoice for the accepted quantity only -------
        let invoice = null;
        const invoiceAmount = Number((passedQty * Number(gateEntry.price || 0)).toFixed(2));
        if (invoiceAmount > 0) {
            invoice = new Invoice({
                id: genRef('INV'),
                client: gateEntry.supplier || 'Unknown Supplier',
                amount: invoiceAmount,
                desc: `Auto vendor invoice for QC-passed goods of Gate Inward ${gateEntry.id} - ${passedQty} of ${receivedQty} x ${gateEntry.itemName || 'item'} @ ${gateEntry.price}`,
                status: 'Pending',
                source: 'qc',
                sourceId: gateEntry.id,
                gatePassId: gateEntry.id
            });
            invoice.company = req.user.role === 'SUPERADMIN' ? (gateEntry.company || null) : req.user.company;
            await invoice.save({ session });
            gateEntry.invoiceId = invoice.id;
            inspection.invoiceId = invoice.id;
        }

        // Re-save the pass with the invoice reference attached (one doc write).
        await gateEntry.save({ session });

        // ---- 5. accounts alert (same transaction as the invoice above) -------
        if (invoice) {
            await pushNotification({
                type: 'PAYMENT_PENDING',
                title: `Supplier payment pending - ${invoice.id}`,
                message: `QC passed ${passedQty} of ${receivedQty} x ${gateEntry.itemName || 'material'} from ${invoice.client} (pass ${gateEntry.id}). Vendor invoice ${invoice.id} of PKR ${invoice.amount} awaits payment.`,
                right: 'accounts',
                sourceModule: 'qc',
                refType: 'invoice',
                refId: invoice.id,
                raisedBy: req.user.username,
                company: invoice.company
            }, session);
        }

        // ---- 6. gate team alert for physical return of rejected units --------
        if (rejectedQty > 0) {
            const reasonsText = (inspection.rejectReasons || [])
                .filter(r => r.qty > 0)
                .map(r => `${r.reason}: ${r.qty}`)
                .join(', ');
            await pushNotification({
                type: 'DISPATCH_PENDING',
                title: `QC rejection on pass ${gateEntry.id} - return to supplier`,
                message: `QC rejected ${rejectedQty} of ${receivedQty} x ${gateEntry.itemName || 'material'} from ${gateEntry.supplier || 'the supplier'}${reasonsText ? ` (${reasonsText})` : ''}. ${inspection.remarks ? `QC remarks: ${inspection.remarks} ` : ''}Arrange the return with the supplier.`,
                right: 'gate',
                sourceModule: 'qc',
                refType: 'gate-inward',
                refId: gateEntry.id,
                raisedBy: req.user.username,
                company: gateEntry.company
            }, session);
        }

        return {
            inspection: inspection.toObject(),
            pass: gateEntry.toObject(),
            item: item ? item.toObject() : null,
            created,
            invoice: invoice ? invoice.toObject() : null
        };
    }, 'QC');

    // Transaction was rejected - the response has already been sent.
    if (!committed) return;

    // Written only AFTER the commit, so the audit trail can never claim an
    // inspection that was rolled back.
    await writeAudit(req, 'INSPECT', 'qc-inspection', committed.inspection._id, {
        inspection: committed.inspection.id,
        gatePass: committed.pass.id,
        status: committed.inspection.status,
        passedQty: committed.inspection.passedQty,
        rejectedQty: committed.inspection.rejectedQty,
        rejectReasons: (committed.inspection.rejectReasons || []).map(r => `${r.reason}: ${r.qty}`),
        mergedInto: committed.inspection.mergedItemCode,
        created: committed.created,
        autoInvoice: committed.invoice ? committed.invoice.id : null,
        remarks: committed.inspection.remarks || null
    });

    res.json(committed);
}));

module.exports = router;
