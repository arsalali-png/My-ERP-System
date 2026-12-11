/**
 * PROCUREMENT DEPARTMENT - PURCHASING & SUPPLY CHAIN COMMAND CENTER.
 *
 * ACCESS: every authenticated Procurement stakeholder (the 'procurement' right)
 * may READ. Writes are granular, mirroring the 4-tier department hierarchy:
 *
 *   tariq.mahmood  procurement_head  -> approve CS, approve POs > 100k,
 *                                       approve / blacklist vendors, lock rates
 *   adeel          po_create + rfq_manage
 *                                   -> purchase demands, 3-vendor CS, POs
 *                                      up to PKR 100,000
 *   usman.khalid   commodity_rates  -> lock the daily corn / fuel mandi rates
 *   hamza.rizvi    vendor_onboard + grn_verify
 *                                   -> onboard vendors (Pending_Approval),
 *                                      verify PO-to-GRN deliveries. NEVER
 *                                      approves POs or changes rates.
 *
 * LEGACY ENDPOINTS (kept for the original 3-Way Match bridge):
 *   GET  /                  list purchase orders
 *   GET  /:id               one order (Mongo _id or printed PO number)
 *   POST /                  create a legacy Pending order
 *   PUT  /:id/approve       Pending -> Approved
 *   PUT  /:id/receive       Approved -> Received (+ Finance voucher)
 *
 * ENTERPRISE ENDPOINTS:
 *   GET/POST /vendors, PUT /vendors/:id/status
 *   GET/POST /commodity-rates, GET /commodity-rates/active
 *   GET/POST /comparative-statements, PUT /comparative-statements/:id/approve|reject
 *   GET/POST /orders, PUT /orders/:id/approve-head|approve-superadmin|reject
 *   GET /grn-readiness, PUT /grn-readiness/:id/verify
 */
const express = require('express');

const PurchaseOrder = require('../models/PurchaseOrder');
const PurchaseDemand = require('../models/PurchaseDemand');
const Vendor = require('../models/Vendor');
const CommodityRate = require('../models/CommodityRate');
const ComparativeStatement = require('../models/ComparativeStatement');
const GateEntry = require('../models/GateEntry');
const Invoice = require('../models/Invoice');
const {
    authenticate, requireSuperAdmin, requireRight, requireAnyRight, hasEditRight
} = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate, toNumber } = require('../middleware/validate');
const { asyncHandler, genRef, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');
const { dispatchMillAlert } = require('../utils/alerts');
const { syncVendorQuality } = require('../utils/vendorQuality');

const MAX_ITEMS = 100;
const HEAD_APPROVAL_LIMIT = 100000;      // PKR - above this the Head must sign
const SUPERADMIN_APPROVAL_LIMIT = 500000; // PKR - above this the Admin must sign

const poRules = {
    supplier: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    items: { required: true, type: 'array' },
    requestedBy: { type: 'string', maxLength: 120, default: '' }
};

const enterprisePoRules = {
    vendorId: { type: 'string', maxLength: 60 },
    vendorName: { type: 'string', maxLength: 160 },
    csNumber: { type: 'string', maxLength: 40 },
    paymentTerms: { type: 'string', maxLength: 120 },
    deliveryDeadline: { type: 'string', maxLength: 40 },
    items: { required: true, type: 'array' }
};

const vendorRules = {
    name: { required: true, type: 'string', minLength: 2, maxLength: 160 },
    category: { type: 'string', enum: Vendor.CATEGORIES },
    ntnNumber: { type: 'string', maxLength: 40 },
    strnNumber: { type: 'string', maxLength: 40 },
    bankDetails: { type: 'string', maxLength: 300 },
    contactPerson: { type: 'string', maxLength: 120 },
    phone: { type: 'string', maxLength: 40 }
};

const vendorStatusRules = {
    status: { required: true, type: 'string', enum: Vendor.STATUSES },
    note: { type: 'string', maxLength: 300 }
};

const rateRules = {
    date: { type: 'string', maxLength: 10 },
    cornRatePerMaund: { type: 'number', min: 0, max: 1e9 },
    cornRatePerTon: { type: 'number', min: 0, max: 1e9 },
    patayHuskRatePerTon: { type: 'number', min: 0, max: 1e9 },
    cornShellsRatePerTon: { type: 'number', min: 0, max: 1e9 },
    notes: { type: 'string', maxLength: 300 }
};

const csRules = {
    sourceDemandId: { type: 'string', maxLength: 60 },
    itemName: { type: 'string', maxLength: 160 },
    qty: { type: 'number', min: 0.01, max: 1e9 },
    quotes: { required: true, type: 'array' }
};

const csDecisionRules = {
    reason: { type: 'string', maxLength: 300 }
};

/** A trimmed business-key check for GET /:id lookups ("PO-493847" style). */
const BUSINESS_KEY = /^[A-Za-z0-9_.-]{1,32}$/;

/**
 * Validates and normalizes one incoming line item. Returns
 * { code, name, qty, price } or throws a 400 describing the first problem.
 */
function sanitizeItem(raw, index) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw httpError(400, `Item #${index + 1} must be an object { code, name, qty, price }.`);
    }

    const code = typeof raw.code === 'string' ? raw.code.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!code && !name) {
        throw httpError(400, `Item #${index + 1} needs at least a code or a name.`);
    }

    const qty = toNumber(raw.qty);
    const price = toNumber(raw.price);
    if (qty === null || qty < 0) throw httpError(400, `Item #${index + 1}: qty must be a number >= 0.`);
    if (price === null || price < 0) throw httpError(400, `Item #${index + 1}: price must be a number >= 0.`);

    return {
        code: code.slice(0, 16),
        name: name.slice(0, 120),
        qty: Math.round(qty * 100) / 100,
        price: Math.round(price * 100) / 100
    };
}

/** GST-aware enterprise line item. */
function sanitizeEnterpriseItem(raw, index) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw httpError(400, `Item #${index + 1} must be an object.`);
    }
    const itemCode = String(raw.itemCode || raw.code || '').trim();
    const itemName = String(raw.itemName || raw.name || '').trim();
    if (!itemCode && !itemName) throw httpError(400, `Item #${index + 1} needs a code or a name.`);

    const orderedQty = toNumber(raw.orderedQty != null ? raw.orderedQty : raw.qty);
    const unitPrice = toNumber(raw.unitPrice != null ? raw.unitPrice : raw.price);
    const taxPercent = toNumber(raw.taxPercent) || 0;
    if (orderedQty === null || orderedQty <= 0) throw httpError(400, `Item #${index + 1}: ordered qty must be > 0.`);
    if (unitPrice === null || unitPrice < 0) throw httpError(400, `Item #${index + 1}: unit price must be >= 0.`);
    if (taxPercent < 0 || taxPercent > 100) throw httpError(400, `Item #${index + 1}: tax % must be 0-100.`);

    return {
        itemCode: itemCode.slice(0, 40),
        itemName: itemName.slice(0, 160),
        orderedQty: Math.round(orderedQty * 100) / 100,
        receivedQty: 0,
        unitPrice: Math.round(unitPrice * 100) / 100,
        taxPercent: Math.round(taxPercent * 100) / 100
    };
}

/** Next business number for a prefix/year, e.g. PO-2026-001 / CS-2026-001. */
async function nextYearNumber(Model, field, prefix) {
    const year = new Date().getFullYear();
    const pattern = new RegExp(`^${prefix}-${year}-(\\d+)$`);
    const last = await Model.findOne({ [field]: pattern }).sort({ [field]: -1 }).lean();
    let seq = 1;
    if (last) {
        const parsed = parseInt(String(last[field]).split('-').pop(), 10);
        if (Number.isFinite(parsed)) seq = parsed + 1;
    }
    return `${prefix}-${year}-${String(seq).padStart(3, '0')}`;
}

/** Next VND-001 code. */
async function nextVendorCode() {
    const last = await Vendor.findOne({ vendorCode: /^VND-\d+$/ }).sort({ vendorCode: -1 }).lean();
    let seq = 1;
    if (last) {
        const parsed = parseInt(String(last.vendorCode).split('-').pop(), 10);
        if (Number.isFinite(parsed)) seq = parsed + 1;
    }
    return `VND-${String(seq).padStart(3, '0')}`;
}

/** PO value from GST-aware lines. */
function poTotal(items) {
    return Math.round(items.reduce((sum, item) => sum + PurchaseOrder.lineTotal(item), 0) * 100) / 100;
}

/** Today's date in PKT as YYYY-MM-DD. */
function todayPKT() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
}

/**
 * FEATURE 5 - auto-sync of the vendor quality scorecard lives in
 * utils/vendorQuality.js so the same bridge can be fired from the Lab
 * rejection endpoints as well as from the Vendor Master read below.
 */

/** Reject blacklisted / unapproved vendors from any purchasing action. */
function assertVendorUsable(vendor) {
    if (!vendor) throw httpError(404, 'Vendor was not found in the Approved Vendor Master.');
    if (vendor.status === 'Blacklisted') {
        throw httpError(403, `Vendor "${vendor.name}" is BLACKLISTED - purchasing and gate tokens are blocked.`);
    }
    if (vendor.status === 'Pending_Approval') {
        throw httpError(409, `Vendor "${vendor.name}" is still Pending_Approval - the Head of Procurement must approve it first.`);
    }
}

const router = express.Router();
router.use(authenticate);
// SINGLE-TENANT MATCO MODEL: reads are open to Procurement staff ('procurement'
// right) plus SUPERADMIN; every WRITE keeps its granular guard.
router.use(requireRight('procurement'));

/**
 * Resolve the PurchaseDemand behind a PO (via its approved Comparative
 * Statement). Used to notify the requesting department (Lab or Store) when
 * Procurement approves the CS / issues the PO.
 */
async function demandForOrder(order) {
    if (!order || !order.csNumber) return null;
    const cs = await ComparativeStatement.findOne({ csNumber: order.csNumber }).lean();
    if (!cs || !cs.sourceDemandId) return null;
    return PurchaseDemand.findOne({ id: cs.sourceDemandId }).lean();
}

/** Bell confirmation targeted at the department that raised a demand. */
async function notifyRequestingDepartment(req, demand, title, message) {
    if (!demand || !demand.department) return;
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title,
        message,
        dept: demand.department,
        sourceModule: 'procurement',
        refType: 'purchase-demand',
        refId: demand.id,
        raisedBy: req.user.username,
        company: demand.company
    });
}

// ---------------------------------------------------------------------------
// PURCHASE DEMANDS - unified queue (Lab + Store)
// ---------------------------------------------------------------------------

/** Every purchase demand raised by any department, newest first. */
router.get('/demands', asyncHandler(async (req, res) => {
    const query = Object.assign({}, scopeFilter(req));
    if (req.query.status) query.status = String(req.query.status);
    res.json({ data: await PurchaseDemand.find(query).sort({ createdAt: -1 }).lean() });
}));

// ---------------------------------------------------------------------------
// READ (legacy)
// ---------------------------------------------------------------------------

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await PurchaseOrder.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

// ---------------------------------------------------------------------------
// FEATURE 5 - APPROVED VENDOR MASTER & QUALITY SCORECARD
// ---------------------------------------------------------------------------

router.get('/vendors', asyncHandler(async (req, res) => {
    const vendors = await syncVendorQuality();
    const scoped = vendors
        .filter((v) => req.user.role === 'SUPERADMIN' || !v.company || v.company === req.user.company)
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    res.json({ data: scoped });
}));

router.post('/vendors', requireAnyRight('vendor_onboard', 'vendor_manage', 'procurement_head'),
    validate(vendorRules), asyncHandler(async (req, res) => {
        const name = String(req.validated.name || '').trim();
        const existing = await Vendor.findOne({
            name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
        }).lean();
        if (existing) return res.status(409).json({ message: `Vendor "${name}" already exists (${existing.vendorCode}).` });

        // Only the Head / Admin may onboard straight to Approved; the Vendor &
        // GRN Coordinator always lands in Pending_Approval.
        const canApprove = hasEditRight(req.user, 'vendor_manage') || req.user.role === 'SUPERADMIN';
        const status = canApprove && req.body.status === 'Approved' ? 'Approved' : 'Pending_Approval';

        const created = await new Vendor(applyScope({
            vendorCode: await nextVendorCode(),
            name,
            category: req.validated.category || 'General',
            ntnNumber: req.validated.ntnNumber || '',
            strnNumber: req.validated.strnNumber || '',
            bankDetails: req.validated.bankDetails || '',
            contactPerson: req.validated.contactPerson || '',
            phone: req.validated.phone || '',
            status,
            onboardedBy: req.user.username,
            approvedBy: status === 'Approved' ? req.user.username : '',
            approvedAt: status === 'Approved' ? new Date() : null
        }, req)).save();

        await writeAudit(req, 'VENDOR_ONBOARD', 'vendor', created.vendorCode, {
            name: created.name, category: created.category, status: created.status
        });

        if (created.status === 'Pending_Approval') {
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `New vendor awaiting approval - ${created.name}`,
                message: `${req.user.username} onboarded vendor ${created.vendorCode} (${created.name}, ${created.category}). The Head of Procurement must approve it before any PO or gate token.`,
                right: 'procurement_head',
                sourceModule: 'procurement',
                refType: 'vendor',
                refId: created.vendorCode,
                raisedBy: req.user.username,
                company: created.company
            });
        }

        res.status(201).json(created);
    }));

router.put('/vendors/:id/status', requireAnyRight('vendor_manage', 'procurement_head'),
    validate(vendorStatusRules), asyncHandler(async (req, res) => {
        const key = decodeURIComponent(req.params.id).trim();
        const filter = isValidObjectId(key) ? { _id: key } : { vendorCode: key };
        const vendor = await Vendor.findOne(filter);
        if (!vendor) return res.status(404).json({ message: `Vendor "${key}" was not found.` });

        const next = req.validated.status;
        if (next === 'Blacklisted' && !String(req.body.note || '').trim()) {
            return res.status(400).json({ message: 'A blacklist reason is required.' });
        }

        vendor.status = next;
        vendor.statusNote = String(req.validated.note || '').trim();
        if (next === 'Approved') {
            vendor.approvedBy = req.user.username;
            vendor.approvedAt = new Date();
            vendor.autoFlagged = false;
        }
        await vendor.save();

        await writeAudit(req, 'VENDOR_STATUS', 'vendor', vendor.vendorCode, {
            name: vendor.name, status: next, note: vendor.statusNote
        });

        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Vendor ${next.replace(/_/g, ' ')} - ${vendor.name}`,
            message: `${req.user.username} set vendor ${vendor.vendorCode} (${vendor.name}) to ${next}. ${vendor.statusNote || ''}`.trim(),
            right: 'procurement',
            sourceModule: 'procurement',
            refType: 'vendor',
            refId: vendor.vendorCode,
            raisedBy: req.user.username,
            company: vendor.company
        });

        res.json(vendor);
    }));

// ---------------------------------------------------------------------------
// FEATURE 4 - DAILY CORN & BOILER FUEL MANDI RATE BOARD
// ---------------------------------------------------------------------------

router.get('/commodity-rates', asyncHandler(async (req, res) => {
    const date = String(req.query.date || '').trim();
    const filter = scopeFilter(req);
    if (date) filter.date = date;
    const rates = await CommodityRate.find(filter).sort({ date: -1 }).limit(60).lean();
    res.json({ data: rates, today: todayPKT() });
}));

/** The ACTIVE locked rate card for a day (defaults to today, PKT). */
router.get('/commodity-rates/active', asyncHandler(async (req, res) => {
    const date = String(req.query.date || '').trim() || todayPKT();
    const rate = await CommodityRate.findOne({ ...scopeFilter(req), date, status: 'Active' }).lean();
    res.json({ data: rate, date, today: todayPKT() });
}));

router.post('/commodity-rates', requireAnyRight('commodity_rates', 'procurement_head'),
    validate(rateRules), asyncHandler(async (req, res) => {
        const date = String(req.validated.date || '').trim() || todayPKT();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ message: 'date must be YYYY-MM-DD.' });
        }

        const cornMaund = Number(req.validated.cornRatePerMaund) || 0;
        let cornTon = Number(req.validated.cornRatePerTon) || 0;
        // Convenience: per-Ton derived from the Maund rate when omitted (1 Ton = 25 Maunds).
        if (!cornTon && cornMaund > 0) cornTon = Math.round(cornMaund * 25 * 100) / 100;

        const payload = {
            date,
            cornRatePerMaund: cornMaund,
            cornRatePerTon: cornTon,
            patayHuskRatePerTon: Number(req.validated.patayHuskRatePerTon) || 0,
            cornShellsRatePerTon: Number(req.validated.cornShellsRatePerTon) || 0,
            lockedBy: req.user.username,
            lockedAt: new Date(),
            status: 'Active',
            notes: String(req.validated.notes || '').trim()
        };

        const saved = await CommodityRate.findOneAndUpdate(
            { date, company: req.user.role === 'SUPERADMIN' ? null : (req.user.company || null) },
            { $set: payload, $setOnInsert: { company: req.user.role === 'SUPERADMIN' ? null : (req.user.company || null) } },
            { new: true, upsert: true, setDefaultsOnInsert: true }
        );

        await writeAudit(req, 'RATE_LOCK', 'commodity-rate', date, payload);

        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Daily Mandi Rates locked - ${date}`,
            message: `${req.user.username} locked ${date} spot rates: Corn PKR ${cornMaund}/Maund (PKR ${cornTon}/Ton), Patay/Husk PKR ${payload.patayHuskRatePerTon}/Ton, Corn Shells PKR ${payload.cornShellsRatePerTon}/Ton. Finance will bill weighbridge tokens at these rates.`,
            right: 'procurement',
            sourceModule: 'procurement',
            refType: 'commodity-rate',
            refId: date,
            raisedBy: req.user.username,
            company: saved.company
        });

        res.status(201).json(saved);
    }));

// ---------------------------------------------------------------------------
// FEATURE 1 - 3-VENDOR RFQ & COMPARATIVE STATEMENT
// ---------------------------------------------------------------------------

router.get('/comparative-statements', asyncHandler(async (req, res) => {
    const rows = await ComparativeStatement.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data: rows });
}));

router.post('/comparative-statements', requireAnyRight('rfq_manage', 'procurement_head'),
    validate(csRules), asyncHandler(async (req, res) => {
        const rawQuotes = Array.isArray(req.body.quotes) ? req.body.quotes : [];
        if (rawQuotes.length !== 3) {
            return res.status(400).json({ message: 'A Comparative Statement requires exactly 3 vendor quotes.' });
        }

        const quotes = rawQuotes.map((q, i) => {
            const vendorName = String((q && q.vendorName) || '').trim();
            const unitPrice = toNumber(q && q.unitPrice);
            if (!vendorName) throw httpError(400, `Quote #${i + 1}: vendor name is required.`);
            if (unitPrice === null || unitPrice < 0) throw httpError(400, `Quote #${i + 1}: unit price must be >= 0.`);
            return {
                vendorId: String((q && q.vendorId) || '').trim(),
                vendorName: vendorName.slice(0, 160),
                unitPrice: Math.round(unitPrice * 100) / 100,
                deliveryDays: Math.max(0, Number((q && q.deliveryDays) || 0)),
                paymentTerms: String((q && q.paymentTerms) || '').trim().slice(0, 120)
            };
        });

        const distinct = new Set(quotes.map((q) => q.vendorName.toLowerCase()));
        if (distinct.size !== 3) {
            return res.status(400).json({ message: 'Quotes must come from 3 DIFFERENT vendors.' });
        }

        // Blacklisted vendors can never be quoted.
        const banned = await Vendor.find({
            status: 'Blacklisted',
            name: { $in: quotes.map((q) => new RegExp(`^${q.vendorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) }
        }).lean();
        if (banned.length) {
            return res.status(403).json({ message: `Blacklisted vendor(s) cannot be quoted: ${banned.map((v) => v.name).join(', ')}.` });
        }

        let itemName = String(req.validated.itemName || '').trim();
        let qty = toNumber(req.validated.qty);
        let demand = null;
        if (req.validated.sourceDemandId) {
            demand = await PurchaseDemand.findOne({ id: req.validated.sourceDemandId }).lean();
            if (!demand) return res.status(404).json({ message: `Purchase demand "${req.validated.sourceDemandId}" was not found.` });
            if (!itemName) itemName = (demand.items || []).map((i) => i.name).join(', ');
            if (qty == null && demand.items && demand.items[0]) qty = Number(demand.items[0].qty) || 0;
        }
        if (!itemName) return res.status(400).json({ message: 'itemName is required (or select a purchase demand).' });
        if (qty == null || qty <= 0) return res.status(400).json({ message: 'qty must be greater than zero.' });

        // Lowest evaluated bid (unit price x qty) is the recommendation.
        const evaluated = quotes.map((q) => ({ ...q, amount: Math.round(q.unitPrice * qty * 100) / 100 }));
        evaluated.sort((a, b) => a.amount - b.amount);
        const winner = evaluated[0];

        const created = await new ComparativeStatement(applyScope({
            csNumber: await nextYearNumber(ComparativeStatement, 'csNumber', 'CS'),
            sourceDemandId: req.validated.sourceDemandId || '',
            itemName: itemName.slice(0, 160),
            qty: Math.round(qty * 100) / 100,
            quotes,
            recommendedVendorId: winner.vendorId,
            recommendedVendorName: winner.vendorName,
            recommendedAmount: winner.amount,
            status: 'Pending_Head_Approval',
            createdBy: req.user.username
        }, req)).save();

        await writeAudit(req, 'CS_CREATE', 'comparative-statement', created.csNumber, {
            itemName: created.itemName, qty: created.qty, recommended: winner.vendorName, amount: winner.amount
        });

        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Comparative Statement ${created.csNumber} awaiting Head approval`,
            message: `${req.user.username} prepared ${created.csNumber} for ${created.itemName} (${created.qty}). Recommended lowest bidder: ${winner.vendorName} at PKR ${winner.amount}. Approve it to unlock PO creation.`,
            right: 'procurement_head',
            sourceModule: 'procurement',
            refType: 'comparative-statement',
            refId: created.csNumber,
            raisedBy: req.user.username,
            company: created.company
        });

        res.status(201).json(created);
    }));

router.put('/comparative-statements/:id/approve', requireAnyRight('procurement_head'),
    asyncHandler(async (req, res) => {
        const cs = await ComparativeStatement.findOne({ csNumber: decodeURIComponent(req.params.id) });
        if (!cs) return res.status(404).json({ message: 'Comparative statement was not found.' });
        if (cs.status !== 'Pending_Head_Approval') {
            return res.status(409).json({ message: `${cs.csNumber} is ${cs.status} - only a pending statement can be approved.` });
        }
        cs.status = 'Approved';
        cs.approvedBy = req.user.username;
        cs.approvedAt = new Date();
        await cs.save();

        await writeAudit(req, 'CS_APPROVE', 'comparative-statement', cs.csNumber, {
            recommended: cs.recommendedVendorName, amount: cs.recommendedAmount
        });

        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Comparative Statement ${cs.csNumber} APPROVED`,
            message: `${req.user.username} approved ${cs.csNumber}. Recommended vendor ${cs.recommendedVendorName} (PKR ${cs.recommendedAmount}) is cleared for PO creation.`,
            right: 'procurement',
            sourceModule: 'procurement',
            refType: 'comparative-statement',
            refId: cs.csNumber,
            raisedBy: req.user.username,
            company: cs.company
        });

        // BRIDGE: confirm back to the requesting department (Lab or Store).
        if (cs.sourceDemandId) {
            const demand = await PurchaseDemand.findOne({ id: cs.sourceDemandId }).lean();
            await notifyRequestingDepartment(
                req, demand,
                `Demand ${cs.sourceDemandId} approved - ${cs.csNumber}`,
                `${req.user.username} (Head of Procurement) approved ${cs.csNumber} for ${cs.itemName} (${cs.qty}). Lowest bidder ${cs.recommendedVendorName} at PKR ${cs.recommendedAmount} is cleared; a Purchase Order will be issued against your ${demand ? demand.department : 'department'} demand.`
            );
        }

        res.json(cs);
    }));

router.put('/comparative-statements/:id/reject', requireAnyRight('procurement_head'),
    validate(csDecisionRules), asyncHandler(async (req, res) => {
        const cs = await ComparativeStatement.findOne({ csNumber: decodeURIComponent(req.params.id) });
        if (!cs) return res.status(404).json({ message: 'Comparative statement was not found.' });
        if (cs.status !== 'Pending_Head_Approval') {
            return res.status(409).json({ message: `${cs.csNumber} is ${cs.status} - only a pending statement can be rejected.` });
        }
        cs.status = 'Rejected';
        cs.rejectedBy = req.user.username;
        cs.rejectedAt = new Date();
        cs.rejectionReason = String(req.validated.reason || '').trim();
        await cs.save();

        await writeAudit(req, 'CS_REJECT', 'comparative-statement', cs.csNumber, { reason: cs.rejectionReason });
        res.json(cs);
    }));

// ---------------------------------------------------------------------------
// FEATURE 2 - TIERED PURCHASE ORDER ENGINE
// ---------------------------------------------------------------------------

router.get('/orders', asyncHandler(async (req, res) => {
    const rows = await PurchaseOrder.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data: rows });
}));

router.post('/orders', requireAnyRight('po_create', 'procurement_head'),
    validate(enterprisePoRules), asyncHandler(async (req, res) => {
        const rawItems = Array.isArray(req.body.items) ? req.body.items : [];
        if (!rawItems.length || rawItems.length > MAX_ITEMS) {
            return res.status(400).json({ message: `items must contain between 1 and ${MAX_ITEMS} lines.` });
        }

        let items;
        try {
            items = rawItems.map(sanitizeEnterpriseItem);
        } catch (error) {
            return res.status(error.status || 400).json({ message: error.message });
        }

        // Vendor must exist and be usable (Blacklisted / Pending are refused).
        const vendorKey = String(req.validated.vendorId || '').trim();
        const vendorName = String(req.validated.vendorName || '').trim();
        let vendor = null;
        if (vendorKey && isValidObjectId(vendorKey)) vendor = await Vendor.findById(vendorKey);
        if (!vendor && vendorName) {
            vendor = await Vendor.findOne({
                name: new RegExp(`^${vendorName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
            });
        }
        try {
            assertVendorUsable(vendor);
        } catch (error) {
            return res.status(error.status || 400).json({ message: error.message });
        }

        // Optional CS linkage: only an APPROVED statement can be ordered.
        let cs = null;
        if (req.validated.csNumber) {
            cs = await ComparativeStatement.findOne({ csNumber: String(req.validated.csNumber).trim() });
            if (!cs) return res.status(404).json({ message: `Comparative statement "${req.validated.csNumber}" was not found.` });
            if (cs.status !== 'Approved') {
                return res.status(409).json({ message: `${cs.csNumber} is ${cs.status} - only an approved CS can be converted to a PO.` });
            }
        }

        const totalAmount = poTotal(items);
        const poNumber = await nextYearNumber(PurchaseOrder, 'poNumber', 'PO');

        // ---- TIERED APPROVAL ENGINE -------------------------------------
        let status;
        let approvalTier;
        if (totalAmount <= HEAD_APPROVAL_LIMIT) {
            status = 'Approved_Issued';
            approvalTier = 'AUTO';
        } else if (totalAmount <= SUPERADMIN_APPROVAL_LIMIT) {
            status = 'Pending_Head_Approval';
            approvalTier = 'HEAD';
        } else {
            status = 'Pending_SuperAdmin_Approval';
            approvalTier = 'SUPERADMIN';
        }

        const created = await new PurchaseOrder(applyScope({
            id: poNumber,
            poNumber,
            supplier: vendor.name,
            vendorId: String(vendor._id),
            vendorName: vendor.name,
            csNumber: cs ? cs.csNumber : '',
            items,
            totalCost: totalAmount,
            totalAmount,
            paymentTerms: req.validated.paymentTerms || '30 Days',
            deliveryDeadline: req.validated.deliveryDeadline || '',
            status,
            approvalTier,
            createdBy: req.user.username,
            requestedBy: req.user.username,
            issuedBy: status === 'Approved_Issued' ? req.user.username : '',
            issuedAt: status === 'Approved_Issued' ? new Date() : null
        }, req)).save();

        // The demand behind the CS is now being purchased.
        if (cs && cs.sourceDemandId) {
            await PurchaseDemand.updateOne(
                { id: cs.sourceDemandId, status: 'Approved_By_Head' },
                { $set: { status: 'Ordered_By_Procurement', orderedBy: req.user.username, orderedAt: new Date() } }
            );
        }

        await writeAudit(req, 'PO_CREATE', 'purchase-order', created.poNumber, {
            vendor: vendor.name, totalAmount, status, tier: approvalTier
        });

        if (status === 'Pending_Head_Approval') {
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `PO ${poNumber} awaits Head approval (PKR ${totalAmount})`,
                message: `${req.user.username} raised PO ${poNumber} for ${vendor.name} worth PKR ${totalAmount} (> PKR 100,000). The Head of Procurement must approve it before issue.`,
                right: 'procurement_head',
                sourceModule: 'procurement',
                refType: 'purchase-order',
                refId: poNumber,
                raisedBy: req.user.username,
                company: created.company
            });
        }

        // Automated Alert Engine: high-value PO (above PKR 100,000) -> WhatsApp/Email dispatch.
        if (Number(totalAmount) > Number(HEAD_APPROVAL_LIMIT)) {
            try {
                await dispatchMillAlert({
                    triggerEvent: 'PO_High_Value_Approval',
                    recipientRole: 'procHead',
                    recipientName: 'Procurement Head',
                    messageBody: `High-Value Purchase Order ${poNumber} raised for ${vendor.name} worth PKR ${totalAmount} (> PKR 100,000). Tier: ${approvalTier}. Awaiting ${status === 'Pending_SuperAdmin_Approval' ? 'Super Admin' : 'Procurement Head'} approval.`,
                    referenceDoc: poNumber,
                    meta: { totalAmount, vendorName: vendor.name, tier: approvalTier, status }
                });
            } catch (alertError) {
                console.warn('[ALERT] PO high-value dispatch failed:', alertError.message);
            }
        }

        if (status === 'Pending_SuperAdmin_Approval') {
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `PO ${poNumber} requires SUPERADMIN approval (PKR ${totalAmount})`,
                message: `${req.user.username} raised PO ${poNumber} for ${vendor.name} worth PKR ${totalAmount} (> PKR 500,000). Super Admin approval is required before issue.`,
                right: 'procurement',
                sourceModule: 'procurement',
                refType: 'purchase-order',
                refId: poNumber,
                raisedBy: req.user.username,
                company: created.company
            });
        }

        // BRIDGE: a PO that auto-issues (<= PKR 100,000) is confirmed to the
        // requesting Lab/Store department immediately.
        if (status === 'Approved_Issued') {
            const demand = cs && cs.sourceDemandId
                ? await PurchaseDemand.findOne({ id: cs.sourceDemandId }).lean()
                : null;
            await notifyRequestingDepartment(
                req, demand,
                `PO ${poNumber} issued for your demand`,
                `${req.user.username} issued PO ${poNumber} to ${vendor.name} for PKR ${totalAmount}. Delivery deadline: ${created.deliveryDeadline || 'as agreed'}. The order has been placed.`
            );
        }

        res.status(201).json(created);
    }));

/** Head approval: 100k-500k -> issued; >500k -> escalates to Super Admin. */
router.put('/orders/:id/approve-head', requireAnyRight('procurement_head'),
    asyncHandler(async (req, res) => {
        const order = await PurchaseOrder.findOne({
            $or: [{ poNumber: decodeURIComponent(req.params.id) }, { id: decodeURIComponent(req.params.id) }]
        });
        if (!order) return res.status(404).json({ message: 'Purchase order was not found.' });
        if (order.status !== 'Pending_Head_Approval') {
            return res.status(409).json({ message: `${order.poNumber || order.id} is ${order.status} - Head approval is not applicable.` });
        }

        order.headApprovedBy = req.user.username;
        order.headApprovedAt = new Date();

        if (Number(order.totalAmount || order.totalCost || 0) > SUPERADMIN_APPROVAL_LIMIT) {
            order.status = 'Pending_SuperAdmin_Approval';
            order.approvalTier = 'SUPERADMIN';
            await order.save();
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `PO ${order.poNumber} escalated to SUPERADMIN`,
                message: `${req.user.username} (Head of Procurement) approved the commercial terms of ${order.poNumber} (PKR ${order.totalAmount}). It now requires Super Admin approval (> PKR 500,000).`,
                right: 'procurement',
                sourceModule: 'procurement',
                refType: 'purchase-order',
                refId: order.poNumber,
                raisedBy: req.user.username,
                company: order.company
            });
            return res.json(order);
        }

        order.status = 'Approved_Issued';
        order.approvalTier = 'HEAD';
        order.issuedBy = req.user.username;
        order.issuedAt = new Date();
        await order.save();

        // BRIDGE: confirm issuance back to the requesting department.
        {
            const demand = await demandForOrder(order);
            await notifyRequestingDepartment(
                req, demand,
                `PO ${order.poNumber} approved & issued for your demand`,
                `${req.user.username} (Head of Procurement) approved and issued PO ${order.poNumber} to ${order.vendorName || order.supplier} for PKR ${order.totalAmount}. The order has been placed.`
            );
        }

        await writeAudit(req, 'PO_APPROVE_HEAD', 'purchase-order', order.poNumber, {
            vendor: order.supplier, totalAmount: order.totalAmount
        });
        res.json(order);
    }));

/** Super Admin approval for POs above PKR 500,000. */
router.put('/orders/:id/approve-superadmin', requireSuperAdmin,
    asyncHandler(async (req, res) => {
        const order = await PurchaseOrder.findOne({
            $or: [{ poNumber: decodeURIComponent(req.params.id) }, { id: decodeURIComponent(req.params.id) }]
        });
        if (!order) return res.status(404).json({ message: 'Purchase order was not found.' });
        if (order.status !== 'Pending_SuperAdmin_Approval') {
            return res.status(409).json({ message: `${order.poNumber || order.id} is ${order.status} - Super Admin approval is not applicable.` });
        }

        order.status = 'Approved_Issued';
        order.superAdminApprovedBy = req.user.username;
        order.superAdminApprovedAt = new Date();
        order.issuedBy = req.user.username;
        order.issuedAt = new Date();
        await order.save();

        // BRIDGE: confirm issuance back to the requesting department.
        {
            const demand = await demandForOrder(order);
            await notifyRequestingDepartment(
                req, demand,
                `PO ${order.poNumber} approved & issued for your demand`,
                `${req.user.username} (Super Admin) approved and issued PO ${order.poNumber} to ${order.vendorName || order.supplier} for PKR ${order.totalAmount}. The order has been placed.`
            );
        }

        await writeAudit(req, 'PO_APPROVE_SUPERADMIN', 'purchase-order', order.poNumber, {
            vendor: order.supplier, totalAmount: order.totalAmount
        });
        res.json(order);
    }));

router.put('/orders/:id/reject', requireAnyRight('procurement_head'),
    validate(csDecisionRules), asyncHandler(async (req, res) => {
        const order = await PurchaseOrder.findOne({
            $or: [{ poNumber: decodeURIComponent(req.params.id) }, { id: decodeURIComponent(req.params.id) }]
        });
        if (!order) return res.status(404).json({ message: 'Purchase order was not found.' });
        if (!['Pending_Head_Approval', 'Pending_SuperAdmin_Approval', 'Pending'].includes(order.status)) {
            return res.status(409).json({ message: `${order.poNumber || order.id} is ${order.status} - it cannot be rejected.` });
        }
        order.status = 'Rejected';
        order.rejectedBy = req.user.username;
        order.rejectedAt = new Date();
        order.rejectionReason = String(req.validated.reason || '').trim();
        await order.save();

        await writeAudit(req, 'PO_REJECT', 'purchase-order', order.poNumber, { reason: order.rejectionReason });
        res.json(order);
    }));

// ---------------------------------------------------------------------------
// FEATURE 6 - GRN & BILLING READINESS (3-way match bridge to Finance)
// ---------------------------------------------------------------------------

router.get('/grn-readiness', asyncHandler(async (req, res) => {
    const orders = await PurchaseOrder.find({
        ...scopeFilter(req),
        'items.receivedQty': { $gt: 0 }
    }).sort({ updatedAt: -1 }).lean();

    const rows = [];
    for (const order of orders) {
        const poKey = order.poNumber || order.id;
        // eslint-disable-next-line no-await-in-loop
        const passes = await GateEntry.find({ poNumber: poKey }).lean();
        const pendingQc = passes.filter((p) => ['Pending_QC', 'Sample_Accepted_Pending_QC'].includes(p.status));
        const labQcCleared = pendingQc.length === 0;

        const ordered = PurchaseOrder.orderedTotal(order);
        const received = PurchaseOrder.receivedTotal(order);
        rows.push({
            poNumber: poKey,
            vendorName: order.vendorName || order.supplier,
            status: order.status,
            totalAmount: Number(order.totalAmount || order.totalCost || 0),
            orderedQty: ordered,
            receivedQty: received,
            remainingQty: Math.max(0, Math.round((ordered - received) * 100) / 100),
            gatePasses: passes.length,
            pendingQcPasses: pendingQc.map((p) => p.id),
            labQcCleared,
            billingStatus: labQcCleared ? 'Ready for Finance Billing' : 'Awaiting Lab QC',
            grnVerifiedBy: order.grnVerifiedBy || '',
            grnVerifiedAt: order.grnVerifiedAt || null
        });
    }

    res.json({ data: rows });
}));

router.put('/grn-readiness/:id/verify', requireAnyRight('grn_verify', 'procurement_head'),
    asyncHandler(async (req, res) => {
        const order = await PurchaseOrder.findOne({
            $or: [{ poNumber: decodeURIComponent(req.params.id) }, { id: decodeURIComponent(req.params.id) }]
        });
        if (!order) return res.status(404).json({ message: 'Purchase order was not found.' });
        const received = PurchaseOrder.receivedTotal(order);
        if (received <= 0) {
            return res.status(409).json({ message: 'No goods have been received against this PO yet.' });
        }

        const passes = await GateEntry.find({ poNumber: order.poNumber || order.id }).lean();
        const pending = passes.filter((p) => ['Pending_QC', 'Sample_Accepted_Pending_QC'].includes(p.status));
        if (pending.length) {
            return res.status(409).json({
                message: `Lab QC is still pending on gate pass(es): ${pending.map((p) => p.id).join(', ')}.`
            });
        }

        order.grnVerifiedBy = req.user.username;
        order.grnVerifiedAt = new Date();
        await order.save();

        await writeAudit(req, 'GRN_VERIFY', 'purchase-order', order.poNumber || order.id, { received });
        res.json(order);
    }));

// ---------------------------------------------------------------------------
// LEGACY READ ONE / CREATE / STATUS TRANSITIONS
// ---------------------------------------------------------------------------

router.get('/:id', asyncHandler(async (req, res) => {
    const key = decodeURIComponent(req.params.id).trim();

    let order;
    if (isValidObjectId(key)) {
        order = await PurchaseOrder.findOne({ _id: key }).lean();
    } else if (BUSINESS_KEY.test(key)) {
        order = await PurchaseOrder.findOne({ id: key }).lean();
    } else {
        return res.status(400).json({ message: 'Malformed purchase order id.' });
    }

    if (!order || (req.user.role !== 'SUPERADMIN' && order.company &&
        order.company !== req.user.company)) {
        return res.status(404).json({ message: `Purchase order "${key}" was not found.` });
    }

    res.json(order);
}));

router.post('/', validate(poRules), asyncHandler(async (req, res) => {
    const rawItems = req.body.items;
    if (rawItems.length === 0 || rawItems.length > MAX_ITEMS) {
        return res.status(400).json({
            message: `Items must contain between 1 and ${MAX_ITEMS} line items.`
        });
    }

    let items;
    try {
        items = rawItems.map(sanitizeItem);
    } catch (error) {
        return res.status(error.status || 400).json({ message: error.message });
    }

    // The order value is derived here, never read from the request.
    const totalCost = Math.round(items.reduce(
        (sum, item) => sum + item.qty * item.price, 0
    ) * 100) / 100;

    const payload = {
        id: genRef('PO'),
        supplier: req.body.supplier,
        items,
        totalCost,
        status: 'Pending',
        requestedBy: req.body.requestedBy || req.user.username
    };

    const created = await new PurchaseOrder(applyScope(payload, req)).save();

    await writeAudit(req, 'CREATE', 'purchase-order', created._id, {
        po: created.id,
        supplier: created.supplier,
        items: created.items.length,
        totalCost: created.totalCost
    });

    res.status(201).json(created);
}));

/** Status flow: Pending -> Approved -> Received (no skips, no re-plays). */
function assertTransition(order, from, verb) {
    if (!order) throw httpError(404, 'Purchase order was not found.');
    if (order.status !== from) {
        throw httpError(409,
            `"${order.id}" is currently "${order.status}" - a ${from} order is required before it can be ${verb}.`);
    }
}

/** Mongo filter for `:id`, accepting a Mongo _id or the business PO number. */
function idFilter(idParam) {
    const key = decodeURIComponent(idParam).trim();
    if (isValidObjectId(key)) return { _id: key };
    if (BUSINESS_KEY.test(key)) return { id: key };
    return null;
}

/**
 * PUT /:id/approve   (inventory right)
 * Purchasing sign-off. Invoice-free - approval changes nothing financially.
 */
router.put('/:id/approve', asyncHandler(async (req, res) => {
    const filter = idFilter(req.params.id);
    const order = filter ? await PurchaseOrder.findOne(filter) : null;
    assertTransition(order, 'Pending', 'approved yet.');

    order.status = 'Approved';
    order.approvedBy = req.user.username;
    order.approvedAt = new Date();
    await order.save();

    await writeAudit(req, 'APPROVE', 'purchase-order', order._id, {
        po: order.id, supplier: order.supplier, totalCost: order.totalCost
    });

    res.json(order);
}));

/**
 * PUT /:id/receive   (inventory right)
 *
 * Goods confirmed arrived. ONE atomic transaction:
 *   1. payment voucher Invoice booked into Finance (source: 'procurement')
 *   2. order flipped to Received, stamped receivedBy/receivedAt + invoiceId
 *   3. notification to the accounts right holders
 * Booking the goods into warehouse stock stays the Gate Inward module's job.
 */
router.put('/:id/receive', asyncHandler(async (req, res) => {
    const committed = await atomicOrRespond(req, res, async (session) => {
        const filter = idFilter(req.params.id);
        const order = filter ? await PurchaseOrder.findOne(filter).session(session) : null;
        assertTransition(order, 'Approved', 'received yet.');

        // 1. Payment voucher -> Finance, derived from the order (client sends nothing).
        const invoice = new Invoice({
            id: genRef('INV'),
            client: order.supplier,
            amount: order.totalCost,
            desc: `Auto payment voucher for Received PO ${order.id} (${order.items.length} line item(s))`,
            status: 'Pending',
            source: 'procurement',
            sourceId: order.id
        });
        invoice.company = req.user.role === 'SUPERADMIN' ? (order.company || null) : (req.user.company || order.company);
        await invoice.save({ session });

        // 2. Order state (same transaction as the money, so they cannot disagree).
        order.status = 'Received';
        order.receivedBy = req.user.username;
        order.receivedAt = new Date();
        order.invoiceId = invoice.id;
        await order.save({ session });

        // 3. Accounts alert.
        await pushNotification({
            type: 'PAYMENT_PENDING',
            title: `Purchase order payable - ${invoice.id}`,
            message: `PO ${order.id} from ${order.supplier} was received by ${req.user.username}. Payment voucher ${invoice.id} of PKR ${invoice.amount} awaits settlement.`,
            right: 'accounts',
            sourceModule: 'procurement',
            refType: 'invoice',
            refId: invoice.id,
            raisedBy: req.user.username,
            company: invoice.company
        }, session);

        return { order: order.toObject(), invoice: invoice.toObject() };
    }, 'Procurement');

    if (!committed) return;

    await writeAudit(req, 'RECEIVE', 'purchase-order', committed.order._id, {
        po: committed.order.id,
        invoice: committed.invoice.id,
        amount: committed.invoice.amount
    });

    res.json(committed);
}));

module.exports = router;
