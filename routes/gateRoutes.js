/**
 * Gate logistics - inward and outward passes.
 *
 * Mounted at BOTH the REST-style path and the path app.js already uses:
 *   /api/v1/gate/inward    and   /api/v1/gate-entries
 *   /api/v1/gate/outward   and   /api/v1/gate-outward
 * Both share these handlers, so the front-end works without an edit.
 *
 * SEPARATION OF DUTIES: raising a pass needs the 'gate' right; accepting one
 * into warehouse stock additionally needs the 'inventory' right, mirroring the
 * rule in app.js acceptGateInward().
 */
const express = require('express');

const GateEntry = require('../models/GateEntry');
const GateOutward = require('../models/GateOutward');
const Inventory = require('../models/Inventory');
const Invoice = require('../models/Invoice');
const QCInspection = require('../models/QCInspection');
const PurchaseOrder = require('../models/PurchaseOrder');
const Vendor = require('../models/Vendor');
const { authenticate, requireRight, requireEditRight, requireAnyRight, hasRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, genRef, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

/** Shared field rules for gate documents. */
const gateCommonRules = {
    id: { type: 'string', maxLength: 40 },
    timestamp: { type: 'string', maxLength: 40 },
    qty: { type: 'number', min: 0, max: 1e9, default: 0 },
    price: { type: 'number', min: 0, max: 1e12, default: 0 }
};

const inwardRules = Object.assign({}, gateCommonRules, {
    supplier: { type: 'string', maxLength: 120 },
    driverName: { type: 'string', maxLength: 120 },
    driverPhone: { type: 'string', maxLength: 40 },
    vehicleNo: { type: 'string', maxLength: 40 },
    requestedBy: { type: 'string', maxLength: 120 },
    purpose: { type: 'string', maxLength: 120 },
    destination: { type: 'string', maxLength: 80 },
    itemName: { type: 'string', maxLength: 160 },
    // MATCO WORKFLOW - Stage 2 conditional QC:
    //   Raw Material - Corn / Boiler Fuel -> Lab/QC inspection + sample clearance
    //   General/Consumables               -> skips QC entirely, auto-stocked
    materialType: {
        type: 'string',
        maxLength: 60,
        enum: ['Raw Material - Corn', 'Boiler Fuel', 'General/Consumables'],
        default: 'General/Consumables'
    },
    assignedCode: { type: 'string', maxLength: 50 },
    status: { type: 'string', maxLength: 80 },
    // PO-LINKED INWARD (Feature 3): the gatekeeper selects an active PO and the
    // server enforces the over-delivery lock against the remaining quantity.
    poNumber: { type: 'string', maxLength: 40 }
});

const outwardRules = Object.assign({}, gateCommonRules, {
    dispatchDept: { type: 'string', maxLength: 80 },
    passType: { type: 'string', maxLength: 80 },
    isReturnable: { type: 'boolean', default: false },
    receiverName: { type: 'string', maxLength: 120 },
    receiverAddress: { type: 'string', maxLength: 240 },
    carrierName: { type: 'string', maxLength: 120 },
    trackingNo: { type: 'string', maxLength: 80 },
    purpose: { type: 'string', maxLength: 200 },
    authorizedBy: { type: 'string', maxLength: 120 },
    itemName: { type: 'string', maxLength: 160 },
    itemCode: { type: 'string', maxLength: 50 },
    returnDate: { type: 'string', maxLength: 40 },
    status: { type: 'string', maxLength: 80 },
    returnedTimestamp: { type: 'string', maxLength: 40 }
});

/** Accepting a pass: the storekeeper's three decisions. */
const acceptRules = {
    assignedCode: { type: 'string', maxLength: 50, pattern: /^[A-Za-z0-9._-]*$/ },
    targetRack: { type: 'string', maxLength: 40, default: 'Rack A-1' },
    targetCategory: { type: 'string', maxLength: 80, default: 'General Store' }
};

const GATE_INWARD_FIELDS = ['timestamp', 'supplier', 'driverName', 'driverPhone', 'vehicleNo',
    'requestedBy', 'purpose', 'destination', 'itemName', 'materialType', 'assignedCode', 'qty', 'price', 'status'];

/** The three Material Types of the Matco workflow. */
const MATERIAL_TYPES = ['Raw Material - Corn', 'Boiler Fuel', 'General/Consumables'];
const CONSUMABLE_TYPE = 'General/Consumables';

const GATE_OUTWARD_FIELDS = ['timestamp', 'dispatchDept', 'passType', 'isReturnable', 'receiverName',
    'receiverAddress', 'carrierName', 'trackingNo', 'purpose', 'authorizedBy', 'itemName',
    'itemCode', 'qty', 'returnDate', 'status', 'returnedTimestamp'];

/**
 * Gate inward update guard for the generic PUT.
 *
 * Accepting a pass (status -> 'Accepted') is deliberately NOT allowed here: it
 * must go through PUT /:id/accept, which merges stock in the same transaction.
 * This route therefore only handles acknowledgments such as "Accepted by Lab".
 */
function requireGatePassUpdate(req, res, next) {
    if (!hasRight(req.user, 'gate')) {
        return res.status(403).json({ message: 'Forbidden: gatekeeper logistics rights are required.' });
    }
    return next();
}

/**
 * DATA GOVERNANCE GUARD - editing/deleting HISTORICAL gate transactions
 * (inward AND outward) is reserved for the Admin (SUPERADMIN role) only.
 * Gatekeepers and store users get 403 on all four admin endpoints.
 */
function requireSuperAdminOnly(req, res, next) {
    if (!req.user || req.user.role !== 'SUPERADMIN') {
        return res.status(403).json({ message: 'Forbidden: only the Admin (SUPERADMIN) may edit or delete historical gate transactions.' });
    }
    return next();
}

/** The statuses whose pass quantities already live in the Store Inventory. */
const STOCKED_STATUSES = ['Completed', 'Accepted'];
const STORE_DESTINATIONS = ['Main Store', 'Raw Warehouse'];

/** Whether a pass's received quantity has already been merged into stock. */
function wasPassStocked(pass) {
    return !!pass && STOCKED_STATUSES.includes(pass.status) && STORE_DESTINATIONS.includes(pass.destination);
}

/** Locates the stock item a stocked pass merged into (code first, then sku). */
async function findStockedItem(pass, session) {
    let item = null;
    if (pass.assignedCode) item = await Inventory.findOne({ code: pass.assignedCode }).session(session);
    if (!item && pass.itemName) item = await Inventory.findOne({ sku: pass.itemName }).session(session);
    return item;
}

/**
 * ADMIN EDIT: reconciles stock with an edited quantity on a pass that was
 * already auto-stocked/accepted. Applies the delta to the matched item and
 * clamps at zero so stock can never go negative. MUST run in a session.
 */
async function reconcileEditedStock(pass, oldQty, session) {
    const delta = Number(pass.qty || 0) - Number(oldQty || 0);
    if (!delta) return null;

    const item = await findStockedItem(pass, session);
    if (!item) {
        // The item no longer exists - recreate it with the corrected quantity.
        if (Number(pass.qty) > 0) {
            const item2 = new Inventory({
                code: pass.assignedCode || genRef('ITM'),
                sku: pass.itemName,
                category: 'General Store',
                rack: 'Rack A-1',
                qty: Number(pass.qty),
                minQty: 10,
                price: Number(pass.price || 0)
            });
            await item2.save({ session });
            return item2;
        }
        return null;
    }
    item.qty = Math.max(0, Number(item.qty || 0) + delta);
    await item.save({ session });
    return item;
}

// ---------------------------------------------------------------------------
// Inward
// ---------------------------------------------------------------------------
const inwardRouter = express.Router();
inwardRouter.use(authenticate);

/**
 * Shared stock merge for the inward workflow (MATCO - Stage 2 auto-stocking).
 *
 * Locates the stock item by the assigned code (falling back to the pass's
 * item name), then atomically adds the pass's received quantity to stock -
 * creating the item when it does not exist yet. Called by:
 *   - POST /              (General/Consumables: gate auto-stocks, QC skipped)
 *   - PUT /:id/qc-clear   (Raw/Fuel: QC clearance auto-stocks the delivery)
 *   - PUT /:id/receive    (legacy manual store receive - kept as fallback)
 *
 * MUST run inside a transaction session.
 */
async function mergePassIntoInventory(pass, session, req, opts = {}) {
    const assignedCode = String(opts.assignedCode || '').trim();
    const targetRack = String(opts.targetRack || 'Rack A-1').trim();
    const targetCategory = String(opts.targetCategory || 'General Store').trim();

    const receivedQty = Number(pass.qty || 0);
    if (!(receivedQty > 0)) throw httpError(400, 'This pass records no quantity, so there is nothing to merge.');

    let item = null;
    if (assignedCode) item = await Inventory.findOne({ code: assignedCode }).session(session);
    if (!item && pass.itemName) item = await Inventory.findOne({ sku: pass.itemName }).session(session);

    let created = false;
    if (item) {
        item.qty = Number(item.qty || 0) + receivedQty;
        if (Number(pass.price) > 0) item.price = Number(pass.price);
        await item.save({ session });
    } else {
        item = new Inventory({
            code: assignedCode || genRef('ITM'),
            sku: pass.itemName,
            category: targetCategory,
            rack: targetRack,
            qty: receivedQty,
            minQty: 10,
            price: Number(pass.price || 0)
        });
        // A new item inherits the acting user's company (same rule as an
        // ordinary create) rather than the pass's.
        if (!item.company) item.company = req.user.role === 'SUPERADMIN' ? null : req.user.company;
        await item.save({ session });   // validation failure here aborts the whole transaction
        created = true;
    }

    return { item, created };
}

inwardRouter.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await GateEntry.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

/**
 * GET /po-options - FEATURE 3: the "Link Purchase Order (PO #)" dropdown.
 * Lists every ACTIVE (Approved_Issued / Partially_Received) PO with its
 * ordered / received / remaining quantities so the gatekeeper can see exactly
 * how much may still be delivered. Blacklisted vendors are excluded.
 */
inwardRouter.get('/po-options', requireRight('gate'), asyncHandler(async (req, res) => {
    const orders = await PurchaseOrder.find({
        ...scopeFilter(req),
        status: { $in: ['Approved_Issued', 'Partially_Received'] }
    }).sort({ createdAt: -1 }).lean();

    const data = [];
    for (const order of orders) {
        // eslint-disable-next-line no-await-in-loop
        const vendor = order.vendorId
            ? await Vendor.findById(order.vendorId).lean().catch(() => null)
            : null;
        if (vendor && vendor.status === 'Blacklisted') continue;

        const ordered = (order.items || []).reduce((s, i) => s + (Number(i.orderedQty) || 0), 0);
        const received = (order.items || []).reduce((s, i) => s + (Number(i.receivedQty) || 0), 0);
        const remaining = Math.round((ordered - received) * 100) / 100;
        if (remaining <= 0) continue;

        data.push({
            poNumber: order.poNumber || order.id,
            vendorName: order.vendorName || order.supplier,
            status: order.status,
            totalAmount: Number(order.totalAmount || order.totalCost || 0),
            orderedQty: ordered,
            receivedQty: received,
            remainingQty: remaining,
            items: (order.items || []).map((i) => ({
                itemCode: i.itemCode || i.code || '',
                itemName: i.itemName || i.name || '',
                orderedQty: Number(i.orderedQty) || 0,
                receivedQty: Number(i.receivedQty) || 0,
                remainingQty: Math.max(0, Math.round(((Number(i.orderedQty) || 0) - (Number(i.receivedQty) || 0)) * 100) / 100)
            }))
        });
    }

    res.json({ data });
}));

/**
 * Validates a PO-linked delivery and reserves the quantity against the PO.
 * Returns the PO document (unsaved when a session is used; the caller saves it
 * inside its transaction). Throws 409 when the delivery would exceed the
 * remaining ordered quantity.
 */
async function reserveAgainstPO(poNumber, qty, passId, username, session) {
    const key = String(poNumber || '').trim();
    let query = PurchaseOrder.findOne({
        $or: [{ poNumber: key }, { id: key }]
    });
    if (session) query = query.session(session);
    const order = await query;
    if (!order) throw httpError(404, `Linked purchase order "${key}" was not found.`);
    if (!['Approved_Issued', 'Partially_Received'].includes(order.status)) {
        throw httpError(409, `PO ${order.poNumber || order.id} is ${order.status} - only an issued PO can receive goods.`);
    }

    const vendor = order.vendorId ? await Vendor.findById(order.vendorId).lean() : null;
    if (vendor && vendor.status === 'Blacklisted') {
        throw httpError(403, `Vendor "${vendor.name}" is BLACKLISTED - deliveries are blocked.`);
    }

    const ordered = (order.items || []).reduce((s, i) => s + (Number(i.orderedQty) || 0), 0);
    const received = (order.items || []).reduce((s, i) => s + (Number(i.receivedQty) || 0), 0);
    const remaining = Math.round((ordered - received) * 100) / 100;
    const incoming = Number(qty) || 0;

    if (incoming > remaining) {
        throw httpError(409,
            `OVER-DELIVERY BLOCKED: PO ${order.poNumber || order.id} has only ${remaining} remaining ` +
            `(ordered ${ordered}, already received ${received}) - this delivery is ${incoming}.`);
    }

    // Distribute the receipt across the outstanding lines, first line first.
    let left = incoming;
    for (const item of order.items) {
        if (left <= 0) break;
        const lineOrdered = Number(item.orderedQty) || 0;
        const lineReceived = Number(item.receivedQty) || 0;
        const lineRemaining = Math.max(0, lineOrdered - lineReceived);
        const take = Math.min(lineRemaining, left);
        item.receivedQty = Math.round((lineReceived + take) * 100) / 100;
        left = Math.round((left - take) * 100) / 100;
    }

    const newReceived = (order.items || []).reduce((s, i) => s + (Number(i.receivedQty) || 0), 0);
    order.status = newReceived >= ordered ? 'Completed_GRN' : 'Partially_Received';
    order.receipts = order.receipts || [];
    order.receipts.push({ gatePassId: passId, qty: incoming, receivedBy: username, receivedAt: new Date() });

    return { order, remainingBefore: remaining, orderedTotal: ordered };
}

/**
 * POST / - the gatekeeper logs a delivery (MATCO - Stage 2 CONDITIONAL QC):
 *
 *   'Raw Material - Corn' | 'Boiler Fuel' -> status Pending_QC; the delivery
 *       goes to the Lab/QC portal for sample acceptance + QC clearance.
 *
 *   'General/Consumables' (tissues, chemicals, kits ...) -> skips QC ENTIRELY:
 *       ONE atomic transaction merges the quantities straight into Store
 *       Inventory and closes the pass as Completed (auto vendor invoice +
 *       toast alerts to Store and Gate).
 */
inwardRouter.post('/', requireRight('gate'), validate(inwardRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, GATE_INWARD_FIELDS);
    payload.id = String((req.body || {}).id || genRef('GIN'));
    payload.materialType = MATERIAL_TYPES.includes(payload.materialType) ? payload.materialType : CONSUMABLE_TYPE;

    if (await GateEntry.findOne({ id: payload.id })) {
        return res.status(409).json({ message: `Gate pass "${payload.id}" already exists.` });
    }

    // ---- FEATURE 3: PO-LINKED DELIVERY + OVER-DELIVERY LOCK ---------------
    // The gatekeeper may point the pass at an active PO. The server validates
    // the remaining quantity BEFORE anything is written and reserves the qty.
    let linkedPo = null;
    if (req.body.poNumber) {
        try {
            linkedPo = await reserveAgainstPO(req.body.poNumber, payload.qty, payload.id, req.user.username, null);
        } catch (error) {
            return res.status(error.status || 400).json({ message: error.message });
        }
        payload.poNumber = linkedPo.order.poNumber || linkedPo.order.id;
        payload.poVendorName = linkedPo.order.vendorName || linkedPo.order.supplier;
        payload.poRemainingBefore = linkedPo.remainingBefore;
    }

    // ---- GENERAL/CONSUMABLES (store-bound): gate clearance auto-stocks -----
    // Department-bound passes keep the legacy "Pending Dept Ack" flow.
    const storeBound = payload.destination === 'Main Store' || payload.destination === 'Raw Warehouse';
    if (storeBound && payload.materialType === CONSUMABLE_TYPE) {
        const committed = await atomicOrRespond(req, res, async (session) => {
            const created = await new GateEntry(applyScope({
                ...payload,
                status: 'Completed',
                acceptedBy: req.user.username,
                acceptedAt: new Date()
            }, req)).save({ session });

            const merged = await mergePassIntoInventory(created, session, req, { assignedCode: payload.assignedCode });

            // FEATURE 3: the PO's receivedQty is incremented in the SAME
            // transaction that stocks the goods.
            if (linkedPo) await linkedPo.order.save({ session });

            // Quantified delivery => automatic vendor invoice (same rule as
            // the accept/qc-clear flows: Finance is told when goods land).
            let invoice = null;
            const receivedQty = Number(created.qty || 0);
            const invoiceAmount = Number((receivedQty * Number(created.price || 0)).toFixed(2));
            if (invoiceAmount > 0) {
                invoice = new Invoice({
                    id: genRef('INV'),
                    client: created.supplier || 'Unknown Supplier',
                    amount: invoiceAmount,
                    desc: `Auto vendor invoice for Gate Inward ${created.id} - ${receivedQty} x ${created.itemName || 'item'} @ ${created.price}`,
                    status: 'Pending',
                    source: 'gate-inward',
                    sourceId: created.id,
                    gatePassId: created.id
                });
                invoice.company = req.user.role === 'SUPERADMIN' ? (created.company || null) : req.user.company;
                await invoice.save({ session });
                created.invoiceId = invoice.id;
                await created.save({ session });
            }

            // Store Manager: the goods are already in your stock.
            await pushNotification({
                type: 'MATERIAL_ISSUED',
                title: `Pass ${created.id} auto-stocked (General/Consumables)`,
                message: `Gate cleared ${receivedQty} x ${created.itemName || 'material'} from ${created.supplier || 'the supplier'} (pass ${created.id}). General/Consumables skip QC - ${merged.item.code} now holds ${merged.item.qty} units.`,
                right: 'inventory',
                sourceModule: 'gate',
                refType: 'gate-inward',
                refId: created.id,
                raisedBy: req.user.username,
                company: created.company
            }, session);

            if (invoice) {
                await pushNotification({
                    type: 'PAYMENT_PENDING',
                    title: `Supplier payment pending - ${invoice.id}`,
                    message: `Gate received ${receivedQty} x ${created.itemName || 'material'} from ${invoice.client} (pass ${created.id}). Vendor invoice ${invoice.id} of PKR ${invoice.amount} awaits payment.`,
                    right: 'accounts',
                    sourceModule: 'gate',
                    refType: 'invoice',
                    refId: invoice.id,
                    raisedBy: req.user.username,
                    company: invoice.company
                }, session);
            }

            // BRIDGE: the GRN Coordinator (hamza.rizvi, 'grn_verify') is told a
            // PO delivery has landed so the GRN can be verified.
            if (linkedPo) {
                await pushNotification({
                    type: 'MATERIAL_REQUEST',
                    title: `GRN updated - ${linkedPo.order.poNumber || linkedPo.order.id}`,
                    message: `${req.user.username} received ${receivedQty} against PO ${linkedPo.order.poNumber || linkedPo.order.id} (${linkedPo.order.vendorName || linkedPo.order.supplier}) via gate pass ${created.id}. Remaining before delivery: ${linkedPo.remainingBefore}. Verify the GRN.`,
                    right: 'grn_verify',
                    sourceModule: 'procurement',
                    refType: 'purchase-order',
                    refId: linkedPo.order.poNumber || linkedPo.order.id,
                    raisedBy: req.user.username,
                    company: created.company
                }, session);
            }

            return { pass: created.toObject(), item: merged.item.toObject(), created: merged.created };
        }, 'GATE-CONSUMABLE');

        if (!committed) return;

        await writeAudit(req, 'CREATE', 'gate-inward', committed.pass.id, {
            supplier: committed.pass.supplier,
            qty: committed.pass.qty,
            materialType: committed.pass.materialType,
            autoStocked: true,
            itemCode: committed.item.code
        });
        return res.status(201).json(committed.pass);
    }

    // ---- RAW MATERIAL / BOILER FUEL: straight to Lab/QC --------------------
    // Store-bound passes are held at the QC checkpoint; department-bound
    // passes keep the direct department-acknowledgment flow (default status
    // is applied server-side when the client omits it).
    if (payload.destination === 'Main Store' || payload.destination === 'Raw Warehouse') {
        payload.status = 'Pending_QC';
    } else if (!payload.status) {
        payload.status = `Pending Dept Ack (${payload.destination || 'Department'})`;
    }
    const created = await new GateEntry(applyScope(payload, req)).save();

    // FEATURE 3: PO receipt (raw/fuel deliveries are physically received at
    // the gate; Lab QC still decides whether the stock is released).
    if (linkedPo) {
        await linkedPo.order.save();
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `GRN updated - ${linkedPo.order.poNumber || linkedPo.order.id}`,
            message: `${req.user.username} received ${created.qty} against PO ${linkedPo.order.poNumber || linkedPo.order.id} (${linkedPo.order.vendorName || linkedPo.order.supplier}) via gate pass ${created.id}. Remaining before delivery: ${linkedPo.remainingBefore}.`,
            right: 'procurement',
            sourceModule: 'procurement',
            refType: 'purchase-order',
            refId: linkedPo.order.poNumber || linkedPo.order.id,
            raisedBy: req.user.username,
            company: created.company
        });
        // BRIDGE: dedicated alert to the GRN Coordinator (hamza.rizvi).
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `GRN updated - ${linkedPo.order.poNumber || linkedPo.order.id}`,
            message: `${req.user.username} received ${created.qty} against PO ${linkedPo.order.poNumber || linkedPo.order.id} (${linkedPo.order.vendorName || linkedPo.order.supplier}) via gate pass ${created.id}. Remaining before delivery: ${linkedPo.remainingBefore}. Verify the GRN.`,
            right: 'grn_verify',
            sourceModule: 'procurement',
            refType: 'purchase-order',
            refId: linkedPo.order.poNumber || linkedPo.order.id,
            raisedBy: req.user.username,
            company: created.company
        });
    }

    // Lab/QC portal is told a raw/fuel delivery is waiting for inspection.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Raw/Fuel delivery ${created.id} awaiting QC`,
        message: `${req.user.username} logged ${created.qty} x ${created.itemName || 'material'} (${created.materialType}) from ${created.supplier || 'the supplier'} (pass ${created.id}). Accept the sample and run the QC inspection.`,
        right: 'lab_head',
        sourceModule: 'gate',
        refType: 'gate-inward',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    });
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Raw/Fuel delivery ${created.id} awaiting QC`,
        message: `${req.user.username} logged ${created.qty} x ${created.itemName || 'material'} (${created.materialType}) from ${created.supplier || 'the supplier'} (pass ${created.id}). Accept the sample and run the QC inspection.`,
        right: 'lab_requisition',
        sourceModule: 'gate',
        refType: 'gate-inward',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    });

    await writeAudit(req, 'CREATE', 'gate-inward', created.id, { supplier: created.supplier, qty: created.qty, materialType: created.materialType });
    res.status(201).json(created);
}));

/**
 * PUT /api/v1/gate/inward/:id  (ADMIN ONLY - data governance)
 *
 * Edits a HISTORICAL inward transaction. Regular gatekeepers/store users get
 * 403. Because a Completed/Accepted pass's quantity may already live in the
 * Store Inventory, the edit runs as ONE atomic transaction that also
 * reconciles the stock (delta applied, clamped at zero) when the quantity
 * changed on a stocked pass.
 */
inwardRouter.put('/:id', requireSuperAdminOnly, asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const updates = pick(req.body, GATE_INWARD_FIELDS);
    delete updates.id;   // the printed pass number is immutable

    // Statuses that mean "stock merged" must only ever be produced by the
    // dedicated transactional endpoints below - never by a raw edit.
    if (updates.status && STOCKED_STATUSES.includes(updates.status)) {
        return res.status(400).json({
            message: 'Status changes to Accepted/Completed must go through their dedicated endpoints (accept / qc-clear / receive).'
        });
    }

    const committed = await atomicOrRespond(req, res, async (session) => {
        const pass = await GateEntry.findOne({ id: passId }).session(session);
        if (!pass) throw httpError(404, `Gate pass "${passId}" was not found.`);

        const oldQty = Number(pass.qty || 0);
        const stocked = wasPassStocked(pass);

        Object.assign(pass, updates);
        if (Number(pass.qty) < 0) throw httpError(400, 'Quantity cannot be negative.');

        let item = null;
        if (stocked) item = await reconcileEditedStock(pass, oldQty, session);

        await pass.save({ session });
        return { pass: pass.toObject(), item: item ? item.toObject() : null, stocked };
    }, 'GATE-ADMIN-EDIT');

    if (!committed) return;

    await writeAudit(req, 'ADMIN_UPDATE', 'gate-inward', passId, updates);
    res.json(committed);
}));

/**
 * PUT /api/v1/gate/inward/:id/ack - cross-department acknowledgment
 * ("Accepted by <destination>"). Status-only; no stock is touched.
 */
inwardRouter.put('/:id/ack', requireGatePassUpdate, asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const status = String((req.body || {}).status || '').trim();
    if (!status || status.startsWith('Accepted by') === false) {
        return res.status(400).json({ message: 'Only "Accepted by <department>" acknowledgments are allowed on this endpoint.' });
    }

    const updated = await GateEntry.findOneAndUpdate(
        { id: passId }, { $set: { status } }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Gate pass "${passId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'gate-inward', passId, { status });
    res.json(updated);
}));

/**
 * DELETE /api/v1/gate/inward/:id  (ADMIN ONLY - data governance)
 *
 * Removes a historical inward transaction. If the pass had already been
 * auto-stocked/accepted, the SAME transaction also reverses its stock
 * contribution (quantity deducted, clamped at zero - stock can never go
 * negative), removes the linked QC inspection records and deletes the still
 * pending auto vendor invoice, so no orphaned finance record survives.
 */
inwardRouter.delete('/:id', requireSuperAdminOnly, asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const pass = await GateEntry.findOne({ id: passId }).session(session);
        if (!pass) throw httpError(404, `Gate pass "${passId}" was not found.`);

        let item = null;
        if (wasPassStocked(pass) && Number(pass.qty) > 0) {
            item = await findStockedItem(pass, session);
            if (item) {
                item.qty = Math.max(0, Number(item.qty || 0) - Number(pass.qty));
                await item.save({ session });
            }
        }

        const inspections = await QCInspection.deleteMany({ gatePassId: pass.id }).session(session);
        const voidedInvoices = await Invoice.deleteMany({
            sourceId: pass.id, source: { $in: ['gate-inward', 'qc'] }, status: 'Pending'
        }).session(session);

        await pass.deleteOne({ session });

        return { pass: pass.toObject(), item: item ? item.toObject() : null, inspections: inspections.deletedCount, voidedInvoices: voidedInvoices.deletedCount };
    }, 'GATE-ADMIN-DELETE');

    if (!committed) return;

    await writeAudit(req, 'ADMIN_DELETE', 'gate-inward', passId, { supplier: committed.pass.supplier, qty: committed.pass.qty });
    res.json({ message: `Gate pass ${passId} deleted.`, item: committed.item, inspectionsRemoved: committed.inspections, invoicesRemoved: committed.voidedInvoices });
}));

/**
 * PUT /api/v1/gate/inward/:id/accept
 *
 * Accepts an inward pass AND merges the received goods into stock as ONE atomic
 * database transaction. Previously the browser issued two independent requests
 * (POST/PUT /inventory then PUT /gate-entries/:id); if the first succeeded and
 * the second failed, stock and pass status disagreed with no way to recover.
 *
 * Everything below runs inside session.withTransaction(): either BOTH the
 * GateEntry status and the Inventory quantity are committed, or NEITHER is.
 *
 * REQUIRES a MongoDB replica set. A standalone mongod does not support
 * multi-document transactions; the route then returns 503 with an explanation
 * rather than silently degrading to a non-atomic write.
 *
 * Authorisation: needs BOTH the 'gate' right (it is a gate operation) and the
 * 'inventory' right (it changes warehouse stock) - the server-side twin of the
 * separation-of-duties rule.
 *
 * Body: { assignedCode?, targetRack?, targetCategory? }
 * 200:  { pass, item, created }
 */
inwardRouter.put('/:id/accept', requireRight('gate', 'inventory'), validate(acceptRules), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const body = req.body || {};

    const assignedCode = String(body.assignedCode || '').trim();
    const targetRack = String(body.targetRack || 'Rack A-1').trim();
    const targetCategory = String(body.targetCategory || 'General Store').trim();

    /**
     * ONE atomic transaction now covers FOUR connected writes:
     *   1. merge the received goods into Inventory stock
     *   2. flip the GateEntry status -> Accepted
     *   3. auto-book the supplier invoice into Finance (Accounts sees it instantly)
     *   4. raise the "pending supplier payment" notification for accounts
     * Either all four commit or none do - Finance can never hold an invoice
     * whose stock never arrived, and Store can never accept stock that was
     * never invoiced.
     */
    const committed = await atomicOrRespond(req, res, async (session) => {
        const gateEntry = await GateEntry.findOne({ id: passId }).session(session);
        if (!gateEntry) throw httpError(404, `Gate pass "${passId}" was not found.`);

        // Guard against a double submit merging the same delivery twice.
        if (gateEntry.status === 'Accepted') {
            throw httpError(409, 'This pass has already been accepted and its stock merged.');
        }

        const receivedQty = Number(gateEntry.qty || 0);
        if (!(receivedQty > 0)) {
            throw httpError(400, 'This pass records no quantity, so there is nothing to merge.');
        }

        // Locate the stock item by the code the storekeeper chose, otherwise
        // fall back to matching the item name from the pass.
        let item = null;
        if (assignedCode) item = await Inventory.findOne({ code: assignedCode }).session(session);
        if (!item && gateEntry.itemName) {
            item = await Inventory.findOne({ sku: gateEntry.itemName }).session(session);
        }

        let created = false;

        if (item) {
            item.code = assignedCode || item.code;
            item.qty = Number(item.qty || 0) + receivedQty;
            if (Number(gateEntry.price) > 0) item.price = Number(gateEntry.price);
            await item.save({ session });
        } else {
            item = new Inventory({
                code: assignedCode,
                sku: gateEntry.itemName,
                category: targetCategory,
                rack: targetRack,
                qty: receivedQty,
                minQty: 10,
                price: Number(gateEntry.price || 0)
            });
            // A new item inherits the acting user's company (same rule as
            // an ordinary create) rather than the pass's.
            if (!item.company) item.company = req.user.role === 'SUPERADMIN' ? null : req.user.company;
            await item.save({ session });   // validation failure here aborts the whole transaction
            created = true;
        }

        gateEntry.status = 'Accepted';
        gateEntry.acceptedBy = req.user.username;
        gateEntry.acceptedAt = new Date();

        // ---- FINANCE INTEGRATION -----------------------------------------
        // Quantified delivery (qty x unit price) => automatic vendor invoice.
        // Financial arithmetic lives server-side per the payroll rule above.
        let invoice = null;
        const invoiceAmount = Number((receivedQty * Number(gateEntry.price || 0)).toFixed(2));
        if (invoiceAmount > 0) {
            invoice = new Invoice({
                id: genRef('INV'),
                client: gateEntry.supplier || 'Unknown Supplier',
                amount: invoiceAmount,
                desc: `Auto vendor invoice for Gate Inward ${gateEntry.id} - ${receivedQty} x ${gateEntry.itemName || 'item'} @ ${gateEntry.price}`,
                status: 'Pending',
                source: 'gate-inward',
                sourceId: gateEntry.id,
                gatePassId: gateEntry.id
            });
            invoice.company = req.user.role === 'SUPERADMIN' ? (gateEntry.company || null) : req.user.company;
            await invoice.save({ session });
            gateEntry.invoiceId = invoice.id;
        }

        await gateEntry.save({ session });

        // ---- ACCOUNTS ALERT -----------------------------------------------
        // Same transaction as the invoice above: the bell cannot ring for an
        // invoice that does not exist yet.
        if (invoice) {
            await pushNotification({
                type: 'PAYMENT_PENDING',
                title: `Supplier payment pending - ${invoice.id}`,
                message: `Store accepted ${receivedQty} x ${gateEntry.itemName || 'material'} from ${invoice.client} (pass ${gateEntry.id}). Vendor invoice ${invoice.id} of PKR ${invoice.amount} awaits payment.`,
                right: 'accounts',
                sourceModule: 'store',
                refType: 'invoice',
                refId: invoice.id,
                raisedBy: req.user.username,
                company: invoice.company
            }, session);
        }

        return {
            pass: gateEntry.toObject(),
            item: item.toObject(),
            created,
            invoice: invoice ? invoice.toObject() : null
        };
    }, 'GATE');

    // Transaction was rejected - the response has already been sent.
    if (!committed) return;

    // Written only AFTER the commit, so the audit trail can never claim a
    // merge that was rolled back.
    await writeAudit(req, 'ACCEPT', 'gate-inward', passId, {
        itemCode: committed.item.code,
        sku: committed.item.sku,
        mergedQty: committed.item.qty,
        created: committed.created,
        autoInvoice: committed.invoice ? committed.invoice.id : null
    });

    return res.json(committed);
}));

// ===========================================================================
// EXTERNAL INWARD WORKFLOW (MATCO - Stage 2: Gate -> conditional QC -> Stock)
// ---------------------------------------------------------------------------
//   POST /               (gatekeeper)                -> Pending_QC  (Raw/Fuel)
//                                                     or Completed  (General/Consumables,
//                                                     auto-stocked, QC skipped)
//   PUT /:id/accept-sample  (Lab/QC portal)       -> Sample_Accepted_Pending_QC
//   PUT /:id/qc-clear       (Lab/QC portal)       -> Completed  (AUTO-STOCKED)
//        + QCInspection record + auto vendor invoice + quantities merged
//          straight into Inventory (no manual store receive step)
//   PUT /:id/receive       (Store, ATOMIC, legacy fallback) -> Completed
// ===========================================================================

/** The QC clearance checkpoints are owned by the Lab/QC portal (lab rights). */
const QC_SAMPLE_RULES = { remarks: { type: 'string', maxLength: 400 } };

inwardRouter.put('/:id/accept-sample', requireAnyRight('lab_requisition', 'lab_head'), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const pass = await GateEntry.findOne({ id: passId });
    if (!pass) return res.status(404).json({ message: `Gate pass "${passId}" was not found.` });
    if (pass.status !== 'Pending_QC') {
        return res.status(409).json({ message: `Pass ${passId} is "${pass.status}" - only Pending_QC deliveries can have their sample accepted.` });
    }

    pass.status = 'Sample_Accepted_Pending_QC';
    pass.sampleAcceptedBy = req.user.username;
    pass.sampleAcceptedAt = new Date();
    await pass.save();

    await writeAudit(req, 'ACCEPT_SAMPLE', 'gate-inward', passId, { by: req.user.username });
    res.json(pass);
}));

inwardRouter.put('/:id/qc-clear', requireAnyRight('lab_requisition', 'lab_head'), validate(QC_SAMPLE_RULES), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const pass = await GateEntry.findOne({ id: passId }).session(session);
        if (!pass) throw httpError(404, `Gate pass "${passId}" was not found.`);
        if (pass.status !== 'Sample_Accepted_Pending_QC') {
            throw httpError(409, `Pass ${passId} is "${pass.status}" - only Sample_Accepted_Pending_QC deliveries can be cleared by QC.`);
        }

        const receivedQty = Number(pass.qty || 0);
        if (!(receivedQty > 0)) throw httpError(400, 'This pass records no quantity, so there is nothing to clear.');

        // QCInspection record for the audit trail (full pass = all good).
        const inspection = new QCInspection({
            id: genRef('QCI'),
            gatePassId: pass.id,
            itemCode: pass.assignedCode || '',
            itemName: pass.itemName || '',
            totalReceivedQty: receivedQty,
            passedQty: receivedQty,
            rejectedQty: 0,
            status: 'Passed',
            remarks: String((req.body || {}).remarks || '').trim().slice(0, 400) || 'Sample cleared at the Lab/QC portal',
            inspectedBy: req.user.username,
            inspectedAt: new Date()
        });
        inspection.company = req.user.role === 'SUPERADMIN' ? (pass.company || null) : req.user.company;
        await inspection.save({ session });

        // Vendor invoice moves here (same rule as the legacy QC inspect flow:
        // Finance is told when QC certifies the quantity, before stock moves).
        let invoice = null;
        const invoiceAmount = Number((receivedQty * Number(pass.price || 0)).toFixed(2));
        if (invoiceAmount > 0) {
            invoice = new Invoice({
                id: genRef('INV'),
                client: pass.supplier || 'Unknown Supplier',
                amount: invoiceAmount,
                desc: `Auto vendor invoice for QC-cleared Gate Inward ${pass.id} - ${receivedQty} x ${pass.itemName || 'item'} @ ${pass.price}`,
                status: 'Pending',
                source: 'qc',
                sourceId: pass.id,
                gatePassId: pass.id
            });
            invoice.company = req.user.role === 'SUPERADMIN' ? (pass.company || null) : req.user.company;
            await invoice.save({ session });
            pass.invoiceId = invoice.id;
        }

        pass.status = 'Completed';
        pass.qcClearedBy = req.user.username;
        pass.qcClearedAt = new Date();

        // MATCO - Stage 2: QC clearance AUTO-STOCKS the delivery. No manual
        // store receive step: the cleared quantities land in Inventory inside
        // the same transaction (shared helper with POST and the legacy receive).
        const merged = await mergePassIntoInventory(pass, session, req, {
            assignedCode: pass.assignedCode
        });

        await pass.save({ session });

        // ---- TOAST TARGETS: Gatekeeper + Store Manager --------------------
        // The bell polls these feeds and pops a toast for every new alert.
        await pushNotification({
            type: 'DISPATCH_PENDING',
            title: `QC PASSED - pass ${pass.id} stocked automatically`,
            message: `Lab/QC cleared ${receivedQty} x ${pass.itemName || 'material'} from ${pass.supplier || 'the supplier'} (pass ${pass.id}). QC is passed - the quantities were AUTO-STOCKED into ${merged.item.code}.`,
            right: 'gate',
            sourceModule: 'qc',
            refType: 'gate-inward',
            refId: pass.id,
            raisedBy: req.user.username,
            company: pass.company
        }, session);
        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `QC PASSED - pass ${pass.id} auto-stocked`,
            message: `Lab/QC cleared ${receivedQty} x ${pass.itemName || 'material'} from ${pass.supplier || 'the supplier'} (pass ${pass.id}). The quantities were AUTO-STOCKED into ${merged.item.code} (${merged.item.qty} units now).`,
            right: 'inventory',
            sourceModule: 'qc',
            refType: 'gate-inward',
            refId: pass.id,
            raisedBy: req.user.username,
            company: pass.company
        }, session);

        if (invoice) {
            await pushNotification({
                type: 'PAYMENT_PENDING',
                title: `Supplier payment pending - ${invoice.id}`,
                message: `QC cleared ${receivedQty} x ${pass.itemName || 'material'} from ${invoice.client} (pass ${pass.id}). Vendor invoice ${invoice.id} of PKR ${invoice.amount} awaits payment.`,
                right: 'accounts',
                sourceModule: 'qc',
                refType: 'invoice',
                refId: invoice.id,
                raisedBy: req.user.username,
                company: invoice.company
            }, session);
        }

        return { pass: pass.toObject(), item: merged.item.toObject(), created: merged.created, inspection: inspection.toObject(), invoice: invoice ? invoice.toObject() : null };
    }, 'GATE-QC');

    if (!committed) return;

    await writeAudit(req, 'QC_CLEAR', 'gate-inward', passId, {
        inspection: committed.inspection.id,
        autoStocked: true,
        itemCode: committed.item.code,
        autoInvoice: committed.invoice ? committed.invoice.id : null
    });
    res.json(committed);
}));

inwardRouter.put('/:id/receive', requireEditRight('inventory'), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const body = req.body || {};

    // ONE atomic transaction: stock merge + status 'Completed' stand or fall
    // together - the store can never mark a delivery received whose quantities
    // never entered Inventory.
    // LEGACY FALLBACK: since the Matco flow auto-stocks on QC clearance (and
    // on gate entry for General/Consumables), this endpoint only remains for
    // the old QC_Cleared_Pending_Store passes.
    const committed = await atomicOrRespond(req, res, async (session) => {
        const pass = await GateEntry.findOne({ id: passId }).session(session);
        if (!pass) throw httpError(404, `Gate pass "${passId}" was not found.`);
        if (pass.status !== 'QC_Cleared_Pending_Store') {
            throw httpError(409, `Pass ${passId} is "${pass.status}" - only QC_Cleared_Pending_Store deliveries can be received to stock.`);
        }

        const merged = await mergePassIntoInventory(pass, session, req, {
            assignedCode: String(body.assignedCode || '').trim() || pass.assignedCode,
            targetRack: String(body.targetRack || '').trim(),
            targetCategory: String(body.targetCategory || '').trim()
        });

        pass.status = 'Completed';
        pass.acceptedBy = req.user.username;
        pass.acceptedAt = new Date();
        await pass.save({ session });

        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Pass ${pass.id} received to stock`,
            message: `Store received ${Number(pass.qty || 0)} x ${pass.itemName || 'material'} (pass ${pass.id}) into ${merged.item.code}. External inward workflow complete.`,
            right: 'gate',
            sourceModule: 'store',
            refType: 'gate-inward',
            refId: pass.id,
            raisedBy: req.user.username,
            company: pass.company
        }, session);

        return { pass: pass.toObject(), item: merged.item.toObject(), created: merged.created };
    }, 'GATE-RECEIVE');

    if (!committed) return;

    await writeAudit(req, 'RECEIVE', 'gate-inward', passId, {
        itemCode: committed.item.code,
        mergedQty: committed.item.qty,
        created: committed.created
    });
    res.json(committed);
}));

// ---------------------------------------------------------------------------
// Outward
// ---------------------------------------------------------------------------
const outwardRouter = express.Router();
outwardRouter.use(authenticate);

outwardRouter.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await GateOutward.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

outwardRouter.post('/', requireRight('gate'), validate(outwardRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, GATE_OUTWARD_FIELDS);
    payload.id = String((req.body || {}).id || genRef('GOUT'));

    if (await GateOutward.findOne({ id: payload.id })) {
        return res.status(409).json({ message: `Outward pass "${payload.id}" already exists.` });
    }

    const created = await new GateOutward(applyScope(payload, req)).save();
    await writeAudit(req, 'CREATE', 'gate-outward', created.id, { receiver: created.receiverName, qty: created.qty });
    res.status(201).json(created);
}));

/**
 * PUT /api/v1/gate-outward/:id  (ADMIN ONLY - data governance)
 *
 * Edits a HISTORICAL outward/dispatch transaction. Regular gatekeepers get
 * 403 - the operational "Received Back" action lives on PUT /:id/return.
 */
outwardRouter.put('/:id', requireSuperAdminOnly, validate(outwardRules), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const updates = pick(req.body, GATE_OUTWARD_FIELDS);
    delete updates.id;   // the printed pass number is immutable

    const updated = await GateOutward.findOneAndUpdate(
        { id: passId }, { $set: updates }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Outward pass "${passId}" was not found.` });

    await writeAudit(req, 'ADMIN_UPDATE', 'gate-outward', passId, updates);
    res.json(updated);
}));

/** PUT /:id/return - the gatekeeper's operational "Received Back" action. */
outwardRouter.put('/:id/return', requireRight('gate'), asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);
    const updates = pick(req.body, ['status', 'returnedTimestamp']);

    const updated = await GateOutward.findOneAndUpdate(
        { id: passId }, { $set: updates }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Outward pass "${passId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'gate-outward', passId, updates);
    res.json(updated);
}));

/**
 * DELETE /api/v1/gate-outward/:id  (ADMIN ONLY - data governance)
 * Removes a historical outward/dispatch transaction (no stock impact:
 * outward passes never touched Inventory).
 */
outwardRouter.delete('/:id', requireSuperAdminOnly, asyncHandler(async (req, res) => {
    const passId = decodeURIComponent(req.params.id);

    const deleted = await GateOutward.findOneAndDelete({ id: passId });
    if (!deleted) return res.status(404).json({ message: `Outward pass "${passId}" was not found.` });

    await writeAudit(req, 'ADMIN_DELETE', 'gate-outward', passId, { receiver: deleted.receiverName, qty: deleted.qty });
    res.json({ message: `Outward pass ${passId} deleted.` });
}));

module.exports = { inwardRouter, outwardRouter };