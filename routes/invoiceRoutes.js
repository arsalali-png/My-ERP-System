/**
 * Accounts / finance invoices.
 *   GET  /api/v1/finance/invoices  - requires the 'accounts' right
 *   POST /api/v1/finance/invoices  - requires the 'accounts' right
 *   PUT  /api/v1/finance/invoices/:id
 *
 * Also mounted at /api/v1/invoices - the path app.js uses in API_ENDPOINTS.
 *
 * Financial figures are read-restricted (not merely write-restricted): a
 * SUPERADMIN or an 'accounts' holder can see company money, nobody else can.
 */
const express = require('express');

const Invoice = require('../models/Invoice');
const { authenticate, requireRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, genRef } = require('../utils/helpers');

const INVOICE_FIELDS = ['client', 'amount', 'desc', 'status'];

/** Field rules for an invoice. `amount` arrives as text from the legacy form and is coerced. */
const invoiceRules = {
    id: { type: 'string', maxLength: 40 },
    client: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    amount: { required: true, type: 'number', min: 0, max: 1e12 },
    desc: { type: 'string', maxLength: 240 },
    status: { type: 'string', enum: ['Pending', 'Paid', 'Overdue', 'Cancelled'], default: 'Pending' }
};

const router = express.Router();
router.use(authenticate, requireRight('accounts'));

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await Invoice.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/', validate(invoiceRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, INVOICE_FIELDS);
    payload.id = String((req.body || {}).id || genRef('INV'));

    if (await Invoice.findOne({ id: payload.id })) {
        return res.status(409).json({ message: `Invoice "${payload.id}" already exists.` });
    }

    const created = await new Invoice(applyScope(payload, req)).save();
    await writeAudit(req, 'CREATE', 'invoice', created.id, { client: created.client, amount: created.amount });
    res.status(201).json(created);
}));

router.put('/:id', validate(invoiceRules), asyncHandler(async (req, res) => {
    const invoiceId = decodeURIComponent(req.params.id);
    const updates = pick(req.body, INVOICE_FIELDS);
    delete updates.id;

    const updated = await Invoice.findOneAndUpdate(
        { id: invoiceId }, { $set: updates }, { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Invoice "${invoiceId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'invoice', invoiceId, updates);
    res.json(updated);
}));

module.exports = router;