/**
 * Production & Manufacturing (Bill of Materials) routes.
 *
 * ACCESS: restricted to SUPERADMIN or staff holding the 'production' right
 * (mirrors requireRight('production') / canOpenProductionView on the client).
 *
 *   GET  /api/v1/production/boms             - list BOMs (recipes)
 *   POST /api/v1/production/boms             - create a BOM
 *   GET  /api/v1/production/orders           - list production orders
 *   POST /api/v1/production/orders           - create a production order
 *   PUT  /api/v1/production/orders/:id/complete - ATOMIC: consume raw
 *                                                  materials, produce finished
 *                                                  goods, flip status
 *
 * COMPLETE is ONE atomic transaction:
 *   1. Look up the BOM for the order.
 *   2. Compute total raw material needed per line = requiredQty * targetQty.
 *   3. Verify Store Inventory has sufficient stock for EVERY raw material
 *      (400 if any is short).
 *   4. Deduct consumed quantities from raw-material Inventory items.
 *   5. Add targetQuantity of the Finished Good to Inventory (increment
 *      existing or create new).
 *   6. Flip order status to 'Completed', stamp completionDate.
 *
 * Stock and order status stand or fall together - a production run can never
 * be half-completed.
 */
const express = require('express');
const mongoose = require('mongoose');

const BOM = require('../models/BOM');
const ProductionOrder = require('../models/ProductionOrder');
const Inventory = require('../models/Inventory');
const ProductionBatch = require('../models/ProductionBatch');
const FinishedGoodsStock = require('../models/FinishedGoodsStock');
const BoilerLog = require('../models/BoilerLog');
const WarehouseStorage = require('../models/WarehouseStorage');
const Notification = require('../models/Notification');
const { authenticate, requireRight, requireAnyRight, requireEditRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate, toNumber } = require('../middleware/validate');
const { asyncHandler, genRef, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const BUSINESS_KEY = /^[A-Za-z0-9_.-]{1,40}$/;

const bomRules = {
    finishedGoodId:   { required: true, type: 'string', maxLength: 40 },
    finishedGoodName: { required: true, type: 'string', maxLength: 120 },
    rawMaterials:     { required: true, type: 'array' }
};

const orderRules = {
    bomId:         { required: true, type: 'string', maxLength: 40 },
    targetQuantity: { required: true, type: 'number', min: 1 }
};

function sanitizeBomLine(raw, index) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw httpError(400, `Raw material line #${index + 1} must be an object { itemId, itemName, requiredQty }.`);
    }
    const itemId = typeof raw.itemId === 'string' ? raw.itemId.trim() : '';
    const itemName = typeof raw.itemName === 'string' ? raw.itemName.trim() : '';
    if (!itemId && !itemName) {
        throw httpError(400, `Raw material line #${index + 1} needs at least an item code or name.`);
    }
    const qty = toNumber(raw.requiredQty);
    if (qty === null || qty <= 0) {
        throw httpError(400, `Raw material line #${index + 1}: requiredQty must be a number > 0.`);
    }
    return { itemId: itemId.slice(0, 40), itemName: itemName.slice(0, 120), requiredQty: Math.round(qty * 100) / 100 };
}

const router = express.Router();
router.use(authenticate);
// GRANULAR RBAC: reads are open to full ('production') and view-only
// ('production_view') holders; every write below re-guards with requireEditRight.

// ---------------------------------------------------------------------------
// BILLS OF MATERIALS
// ---------------------------------------------------------------------------

router.get('/boms', requireAnyRight('production', 'production_view'), asyncHandler(async (req, res) => {
    res.json({ data: await BOM.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/boms', requireEditRight('production'), validate(bomRules), asyncHandler(async (req, res) => {
    const rawLines = req.body.rawMaterials;
    if (!Array.isArray(rawLines) || rawLines.length === 0) {
        return res.status(400).json({ message: 'A BOM needs at least one raw material line.' });
    }
    let lines;
    try {
        lines = rawLines.map(sanitizeBomLine);
    } catch (error) {
        return res.status(error.status || 400).json({ message: error.message });
    }

    const created = await new BOM({
        id: genRef('BOM'),
        finishedGoodId: req.body.finishedGoodId,
        finishedGoodName: req.body.finishedGoodName,
        rawMaterials: lines
    }).save();
    created.company = req.user.role === 'SUPERADMIN' ? null : req.user.company;
    await created.save();

    await writeAudit(req, 'CREATE', 'production-bom', created._id, {
        bom: created.id,
        finishedGood: created.finishedGoodName,
        lines: created.rawMaterials.length
    });

    res.status(201).json(created);
}));

// ---------------------------------------------------------------------------
// PRODUCTION ORDERS
// ---------------------------------------------------------------------------

router.get('/orders', requireAnyRight('production', 'production_view'), asyncHandler(async (req, res) => {
    res.json({ data: await ProductionOrder.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/orders', requireEditRight('production'), validate(orderRules), asyncHandler(async (req, res) => {
    const bomId = String(req.body.bomId).trim();
    const targetQty = Number(req.body.targetQuantity);

    const bom = await BOM.findOne({ id: bomId, ...scopeFilter(req) }).lean();
    if (!bom) {
        return res.status(404).json({ message: `BOM "${bomId}" was not found.` });
    }

    const created = await new ProductionOrder({
        id: genRef('PROD'),
        bomId,
        bomFinishedGoodName: bom.finishedGoodName,
        targetQuantity: targetQty,
        status: 'Pending',
        startDate: new Date(),
        createdBy: req.user.username
    }).save();
    created.company = req.user.role === 'SUPERADMIN' ? null : req.user.company;
    await created.save();

    await writeAudit(req, 'CREATE', 'production-order', created._id, {
        order: created.id,
        bom: created.bomId,
        finishedGood: created.bomFinishedGoodName,
        targetQuantity: created.targetQuantity
    });

    res.status(201).json(created);
}));

/**
 * PUT /:id/complete   (production right)
 *
 * ATOMIC production completion:
 *   1. Look up the BOM for the order.
 *   2. Compute total raw material needed = requiredQty * targetQty per line.
 *   3. Verify Store Inventory has sufficient stock for every raw material
 *      (400 if any is short).
 *   4. Deduct consumed quantities from raw-material Inventory items.
 *   5. Add targetQuantity of the Finished Good to Inventory (increment
 *      existing item or create new).
 *   6. Flip order status to 'Completed', stamp completionDate.
 *
 * Everything stands or falls inside one MongoDB transaction.
 */
router.put('/orders/:id/complete', requireEditRight('production'), asyncHandler(async (req, res) => {
    const orderId = decodeURIComponent(req.params.id).trim();
    const filter = isValidObjectId(orderId) ? { _id: orderId } : (BUSINESS_KEY.test(orderId) ? { id: orderId } : null);
    if (!filter) {
        return res.status(400).json({ message: 'Malformed production order id.' });
    }

    const committed = await atomicOrRespond(req, res, async (session) => {
        const order = await ProductionOrder.findOne(filter).session(session);
        if (!order) throw httpError(404, `Production order "${orderId}" was not found.`);
        if (order.status !== 'Pending') {
            throw httpError(409,
                `"${order.id}" is currently "${order.status}" - only a Pending order can be completed.`);
        }

        // ---- 1. Look up the BOM for this order ----
        const bom = await BOM.findOne({ id: order.bomId, ...scopeFilter(req) }).session(session);
        if (!bom) {
            throw httpError(404, `BOM "${order.bomId}" referenced by order "${order.id}" was not found.`);
        }
        if (!bom.rawMaterials || bom.rawMaterials.length === 0) {
            throw httpError(400, `BOM "${bom.id}" has no raw materials defined - cannot complete production.`);
        }

        // ---- 2. Stock check: every raw material needs sufficient qty ----
        const deductions = [];   // { inventoryItem, qty }
        for (const line of bom.rawMaterials) {
            const needed = Math.round((line.requiredQty || 0) * order.targetQuantity * 100) / 100;
            if (!(needed > 0)) continue;

            const stockItem = await Inventory.findOne({
                code: line.itemId,
                ...scopeFilter(req)
            }).session(session);
            if (!stockItem) {
                throw httpError(400,
                    `Raw material "${line.itemId}" (${line.itemName}) is not stocked in the Main Store - cannot complete production.`);
            }
            if (Number(stockItem.qty || 0) < needed) {
                throw httpError(400,
                    `Insufficient stock for "${line.itemId}" (${line.itemName}): ${stockItem.qty} available, ${needed} required for ${order.targetQuantity} unit(s).`);
            }
            deductions.push({ stockItem, qty: needed });
        }

        // ---- 3. Deduct consumed raw materials from Inventory ----
        for (const { stockItem, qty } of deductions) {
            stockItem.qty = Number(stockItem.qty || 0) - qty;
            await stockItem.save({ session });
        }

        // ---- 4. Add finished good to Inventory ----
        let finishedItem = await Inventory.findOne({
            code: bom.finishedGoodId,
            ...scopeFilter(req)
        }).session(session);
        if (finishedItem) {
            finishedItem.qty = Number(finishedItem.qty || 0) + order.targetQuantity;
            await finishedItem.save({ session });
        } else {
            finishedItem = new Inventory({
                code: bom.finishedGoodId,
                sku: bom.finishedGoodName,
                category: 'Finished Goods',
                rack: 'Rack A-1',
                qty: order.targetQuantity,
                minQty: 10,
                price: 0
            });
            finishedItem.company = order.company;
            await finishedItem.save({ session });
        }

        // ---- 5. Flip order status to Completed ----
        order.status = 'Completed';
        order.completionDate = new Date();
        await order.save({ session });

        return {
            order: order.toObject(),
            bom: bom.toObject(),
            finishedItem: finishedItem.toObject(),
            deductions: deductions.map(d => ({ itemId: d.stockItem.code, itemName: d.stockItem.sku, qty: d.qty }))
        };
    }, 'PRODUCTION');

    if (!committed) return;

    await writeAudit(req, 'COMPLETE', 'production-order', committed.order._id, {
        order: committed.order.id,
        bom: committed.order.bomId,
        finishedGood: committed.order.bomFinishedGoodName,
        targetQuantity: committed.order.targetQuantity,
        deductions: committed.deductions
    });

    res.json(committed);
}));

// ===========================================================================
// PRODUCTION, STARCH PROCESSING & BOILER OPERATIONS (Starch Division)
// ===========================================================================

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

function hasAnyEditRight(user, keys) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return keys.some((k) => rights.includes(k));
}

function requireAnyEditRight(...keys) {
    return (req, res, next) => {
        if (hasAnyEditRight(req.user, keys)) return next();
        return res.status(403).json({ message: `Forbidden: one of [${keys.join(', ')}] rights is required.` });
    };
}

function requireAnyRightProd(...keys) {
    return (req, res, next) => {
        if (req.user && req.user.role === 'SUPERADMIN') return next();
        const rights = Array.isArray(req.user && req.user.rights) ? req.user.rights : [];
        if (keys.some((k) => rights.includes(k))) return next();
        return res.status(403).json({ message: `Forbidden: one of [${keys.join(', ')}] rights is required.` });
    };
}

async function findStorageUnit(idOrLoc, session = null) {
    if (mongoose.isValidObjectId(idOrLoc)) {
        const byId = await WarehouseStorage.findById(idOrLoc).session(session);
        if (byId) return byId;
    }
    return WarehouseStorage.findOne({ location: String(idOrLoc || '').trim() }).session(session);
}

const BATCH_CREATE_RIGHTS = ['production', 'batch_create', 'silo_consume', 'production_head', 'batch_approve'];
const QC_RIGHTS = ['qc', 'lab_head', 'lab_requisition', 'production', 'production_head', 'batch_approve'];
const APPROVE_RIGHTS = ['production', 'production_head', 'batch_approve'];
const BOILER_RIGHTS = ['production', 'boiler_log'];

// ---------------------------------------------------------------------------
// BATCHES
// ---------------------------------------------------------------------------

router.get('/batches', requireAnyRightProd('production', 'production_view', 'qc', 'lab_head', 'lab_requisition', 'inventory', 'inventory_view', 'warehouse'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    if (req.query.qcStatus) q.qcStatus = String(req.query.qcStatus);
    if (req.query.date) q.date = String(req.query.date);
    const data = await ProductionBatch.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// alias
router.get('/production-batches', requireAnyRightProd('production', 'production_view', 'qc', 'lab_head', 'lab_requisition', 'inventory', 'inventory_view', 'warehouse'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    if (req.query.qcStatus) q.qcStatus = String(req.query.qcStatus);
    if (req.query.date) q.date = String(req.query.date);
    const data = await ProductionBatch.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.get('/batches/:id', requireAnyRightProd('production', 'production_view', 'qc', 'lab_head', 'lab_requisition', 'inventory', 'inventory_view', 'warehouse'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const doc = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) }).lean();
    if (!doc) return res.status(404).json({ message: 'Batch not found.' });
    res.json(doc);
}));

router.post('/batches', requireAnyEditRight(...BATCH_CREATE_RIGHTS), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const shift = String(body.shift || '').trim();
    if (!['Shift A: Morning', 'Shift B: Evening', 'Shift C: Night'].includes(shift)) {
        return res.status(400).json({ message: 'Invalid shift.' });
    }
    const sourceSiloId = String(body.sourceSiloId || body.sourceSilo || '').trim();
    if (!sourceSiloId) return res.status(400).json({ message: 'sourceSiloId is required.' });
    const cornConsumedTons = Number(body.cornConsumedTons);
    if (!Number.isFinite(cornConsumedTons) || cornConsumedTons <= 0) {
        return res.status(400).json({ message: 'cornConsumedTons must be a positive number.' });
    }

    const outputs = {
        nativeStarchBags50kg: Number(body.outputs && body.outputs.nativeStarchBags50kg) || Number(body.nativeStarchBags50kg) || 0,
        liquidGlucoseDrums: Number(body.outputs && body.outputs.liquidGlucoseDrums) || Number(body.liquidGlucoseDrums) || 0,
        dextroseBags50kg: Number(body.outputs && body.outputs.dextroseBags50kg) || Number(body.dextroseBags50kg) || 0,
        cornGlutenBags50kg: Number(body.outputs && body.outputs.cornGlutenBags50kg) || Number(body.cornGlutenBags50kg) || 0
    };

    const committed = await atomicOrRespond(req, res, async (session) => {
        const silo = await findStorageUnit(sourceSiloId, session);
        if (!silo) throw httpError(404, `Silo/Stack "${sourceSiloId}" not found.`);
        const availableTons = (Number(silo.currentStockKg) || 0) / 1000;
        if (availableTons < cornConsumedTons) {
            throw httpError(409, `Insufficient silo stock: ${availableTons} Tons available, ${cornConsumedTons} Tons required.`);
        }
        silo.currentStockKg = (Number(silo.currentStockKg) || 0) - cornConsumedTons * 1000;
        await silo.save({ session });

        const batch = new ProductionBatch(applyScope({
            date: body.date ? String(body.date).trim() : pktToday(),
            shift,
            sourceSiloId,
            cornConsumedTons,
            outputs,
            processLossTons: body.processLossTons != null ? Number(body.processLossTons) : undefined,
            qcStatus: 'Pending_Lab_QC',
            status: body.status && ['In_Progress', 'Submitted_For_Approval'].includes(body.status) ? body.status : 'In_Progress',
            createdBy: req.user.username
        }, req));
        await batch.save({ session });

        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Production batch ${batch.batchNumber} logged`,
            message: `${req.user.username} logged batch ${batch.batchNumber}: consumed ${cornConsumedTons} Tons corn from ${silo.location}.`,
            right: 'production',
            sourceModule: 'production',
            refType: 'production-batch',
            refId: batch.batchNumber,
            raisedBy: req.user.username,
            company: batch.company
        }, session);

        return { batch: batch.toObject(), silo: silo.toObject() };
    }, 'PRODUCTION-BATCH');

    if (!committed) return;

    await writeAudit(req, 'CREATE', 'production-batch', committed.batch._id, {
        batch: committed.batch.batchNumber,
        cornConsumedTons,
        sourceSiloId
    });

    res.status(201).json(committed);
}));

router.put('/batches/:id/submit', requireAnyEditRight(...BATCH_CREATE_RIGHTS), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    if (batch.status === 'Approved_Stocked') return res.status(409).json({ message: 'Batch already approved/stocked.' });
    batch.status = 'Submitted_For_Approval';
    if (req.body && req.body.yieldPercentage != null) batch.yieldPercentage = Number(req.body.yieldPercentage);
    if (req.body && req.body.processLossTons != null) batch.processLossTons = Number(req.body.processLossTons);
    if (req.body && req.body.outputs) batch.outputs = req.body.outputs;
    await batch.save();
    res.json(batch.toObject());
}));

router.put('/batches/:id/qc', requireAnyEditRight(...QC_RIGHTS), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    const qcStatus = String(req.body && req.body.qcStatus ? req.body.qcStatus : '').trim();
    if (!['QC_Passed', 'QC_Hold'].includes(qcStatus)) {
        // allow 'Pass'/'Hold' shorthand
        const s = qcStatus.toLowerCase();
        if (s === 'pass' || s === 'passed') req.body.qcStatus = 'QC_Passed';
        else if (s === 'hold') req.body.qcStatus = 'QC_Hold';
    }
    const finalStatus = ['QC_Passed', 'QC_Hold'].includes(req.body.qcStatus) ? req.body.qcStatus : qcStatus;
    if (!['QC_Passed', 'QC_Hold'].includes(finalStatus)) {
        return res.status(400).json({ message: 'qcStatus must be QC_Passed or QC_Hold.' });
    }
    batch.qcStatus = finalStatus;
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();

    await pushNotification({
        type: finalStatus === 'QC_Passed' ? 'QC_PASSED' : 'QC_HOLD',
        title: `Finished goods QC ${finalStatus === 'QC_Passed' ? 'passed' : 'hold'} - ${batch.batchNumber}`,
        message: `${req.user.username} marked batch ${batch.batchNumber} as ${finalStatus}.${batch.qcRemarks ? ' Remarks: ' + batch.qcRemarks : ''}`,
        right: 'production',
        sourceModule: 'lab',
        refType: 'production-batch',
        refId: batch.batchNumber,
        raisedBy: req.user.username,
        company: batch.company
    });

    res.json(batch.toObject());
}));

// Lab alias endpoints
router.put('/batches/:id/qc-pass', requireAnyEditRight(...QC_RIGHTS), asyncHandler(async (req, res) => {
    req.body = Object.assign({}, req.body, { qcStatus: 'QC_Passed' });
    // delegate by re-running handler inline is not possible; perform minimal
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    batch.qcStatus = 'QC_Passed';
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();
    res.json(batch.toObject());
}));

router.put('/batches/:id/qc-hold', requireAnyEditRight(...QC_RIGHTS), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    batch.qcStatus = 'QC_Hold';
    batch.qcRemarks = String((req.body && req.body.qcRemarks) || '').trim();
    batch.qcVerifiedBy = req.user.username;
    batch.qcVerifiedAt = new Date();
    await batch.save();
    res.json(batch.toObject());
}));

router.put('/batches/:id/approve', requireAnyEditRight(...APPROVE_RIGHTS), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };

    const committed = await atomicOrRespond(req, res, async (session) => {
        const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) }).session(session);
        if (!batch) throw httpError(404, 'Batch not found.');
        if (batch.qcStatus !== 'QC_Passed') {
            throw httpError(409, 'Batch must pass Lab QC before stocking.');
        }
        if (batch.status === 'Approved_Stocked') {
            throw httpError(409, 'Batch already approved/stocked.');
        }
        batch.status = 'Approved_Stocked';
        batch.approvedBy = req.user.username;
        batch.approvedAt = new Date();
        await batch.save({ session });

        // increment finished goods stock
        const increments = [
            { code: 'FG-STARCH-50', qty: Number(batch.outputs.nativeStarchBags50kg) || 0 },
            { code: 'FG-GLUCOSE-300', qty: Number(batch.outputs.liquidGlucoseDrums) || 0 },
            { code: 'FG-DEXTROSE-50', qty: Number(batch.outputs.dextroseBags50kg) || 0 },
            { code: 'FG-GLUTEN-50', qty: Number(batch.outputs.cornGlutenBags50kg) || 0 }
        ];
        for (const inc of increments) {
            if (inc.qty <= 0) continue;
            // eslint-disable-next-line no-await-in-loop
            let stock = await FinishedGoodsStock.findOne({ productCode: inc.code }).session(session);
            if (!stock) {
                stock = new FinishedGoodsStock({ productCode: inc.code, productName: inc.code, unit: 'Units', availableQty: 0, reservedQty: 0 });
            }
            stock.availableQty = (Number(stock.availableQty) || 0) + inc.qty;
            stock.lastUpdated = new Date();
            await stock.save({ session });
        }

        return { batch: batch.toObject() };
    }, 'PRODUCTION-APPROVE');

    if (!committed) return;

    await writeAudit(req, 'APPROVE', 'production-batch', committed.batch._id, {
        batch: committed.batch.batchNumber,
        approvedBy: req.user.username
    });

    res.json(Object.assign({}, committed, { status: committed.batch.status, qcStatus: committed.batch.qcStatus }));
}));

// alias approve-stock
router.put('/batches/:id/approve-stock', requireAnyEditRight(...APPROVE_RIGHTS), asyncHandler(async (req, res) => {
    // redirect by calling same logic via internal? We'll just set status and handle
    const id = decodeURIComponent(req.params.id).trim();
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { batchNumber: id };
    const batch = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) });
    if (!batch) return res.status(404).json({ message: 'Batch not found.' });
    if (batch.qcStatus !== 'QC_Passed') return res.status(409).json({ message: 'Batch must pass Lab QC before stocking.' });
    if (batch.status === 'Approved_Stocked') return res.status(409).json({ message: 'Batch already approved/stocked.' });
    // delegate to approve handler by simulating request param? Instead perform inline stocking
    const committed = await atomicOrRespond(req, res, async (session) => {
        const b = await ProductionBatch.findOne({ ...filter, ...scopeFilter(req) }).session(session);
        b.status = 'Approved_Stocked';
        b.approvedBy = req.user.username;
        b.approvedAt = new Date();
        await b.save({ session });
        const increments = [
            { code: 'FG-STARCH-50', qty: Number(b.outputs.nativeStarchBags50kg) || 0 },
            { code: 'FG-GLUCOSE-300', qty: Number(b.outputs.liquidGlucoseDrums) || 0 },
            { code: 'FG-DEXTROSE-50', qty: Number(b.outputs.dextroseBags50kg) || 0 },
            { code: 'FG-GLUTEN-50', qty: Number(b.outputs.cornGlutenBags50kg) || 0 }
        ];
        for (const inc of increments) {
            if (inc.qty <= 0) continue;
            let stock = await FinishedGoodsStock.findOne({ productCode: inc.code }).session(session);
            if (!stock) stock = new FinishedGoodsStock({ productCode: inc.code, productName: inc.code, unit: 'Units', availableQty: 0, reservedQty: 0 });
            stock.availableQty = (Number(stock.availableQty) || 0) + inc.qty;
            stock.lastUpdated = new Date();
            await stock.save({ session });
        }
        return { batch: b.toObject() };
    }, 'PRODUCTION-APPROVE-STOCK');
    if (!committed) return;
    res.json(Object.assign({}, committed, { status: committed.batch.status, qcStatus: committed.batch.qcStatus }));
}));

// ---------------------------------------------------------------------------
// FINISHED GOODS STOCK
// ---------------------------------------------------------------------------

router.get('/finished-goods', requireAnyRightProd('production', 'production_view', 'inventory', 'inventory_view', 'warehouse', 'sales', 'sales_view'), asyncHandler(async (req, res) => {
    const data = await FinishedGoodsStock.find({}).sort({ productCode: 1 }).lean();
    res.json({ data });
}));

router.get('/finished-goods-stock', requireAnyRightProd('production', 'production_view', 'inventory', 'inventory_view', 'warehouse', 'sales', 'sales_view'), asyncHandler(async (req, res) => {
    const data = await FinishedGoodsStock.find({}).sort({ productCode: 1 }).lean();
    res.json({ data });
}));

// ---------------------------------------------------------------------------
// BOILER LOGS
// ---------------------------------------------------------------------------

router.get('/boiler-logs', requireAnyRightProd('production', 'production_view', 'boiler_log'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.date) q.date = String(req.query.date);
    if (req.query.shift) q.shift = String(req.query.shift);
    const data = await BoilerLog.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.get('/boiler', requireAnyRightProd('production', 'production_view', 'boiler_log'), asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.date) q.date = String(req.query.date);
    if (req.query.shift) q.shift = String(req.query.shift);
    const data = await BoilerLog.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/boiler-logs', requireAnyEditRight(...BOILER_RIGHTS), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const shift = String(body.shift || '').trim();
    if (!['Shift A: Morning', 'Shift B: Evening', 'Shift C: Night'].includes(shift)) {
        return res.status(400).json({ message: 'Invalid shift.' });
    }
    const fuelType = String(body.fuelType || '').trim();
    if (!['Patay / Husk (Boiler Fuel)', 'Corn Shells (Boiler Fuel)'].includes(fuelType)) {
        return res.status(400).json({ message: 'Invalid fuelType.' });
    }
    const fuelConsumedTons = Number(body.fuelConsumedTons);
    if (!Number.isFinite(fuelConsumedTons) || fuelConsumedTons <= 0) {
        return res.status(400).json({ message: 'fuelConsumedTons must be a positive number.' });
    }

    const committed = await atomicOrRespond(req, res, async (session) => {
        // find fuel stock item
        let item = null;
        if (fuelType.startsWith('Patay')) {
            item = await Inventory.findOne({ $or: [
                { code: 'BF-PATAY-HUSK' },
                { sku: fuelType },
                { sku: /patay/i },
                { code: /PATAY/i },
                { category: /Boiler Fuel/i }
            ] }).session(session);
        } else {
            item = await Inventory.findOne({ $or: [
                { code: 'BF-CORN-SHELLS' },
                { sku: fuelType },
                { sku: /corn shells/i },
                { code: /CORN-SHELLS/i },
                { code: /CORN_SHELLS/i },
                { category: /Boiler Fuel/i }
            ] }).session(session);
        }

        if (item) {
            if (Number(item.qty) < fuelConsumedTons) {
                throw httpError(409, `Insufficient boiler fuel stock: ${item.qty} Tons available, ${fuelConsumedTons} Tons required.`);
            }
            item.qty = Number(item.qty) - fuelConsumedTons;
            await item.save({ session });
            if (Number(item.qty) < 20) {
                await pushNotification({
                    type: 'LOW_FUEL',
                    title: `Low boiler fuel alert - ${fuelType}`,
                    message: `Boiler fuel stock for ${fuelType} dropped to ${item.qty} Tons (below 20 Tons). Reorder required. Logged by ${req.user.username}.`,
                    right: 'procurement',
                    dept: 'procurement',
                    sourceModule: 'production',
                    refType: 'boiler-log',
                    refId: item.code,
                    raisedBy: req.user.username,
                    company: req.user.role === 'SUPERADMIN' ? null : req.user.company
                }, session);
            }
        }

        const log = new BoilerLog(applyScope({
            date: body.date ? String(body.date).trim() : pktToday(),
            shift,
            fuelType,
            fuelConsumedTons,
            steamGeneratedTons: Number(body.steamGeneratedTons) || 0,
            avgBoilerPressureBar: Number(body.avgBoilerPressureBar) || 0,
            runningHours: Number(body.runningHours) || 0,
            loggedBy: req.user.username
        }, req));
        await log.save({ session });

        return { log: log.toObject(), fuelItem: item ? item.toObject() : null };
    }, 'BOILER-LOG');

    if (!committed) return;

    await writeAudit(req, 'CREATE', 'boiler-log', committed.log._id, {
        logId: committed.log.logId,
        fuelType,
        fuelConsumedTons
    });

    res.status(201).json(committed);
}));

router.post('/boiler', requireAnyEditRight(...BOILER_RIGHTS), asyncHandler(async (req, res) => {
    // alias: reuse by redirecting body to boiler-logs handler not possible; instruct
    res.status(404).json({ message: 'Use POST /api/v1/production/boiler-logs' });
}));

// ---------------------------------------------------------------------------
// KPI / ANALYTICS (simple)
// ---------------------------------------------------------------------------

router.get('/production-summary', requireAnyRightProd('production', 'production_view'), asyncHandler(async (req, res) => {
    const today = pktToday();
    const batchesToday = await ProductionBatch.find({ date: today, ...scopeFilter(req) }).lean();
    const cornCrushed = batchesToday.reduce((s, b) => s + (Number(b.cornConsumedTons) || 0), 0);
    const yields = batchesToday.filter(b => b.yieldPercentage).map(b => Number(b.yieldPercentage));
    const avgYield = yields.length ? yields.reduce((a, b) => a + b, 0) / yields.length : 0;
    const boilerToday = await BoilerLog.find({ date: today, ...scopeFilter(req) }).lean();
    const fuelConsumed = boilerToday.reduce((s, b) => s + (Number(b.fuelConsumedTons) || 0), 0);
    const fg = await FinishedGoodsStock.find({}).lean();
    const readyFG = fg.reduce((s, f) => s + (Number(f.availableQty) || 0), 0);
    res.json({
        totalCornCrushedToday: cornCrushed,
        averageStarchYieldPercent: Math.round(avgYield * 100) / 100,
        boilerFuelConsumedToday: fuelConsumed,
        readyFinishedGoods: readyFG
    });
}));

module.exports = router;
