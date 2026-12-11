/**
 * CRM leads.
 *   GET  /api/v1/crm/leads              - any authenticated user
 *   POST /api/v1/crm/leads              - requires the 'crm' right
 *   PUT  /api/v1/crm/leads/:id          - requires the 'crm' right
 *   PUT  /api/v1/crm/leads/:id/close-won - CRM -> Finance + Gate integration:
 *     ONE atomic transaction creates the sales invoice, the outward delivery
 *     gate pass, the Finance/Gate notifications and the lead's own references.
 *
 * Leads are not treated as sensitive data, so reads are open to any signed-in
 * user while writes require the matching right.
 */
const express = require('express');

const CrmLead = require('../models/CrmLead');
const Invoice = require('../models/Invoice');
const GateOutward = require('../models/GateOutward');
const { authenticate, requireRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { pick, asyncHandler, genRef, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const LEAD_FIELDS = ['name', 'email', 'stage', 'value'];

/** Field rules for a CRM lead. */
const leadRules = {
    name: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    email: { type: 'string', maxLength: 160, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ },
    stage: { type: 'string', maxLength: 40, default: 'New' },
    value: { type: 'number', min: 0, max: 1e12, default: 0 }
};

const router = express.Router();
router.use(authenticate);

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await CrmLead.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/', requireRight('crm'), validate(leadRules), asyncHandler(async (req, res) => {
    const payload = pick(req.body, LEAD_FIELDS);

    const created = await new CrmLead(applyScope(payload, req)).save();
    await writeAudit(req, 'CREATE', 'crm-lead', created._id, { name: created.name, stage: created.stage });
    res.status(201).json(created);
}));

router.put('/:id', requireRight('crm'), validate(leadRules), asyncHandler(async (req, res) => {
    const leadId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(leadId)) {
        return res.status(400).json({ message: 'Malformed lead id.' });
    }

    const updates = pick(req.body, LEAD_FIELDS);

    const updated = await CrmLead.findOneAndUpdate(
        { _id: leadId },
        { $set: updates },
        { returnDocument: 'after', runValidators: true }
    );
    if (!updated) return res.status(404).json({ message: `Lead "${leadId}" was not found.` });

    await writeAudit(req, 'UPDATE', 'crm-lead', leadId, updates);
    res.json(updated);
}));

/**
 * PUT /api/v1/crm/leads/:id/close-won      (CRM right)
 *
 * "CLOSED WON" deals now flow automatically into connected departments - all
 * inside ONE atomic transaction so CRM, Finance and Gate can never disagree:
 *
 *   1. sales Invoice booked into Finance   (source: 'crm-deal', Pending)
 *   2. outward gate pass raised for Gate dept (status 'Pending Gate Dispatch')
 *   3. lead updated with invoiceId / gatePassId / closedBy / closedAt
 *   4. notification to accounts   -> "sales invoice awaiting collection"
 *   5. notification to gate dept  -> "delivery pass awaiting dispatch"
 *
 * Rejected as 409 if the deal was already closed (no double invoicing).
 */
router.put('/:id/close-won', requireRight('crm'), asyncHandler(async (req, res) => {
    const leadId = decodeURIComponent(req.params.id);
    if (!isValidObjectId(leadId)) {
        return res.status(400).json({ message: 'Malformed lead id.' });
    }

    const committed = await atomicOrRespond(req, res, async (session) => {
        const lead = await CrmLead.findOne({ _id: leadId }).session(session);
        if (!lead) throw httpError(404, `Lead "${leadId}" was not found.`);

        if (lead.stage === 'Closed Won') {
            throw httpError(409, `"${lead.name}" is already Closed Won - its invoice ${lead.invoiceId || ''} already exists.`);
        }

        // 1. Sales invoice -> Finance
        const invoice = new Invoice({
            id: genRef('INV'),
            client: lead.name,
            amount: Number(lead.value || 0),
            desc: `Sales invoice for closed-won deal "${lead.name}" (CRM)`,
            status: 'Pending',
            source: 'crm-deal',
            sourceId: String(lead._id)
        });
        invoice.company = req.user.role === 'SUPERADMIN' ? (lead.company || null) : req.user.company;
        await invoice.save({ session });

        // 2. Outward gate pass -> Gate dept (delivery order raised by Sales)
        const pass = new GateOutward({
            id: genRef('GOUT'),
            timestamp: new Date().toISOString(),
            dispatchDept: 'Marketing/CRM',
            passType: 'Non-Returnable (Sales / Gift / Scrap)',
            isReturnable: false,
            receiverName: lead.name,
            receiverAddress: lead.email || 'As per CRM record',
            carrierName: 'Awaiting assignment',
            trackingNo: 'TBD',
            purpose: `Sales order delivery for closed-won deal (invoice ${invoice.id})`,
            authorizedBy: req.user.username,
            itemName: `Sales Order - ${lead.name}`,
            itemCode: 'CRM-SALES',
            qty: 1,
            status: 'Pending Gate Dispatch'
        });
        pass.company = invoice.company;
        await pass.save({ session });

        // 3. Lead cross-references
        lead.stage = 'Closed Won';
        lead.invoiceId = invoice.id;
        lead.gatePassId = pass.id;
        lead.closedBy = req.user.username;
        lead.closedAt = new Date();
        await lead.save({ session });

        // 4 + 5. Connected-department alerts (same transaction, so the alerts
        // can never describe documents that were rolled back).
        await pushNotification({
            type: 'SALES_INVOICE',
            title: `New sales invoice - ${invoice.id}`,
            message: `CRM deal "${lead.name}" closed won by ${req.user.username}. Sales invoice ${invoice.id} of PKR ${invoice.amount} is awaiting collection.`,
            right: 'accounts',
            sourceModule: 'crm',
            refType: 'invoice',
            refId: invoice.id,
            raisedBy: req.user.username,
            company: invoice.company
        }, session);

        await pushNotification({
            type: 'DISPATCH_PENDING',
            title: `Product delivery awaiting dispatch - ${pass.id}`,
            message: `Outward pass ${pass.id} generated from CRM deal "${lead.name}" (invoice ${invoice.id}). Assign carrier and dispatch.`,
            right: 'gate',
            sourceModule: 'crm',
            refType: 'gate-outward',
            refId: pass.id,
            raisedBy: req.user.username,
            company: pass.company
        }, session);

        return { lead: lead.toObject(), invoice: invoice.toObject(), pass: pass.toObject() };
    }, 'CRM');

    if (!committed) return;

    await writeAudit(req, 'CLOSE_WON', 'crm-lead', leadId, {
        invoice: committed.invoice.id,
        gatePass: committed.pass.id,
        amount: committed.invoice.amount
    });

    res.json(committed);
}));

module.exports = router;