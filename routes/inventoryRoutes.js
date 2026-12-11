/**
 * Stock / inventory.
 *   GET    /api/v1/inventory        - any authenticated user (tenant scoped);
 *                                      view-only ("<module>_view") holders read it here
 *   POST   /api/v1/inventory        - EDIT 'inventory' right (view-only gets 403)
 *   PUT    /api/v1/inventory/:code  - EDIT 'inventory' right
 *   DELETE /api/v1/inventory/:code  - EDIT 'inventory' right
 *
 * Items are addressed by `code`, which is what app.js getRecordKey() uses.
 */
const express = require('express');

const Inventory = require('../models/Inventory');
const PurchaseDemand = require('../models/PurchaseDemand');
const { authenticate, requireEditRight, requireStoreAccess } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, genRef } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);
// STORE ISOLATION: users with no store-relevant right (e.g. 'corn_sample'
// only) are denied every inventory read AND write with 403.
router.use(requireStoreAccess);

// The only fields a client may ever write.
const INVENTORY_FIELDS = ['code', 'sku', 'category', 'rack', 'qty', 'minQty', 'price'];

const CODE_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Rules for creating an item. `code` is required only on insert. */
const inventoryRules = {
    code: { type: 'string', minLength: 1, maxLength: 50, pattern: CODE_PATTERN },
    sku: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    category: { required: true, type: 'string', minLength: 1, maxLength: 80 },
    rack: { type: 'string', maxLength: 40, default: 'Rack A-1' },
    qty: { type: 'number', min: 0, max: 1e9, default: 0 },
    minQty: { type: 'number', min: 0, max: 1e9, default: 5 },
    price: { type: 'number', min: 0, max: 1e12, default: 0 }
};

const inventoryCreateRules = Object.assign({}, inventoryRules, { code: Object.assign({}, inventoryRules.code, { required: true }) });

/** Rules for a Store -> Procurement purchase demand. */
const demandRules = {
    items: { required: true, type: 'array' },
    notes: { type: 'string', maxLength: 400, default: '' }
};

router.get('/', asyncHandler(async (req, res) => {
    const query = Object.assign({}, scopeFilter(req));
    if (req.query.q) query.$text = { $search: String(req.query.q) };

    res.json({ data: await Inventory.find(query).sort({ code: 1 }).lean() });
}));

router.post('/', requireEditRight('inventory'), validate(inventoryCreateRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, INVENTORY_FIELDS);

    if (await Inventory.findOne({ code: payload.code })) {
        return res.status(409).json({ message: `Item code "${payload.code}" already exists.` });
    }

    const created = await new Inventory(applyScope(payload, req)).save();
    await writeAudit(req, 'CREATE', 'inventory', created.code, pick(created.toObject(), INVENTORY_FIELDS));
    res.status(201).json(created);
}));

router.put('/:code', requireEditRight('inventory'), validate(inventoryRules), asyncHandler(async (req, res) => {
    const code = decodeURIComponent(req.params.code);
    const updates = pick(req.body, INVENTORY_FIELDS);

    // `code` is the address of the record; renaming it would orphan the URL.
    delete updates.code;

    // Only a SUPERADMIN may re-assign an item to a different company.
    if (req.user.role === 'SUPERADMIN' && req.body.company !== undefined) {
        updates.company = req.body.company;
    }

    const updated = await Inventory.findOneAndUpdate(
        { code }, { $set: updates }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Item "${code}" was not found.` });

    await writeAudit(req, 'UPDATE', 'inventory', code, updates);
    res.json(updated);
}));

router.delete('/:code', requireEditRight('inventory'), asyncHandler(async (req, res) => {
    const code = decodeURIComponent(req.params.code);

    const deleted = await Inventory.findOneAndDelete({ code });
    if (!deleted) return res.status(404).json({ message: `Item "${code}" was not found.` });

    await writeAudit(req, 'DELETE', 'inventory', code, { sku: deleted.sku, qty: deleted.qty });
    res.json({ deleted: true, id: code });
}));

// ---------------------------------------------------------------------------
// STORE -> PROCUREMENT PURCHASE DEMAND BRIDGE
// ---------------------------------------------------------------------------

/** The Store Manager's own purchase demands (out-of-stock items to buy). */
router.get('/demands', asyncHandler(async (req, res) => {
    const query = Object.assign({ department: 'store' }, scopeFilter(req));
    if (req.query.status) query.status = String(req.query.status);
    res.json({ data: await PurchaseDemand.find(query).sort({ createdAt: -1 }).lean() });
}));

/**
 * POST /demands - Store Manager (ali, 'inventory' EDIT right) raises a purchase
 * demand for items that are NOT in stock. The Store Manager is the department
 * authority, so the demand is created already 'Approved_By_Head' and appears
 * immediately in Procurement's Purchase Demands & 3-Vendor CS queue, ringing
 * the Senior Procurement Officer (adeel) and the Head (tariq.mahmood).
 */
router.post('/demands', requireEditRight('inventory'), validate(demandRules), asyncHandler(async (req, res) => {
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
        department: 'store',
        items,
        status: 'Approved_By_Head',
        approvedBy: req.user.sub,
        approvedByName: req.user.username,
        approvedAt: new Date(),
        notes: String(req.body.notes || '').trim()
    }, req)).save();

    const alert = {
        type: 'MATERIAL_REQUEST',
        title: `New Store purchase demand ${created.id}`,
        message: `${req.user.username} (Store Manager) raised demand ${created.id} for ${items.map((i) => `${i.qty} x ${i.name}`).join(', ')}. It is now in the Purchase Demands & 3-Vendor CS queue.`,
        sourceModule: 'store',
        refType: 'purchase-demand',
        refId: created.id,
        raisedBy: req.user.username,
        company: created.company
    };
    for (const right of ['procurement_head', 'po_create']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({ ...alert, right });
    }

    await writeAudit(req, 'CREATE', 'purchase-demand', created.id, { department: 'store', items: items.length });
    res.status(201).json(created);
}));

module.exports = router;