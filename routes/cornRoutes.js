/**
 * CORN PROCUREMENT, 2-STAGE QC & WEIGHBRIDGE WORKFLOW  (/api/v1/corn)
 *
 * Starch Division truck lifecycle - one actor per transition, every write
 * re-guarded server-side from the signed JWT:
 *
 *   POST  /tokens                 Sample Man ('corn_sample')   -> Sample1_Pending_Lab
 *   POST  /tokens/bulk-arrival    Gate ('gate')                -> Awaiting_Sample_Collection
 *                                   (fast bulk token: Corn / Patay-Husk / Corn Shells;
 *                                    Sample Man's screen pops up live)
 *   PUT   /tokens/:id/collect-sample Sample Man ('corn_sample') -> Sample1_Pending_Lab
 *                                   (logs the 3kg sample gathered at the gate)
 *   PUT   /tokens/:id/sample1     Lab ('lab_requisition')      -> Passed_For_Gross_Weight | Initial_Rejected
 *   PUT   /tokens/:id/gross-weight Weighbridge/Gate ('gate')   -> Pending_Warehouse_Allocation
 *   PUT   /tokens/:id/allocate    Warehouse ('warehouse')      -> Unloading_In_Progress
 *   PUT   /tokens/:id/hold        Sample Man ('corn_sample')   -> HOLD_PENDING_LAB
 *   PUT   /tokens/:id/hold-resolve Lab ONLY ('lab_requisition' OR 'lab_head')
 *                                 -> Unloading_In_Progress | Partial_Rejected_To_Tare
 *   PUT   /tokens/:id/unloading-complete Warehouse ('warehouse') -> Ready_For_Tare_Weight
 *   PUT   /tokens/:id/tare-weight Weighbridge/Gate ('gate')    -> net + Finance voucher
 *   PUT   /tokens/:id/gate-out    Weighbridge/Gate ('gate')    -> Completed_Gate_Out
 *
 * GET /tokens - the workflow list (any authenticated corn stakeholder).
 */
const express = require('express');

const CornToken = require('../models/CornToken');
const Invoice = require('../models/Invoice');
const WarehouseStorage = require('../models/WarehouseStorage');
const CornLot = require('../models/CornLot');
const SupplierScorecard = require('../models/SupplierScorecard');
const RateAgreement = require('../models/RateAgreement');
const Vendor = require('../models/Vendor');
const { authenticate, requireRight, requireEditRight, hasEditRight, hasRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { asyncHandler, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');
const { dispatchMillAlert } = require('../utils/alerts');
const { syncVendorQuality } = require('../utils/vendorQuality');
const { resolveCornRate, computeCornPayment } = require('./finance');

const router = express.Router();
router.use(authenticate);

// ---------------------------------------------------------------------------
// MOISTURE DEDUCTION & NET PAYABLE WEIGHT ENGINE
//
//   STANDARD  14.0%  - at or below: no deduction
//   MAX       18.0%  - above: mandatory rejection (enforced at Sample 1 and
//                      Sample 2 hold resolution)
//   RATE      0.012  - 1.2% weight deduction per 1% moisture above 14.0%
//
//   excessMoisture          = moisture - 14.0
//   moistureDeductionWeight = netWeight * (excessMoisture * 0.012)
//   finalPayableWeight      = netWeight - moistureDeductionWeight
//
// The effective moisture is the Lab's Sample 2 result when available (it
// supersedes the gate sample), otherwise the Sample 1 result.
// ---------------------------------------------------------------------------
function effectiveMoisture(token) {
    const s2 = token.sample2Hold && token.sample2Hold.moisture;
    if (s2 != null && Number.isFinite(Number(s2))) return Number(s2);
    const s1 = token.sample1Lab && token.sample1Lab.moisture;
    if (s1 != null && Number.isFinite(Number(s1))) return Number(s1);
    return null;
}

function computeMoistureDeduction(netWeight, moisture) {
    if (moisture == null || !(netWeight > 0) || moisture <= CornToken.MOISTURE_LIMITS.STANDARD) {
        return { excessMoisture: 0, deductionKg: 0 };
    }
    const excessMoisture = Number((moisture - CornToken.MOISTURE_LIMITS.STANDARD).toFixed(2));
    const deductionKg = Math.round(netWeight * excessMoisture * CornToken.MOISTURE_LIMITS.RATE * 100) / 100;
    return { excessMoisture, deductionKg };
}

/** Field rules. */
const tokenRules = {
    vehicleNumber: { type: 'string', required: true, maxLength: 40 },
    supplierName: { type: 'string', required: true, maxLength: 120 },
    driverName: { type: 'string', maxLength: 120 },
    driverPhone: { type: 'string', maxLength: 40 },
    notes: { type: 'string', maxLength: 400 }
};

const sample1Rules = {
    moisture: { type: 'number', min: 0, max: 100, required: true },
    mold: { type: 'number', min: 0, max: 100, required: true },
    heated: { type: 'boolean', required: true },
    broken: { type: 'number', min: 0, max: 100, required: true },
    decision: { type: 'string', required: true, enum: ['Passed', 'Rejected'] }
};

const weightRules = { weight: { type: 'number', required: true, min: 0, max: 1e7 } };
const allocateRules = {
    location: { type: 'string', required: true, enum: CornToken.UNLOADING_SPOTS },
    stackNumber: { type: 'string', maxLength: 40 }
};
const holdRules = { holdReason: { type: 'string', required: true, maxLength: 400 } };
const resolveRules = {
    resolution: { type: 'string', required: true, enum: ['Approved_Continue', 'Rejected_Stop'] },
    moisture: { type: 'number', min: 0, max: 100 }
};

/**
 * HOLD RESOLUTION SECURITY GUARD - ONLY the Lab Assistant (rehan) and the Lab
 * Head (nadeem.tahir) may resolve a held token, i.e. anyone holding the
 * 'lab_requisition' OR 'lab_head' EDIT right (SUPERADMIN included).
 */
function requireHoldResolver(req, res, next) {
    const granted = hasEditRight(req.user, 'lab_requisition') || hasEditRight(req.user, 'lab_head');
    if (!granted) {
        return res.status(403).json({ message: 'Forbidden: only the Lab (Assistant or Head) may approve or reject a unloading hold.' });
    }
    return next();
}

/**
 * LAB AUTHORITY GUARD (Sample 1 decisions) - the SAME two identities: the
 * Lab Assistant ('lab_requisition', rehan) and the Lab Head ('lab_head',
 * nadeem.tahir). The Lab Head has FULL override authority on every incoming
 * corn token; the Warehouse, Store and Finance never pass this guard.
 */
function requireLabAuthority(req, res, next) {
    const granted = hasEditRight(req.user, 'lab_requisition') || hasEditRight(req.user, 'lab_head');
    if (!granted) {
        return res.status(403).json({ message: 'Forbidden: only the Lab Assistant or the Lab Head may decide corn Sample 1 results.' });
    }
    return next();
}

/**
 * CORN TOKEN LOGGER GUARD - the Sample Man ('corn_sample') OR the Gatekeeper
 * ('gate') may log an incoming corn vehicle + 3kg Sample 1 at the gate, so the
 * Lab queue fills no matter which of the two is standing there.
 */
function requireCornLogger(req, res, next) {
    const granted = hasEditRight(req.user, 'corn_sample') || hasEditRight(req.user, 'gate');
    if (!granted) {
        return res.status(403).json({ message: 'Forbidden: only the Sample Man or the Gatekeeper may log a corn vehicle.' });
    }
    return next();
}

/** 'Lab Head' / 'Lab Assistant' label for the approvedBy stamp. */
function labRoleLabel(user) {
    return hasEditRight(user, 'lab_head') ? 'Lab Head' : 'Lab Assistant';
}

/** The corn workflow list - every stakeholder reads the same live state. */
router.get('/tokens', asyncHandler(async (req, res) => {
    const query = scopeFilter(req);
    if (req.query.status) query.status = String(req.query.status);
    res.json({ data: await CornToken.find(query).sort({ createdAt: -1 }).lean() });
}));

/**
 * LIVE STORAGE GAUGES - every storage unit with its strict cap, committed
 * stock and in-flight reservations. Read-only, any corn stakeholder.
 */
router.get('/storage', asyncHandler(async (req, res) => {
    const units = await WarehouseStorage.find(scopeFilter(req)).sort({ location: 1 }).lean();
    res.json({ data: units });
}));

// ---------------------------------------------------------------------------
// SUPPLIER RATE AGREEMENTS (3-Way Match leg 1 - Procurement / Rate)
// Rate per Maund (40 kg) or Ton (1000 kg), set by Procurement (adeel) or Admin.
// ---------------------------------------------------------------------------

/** Who may set a supplier rate: SUPERADMIN or Procurement ('procurement'). */
function requireRateManager(req, res, next) {
    const allowed = req.user.role === 'SUPERADMIN' || hasEditRight(req.user, 'procurement');
    if (!allowed) {
        return res.status(403).json({ message: 'Forbidden: only Procurement or the Admin may set supplier rate agreements.' });
    }
    return next();
}

router.get('/rate-agreements', asyncHandler(async (req, res) => {
    const rows = await RateAgreement.find(scopeFilter(req)).sort({ supplierName: 1 }).lean();
    res.json({ data: rows });
}));

router.put('/rate-agreements/:supplierName', requireRateManager, asyncHandler(async (req, res) => {
    const supplierName = decodeURIComponent(req.params.supplierName).trim();
    if (!supplierName) return res.status(400).json({ message: 'supplierName is required.' });
    const unit = String(req.body.unit || 'Maund');
    const ratePerUnit = Number(req.body.ratePerUnit);
    if (!RateAgreement.UNITS.includes(unit)) {
        return res.status(400).json({ message: `unit must be one of ${RateAgreement.UNITS.join(' | ')}.` });
    }
    if (!Number.isFinite(ratePerUnit) || ratePerUnit < 0) {
        return res.status(400).json({ message: 'ratePerUnit must be a non-negative number (PKR).' });
    }

    // eslint-disable-next-line no-await-in-loop
    const agreement = await RateAgreement.findOneAndUpdate(
        { supplierName: new RegExp(`^${supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        { $set: { unit, ratePerUnit, setBy: req.user.username, setAt: new Date() }, $setOnInsert: { supplierName } },
        { upsert: true, returnDocument: 'after', runValidators: true }
    );

    await writeAudit(req, 'RATE_AGREEMENT_SET', 'rate-agreement', supplierName, { unit, ratePerUnit });
    res.json(agreement);
}));

// ---------------------------------------------------------------------------
// SUPPLIER QUALITY SCORECARD & RISK RATING
//
// Metrics are computed LIVE from every CornToken of the supplier:
//   totalTrucks, sample1Rejections, sample2Holds, sample2HoldRejections,
//   avgMoisture -> Quality Score 0-100:
//     score = 100 x (accepted trucks / total trucks)
//             - moisture penalty (max 15 pts when avg moisture > 14%)
// Status rules:
//   rejected >= 3 and still 'Preferred'          -> auto 'High_Risk_Warning'
//   auto warning and rejected drops below 3      -> auto back to 'Preferred'
//   'Blacklisted' is manual (Admin / Lab Head)   -> never auto-reverted
// ---------------------------------------------------------------------------

/** Who may set a supplier's risk status: SUPERADMIN or the Lab Head. */
function requireStatusManager(req, res, next) {
    const allowed = req.user.role === 'SUPERADMIN' || hasEditRight(req.user, 'lab_head');
    if (!allowed) {
        return res.status(403).json({ message: 'Forbidden: only the Admin or the Lab Head may change a supplier risk status.' });
    }
    return next();
}

router.get('/supplier-scorecard', asyncHandler(async (req, res) => {
    const rows = await CornToken.aggregate([
        { $match: scopeFilter(req) },
        { $group: {
            _id: '$supplierName',
            totalTrucks: { $sum: 1 },
            sample1Rejections: { $sum: { $cond: [{ $eq: ['$sample1Lab.result', 'Rejected'] }, 1, 0] } },
            sample2Holds: { $sum: { $cond: [{ $or: [{ $eq: ['$sample2Hold.isHeld', true] }, { $ne: ['$sample2Hold.resolution', ''] }] }, 1, 0] } },
            sample2HoldRejections: { $sum: { $cond: [{ $eq: ['$sample2Hold.resolution', 'Rejected_Stop'] }, 1, 0] } },
            moistureSum: { $sum: { $cond: [{ $ne: ['$sample1Lab.moisture', null] }, '$sample1Lab.moisture', 0] } },
            moistureCount: { $sum: { $cond: [{ $ne: ['$sample1Lab.moisture', null] }, 1, 0] } }
        } },
        { $match: { totalTrucks: { $gt: 0 } } }
    ]);

    const data = [];
    for (const row of rows) {
        const supplierName = row._id;
        const rejected = (row.sample1Rejections || 0) + (row.sample2HoldRejections || 0);
        const accepted = Math.max(0, row.totalTrucks - rejected);
        let score = row.totalTrucks > 0 ? (accepted / row.totalTrucks) * 100 : 0;
        const avgMoisture = row.moistureCount > 0 ? Math.round((row.moistureSum / row.moistureCount) * 10) / 10 : null;
        if (avgMoisture != null && avgMoisture > 14) {
            score -= Math.min(15, (avgMoisture - 14) * 2.5);
        }
        score = Math.max(0, Math.min(100, Math.round(score)));

        // Persisted risk status with the auto-flag / auto-revert rules.
        // eslint-disable-next-line no-await-in-loop
        let sc = await SupplierScorecard.findOneAndUpdate(
            { supplierName },
            { $setOnInsert: { supplierName } },
            { upsert: true, new: true }
        );
        if (sc.status === 'Preferred' && rejected >= SupplierScorecard.AUTO_FLAG_REJECTIONS) {
            sc.status = 'High_Risk_Warning';
            sc.statusBy = 'auto';
            sc.statusAt = new Date();
            sc.autoFlagged = true;
            await sc.save();
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `HIGH RISK WARNING - supplier ${supplierName}`,
                message: `${rejected} cumulative rejections (Sample 1: ${row.sample1Rejections}, Sample 2 hold rejections: ${row.sample2HoldRejections}) across ${row.totalTrucks} trucks. Supplier auto-flagged High_Risk_Warning - Lab Head or Admin may blacklist.`,
                right: 'procurement',
                sourceModule: 'corn',
                refType: 'supplier-scorecard',
                refId: supplierName,
                raisedBy: 'system',
                company: req.user.role === 'SUPERADMIN' ? null : req.user.company
            });
            await pushNotification({
                type: 'MATERIAL_REQUEST',
                title: `HIGH RISK WARNING - supplier ${supplierName}`,
                message: `${rejected} cumulative rejections across ${row.totalTrucks} trucks. Supplier auto-flagged High_Risk_Warning - decide on blacklisting.`,
                right: 'lab_head',
                sourceModule: 'corn',
                refType: 'supplier-scorecard',
                refId: supplierName,
                raisedBy: 'system',
                company: req.user.role === 'SUPERADMIN' ? null : req.user.company
            });
        } else if (sc.status === 'High_Risk_Warning' && sc.autoFlagged && rejected < SupplierScorecard.AUTO_FLAG_REJECTIONS) {
            sc.status = 'Preferred';
            sc.statusBy = 'auto';
            sc.statusAt = new Date();
            sc.autoFlagged = false;
            await sc.save();
        }

        data.push({
            supplierName,
            totalTrucks: row.totalTrucks,
            sample1Rejections: row.sample1Rejections || 0,
            sample2Holds: row.sample2Holds || 0,
            sample2HoldRejections: row.sample2HoldRejections || 0,
            rejected,
            rejectionRate: Math.round((rejected / row.totalTrucks) * 100),
            avgMoisture,
            score,
            status: sc.status,
            statusBy: sc.statusBy,
            statusAt: sc.statusAt
        });
    }

    data.sort((a, b) => b.score - a.score || a.supplierName.localeCompare(b.supplierName));
    res.json({ data });
}));

/**
 * Toggle a supplier's risk status ('Blacklisted' <-> 'Preferred').
 * ONLY the Admin (SUPERADMIN) or the Lab Head may do this.
 */
router.put('/suppliers/:name/status', requireStatusManager, asyncHandler(async (req, res) => {
    const supplierName = decodeURIComponent(req.params.name).trim();
    const status = String(req.body.status || '');
    if (!['Blacklisted', 'Preferred'].includes(status)) {
        return res.status(400).json({ message: 'status must be "Blacklisted" or "Preferred".' });
    }

    let sc = await SupplierScorecard.findOne({ supplierName: new RegExp(`^${supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
    if (!sc) {
        sc = await SupplierScorecard.create({ supplierName });
    }
    sc.status = status;
    sc.statusBy = req.user.username;
    sc.statusAt = new Date();
    sc.autoFlagged = false;
    await sc.save();

    // Sample Man + Procurement must know immediately.
    for (const right of ['corn_sample', 'procurement']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Supplier ${supplierName} is now ${status.toUpperCase()}`,
            message: status === 'Blacklisted'
                ? `${req.user.username} BLACKLISTED supplier ${supplierName}. No new gate tokens will be accepted for this supplier until restored.`
                : `${req.user.username} restored supplier ${supplierName} to Preferred - gate tokens are accepted again.`,
            right,
            sourceModule: 'corn',
            refType: 'supplier-scorecard',
            refId: supplierName,
            raisedBy: req.user.username,
            company: req.user.role === 'SUPERADMIN' ? null : req.user.company
        });
    }

    await writeAudit(req, status === 'Blacklisted' ? 'SUPPLIER_BLACKLIST' : 'SUPPLIER_RESTORE', 'supplier-scorecard', supplierName, { status });
    res.json({ supplierName: sc.supplierName, status: sc.status, statusBy: sc.statusBy, statusAt: sc.statusAt });
}));

/**
 * COLLISION-SAFE TOKEN NUMBER GENERATOR.
 *
 * Two coexisting formats: the legacy 'TKN-1001' plaintext sequence and the
 * modern 'TKN-YYYY-NNN' yearly sequence (e.g. TKN-2026-001, reset per year).
 * The modern one embeds the year prefix, so no generated number can ever
 * collide with either format (the old generator could reuse TKN-1001 once a
 * modern token existed - that duplicate would trip the unique index).
 */
async function nextTokenNumber() {
    const year = new Date().getFullYear();
    // Highest sequence minted this year (TKN-2026-### format).
    // eslint-disable-next-line no-await-in-loop
    const lastOfYear = await CornToken.findOne({ tokenNumber: new RegExp(`^TKN-${year}-(\\d+)$`) })
        .sort({ tokenNumber: -1 }).lean();
    let seq = 1;
    if (lastOfYear) {
        const parsed = parseInt(lastOfYear.tokenNumber.split('-').pop(), 10);
        if (Number.isFinite(parsed)) seq = parsed + 1;
    }
    return `TKN-${year}-${String(seq).padStart(3, '0')}`;
}

/**
 * STEP A - Sample Man logs an incoming truck, records the 3kg Sample 1 and
 * generates the weighbridge token (TKN-####). Status: Sample1_Pending_Lab.
 */
router.post('/tokens', requireCornLogger, validate(tokenRules), asyncHandler(async (req, res) => {
    const supplierName = String(req.body.supplierName || '').trim();

    // BLACKLIST GUARD - a blacklisted supplier's trucks never get a token.
    // The Approved Vendor Master (Procurement) is checked alongside the legacy
    // corn scorecard, so a Head-of-Procurement blacklist also blocks the gate.
    // eslint-disable-next-line no-await-in-loop
    const banned = await SupplierScorecard.findOne({
        supplierName: new RegExp(`^${supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
    });
    if (banned && banned.status === 'Blacklisted') {
        return res.status(403).json({
            message: `Supplier "${supplierName}" is BLACKLISTED - gate token generation is blocked. Contact the Lab Head or Admin to restore the supplier.`,
            supplierStatus: 'Blacklisted'
        });
    }
    // eslint-disable-next-line no-await-in-loop
    const bannedVendor = supplierName ? await Vendor.findOne({
        name: new RegExp(`^${supplierName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
        status: 'Blacklisted'
    }).lean() : null;
    if (bannedVendor) {
        return res.status(403).json({
            message: `Vendor "${bannedVendor.name}" (${bannedVendor.vendorCode}) is BLACKLISTED by Procurement - gate token generation is blocked.`,
            supplierStatus: 'Blacklisted'
        });
    }

    // Auto-generated sequential token number e.g. TKN-2026-001.
    const tokenNumber = await nextTokenNumber();

    const created = await new CornToken(applyScope({
        tokenNumber,
        materialCategory: CornToken.MATERIAL_CATEGORIES.includes(req.body.materialCategory)
            ? req.body.materialCategory : 'Corn (Raw Material)',
        vehicleNumber: String(req.body.vehicleNumber || '').trim(),
        supplierName: String(req.body.supplierName || '').trim(),
        driverName: String(req.body.driverName || '').trim(),
        driverPhone: String(req.body.driverPhone || '').trim(),
        notes: String(req.body.notes || '').trim(),
        status: 'Sample1_Pending_Lab',
        // The Sample Man logs the truck AND takes Sample 1 in this step.
        sampleCollectedBy: req.user.username,
        sampleCollectedAt: new Date(),
        sample1CollectedBy: req.user.username,
        sample1CollectedAt: new Date()
    }, req)).save();

    // Lab is told a corn sample is waiting for its Sample 1 test.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Corn sample awaiting test - ${created.tokenNumber}`,
        message: `${req.user.username} logged truck ${created.vehicleNumber} (${created.supplierName}) and took the 3kg Sample 1. Test moisture / mold / heated / broken in the Corn Lab panel.`,
        right: 'lab_requisition',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: created.tokenNumber,
        raisedBy: req.user.username,
        company: created.company
    });

    await writeAudit(req, 'CREATE', 'corn-token', created.tokenNumber, { vehicle: created.vehicleNumber, supplier: created.supplierName });
    res.status(201).json(created);
}));

/**
 * GATEKEEPER BULK ARRIVAL TOKEN (Corn / Patay-Husk / Corn Shells) - the fast
 * 4-field entry: the gate only knows the vehicle, driver and material kind;
 * the sample is NOT taken yet. Status: Awaiting_Sample_Collection.
 *
 * The Sample Man's screen pops up live (his bell + poll) and his
 * "Vehicles Waiting at Gate for Sample" queue lists it until he logs the
 * 3kg sample (PUT /tokens/:id/collect-sample -> Sample1_Pending_Lab).
 */
const bulkArrivalRules = {
    materialCategory: { type: 'string', required: true, maxLength: 40, enum: CornToken.MATERIAL_CATEGORIES },
    vehicleNumber: { type: 'string', required: true, maxLength: 40 },
    driverName: { type: 'string', required: true, maxLength: 120 },
    supplierName: { type: 'string', maxLength: 120 }
};

router.post('/tokens/bulk-arrival', requireRight('gate'), validate(bulkArrivalRules), asyncHandler(async (req, res) => {
    // BLACKLIST GUARD (Approved Vendor Master): a blacklisted vendor's trucks
    // never enter the plant, even through the fast bulk-arrival token.
    const arrivalSupplier = String(req.validated.supplierName || '').trim();
    if (arrivalSupplier) {
        const bannedVendor = await Vendor.findOne({
            name: new RegExp(`^${arrivalSupplier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
            status: 'Blacklisted'
        }).lean();
        if (bannedVendor) {
            return res.status(403).json({
                message: `Vendor "${bannedVendor.name}" (${bannedVendor.vendorCode}) is BLACKLISTED by Procurement - gate token generation is blocked.`,
                supplierStatus: 'Blacklisted'
            });
        }
    }

    const tokenNumber = await nextTokenNumber();

    const created = await new CornToken(applyScope({
        tokenNumber,
        materialCategory: req.validated.materialCategory,
        vehicleNumber: String(req.validated.vehicleNumber || '').trim(),
        supplierName: (String(req.validated.supplierName || '').trim() || 'Not Provided'),
        driverName: String(req.validated.driverName || '').trim(),
        notes: `Bulk arrival logged by gate (${req.user.username}) - awaiting 3kg sample.`,
        status: 'Awaiting_Sample_Collection'
    }, req)).save();

    // LIVE POPUP on the Sample Man's screen (bell toast via the notification
    // poll + the dedicated banner poll in his dashboard). Targeted
    // SPECIFICALLY at the 'corn_sample' right holder with the
    // GATE_BULK_ARRIVAL type - the one alert type the Sample Man's bell
    // carries (see notificationRoutes feedFilter corn-only isolation).
    await pushNotification({
        type: 'GATE_BULK_ARRIVAL',
        title: `NEW GATE ARRIVAL: Token #${created.tokenNumber}`,
        message: `NEW GATE ARRIVAL: Token #${created.tokenNumber} - ${created.materialCategory || 'Corn (Raw Material)'} - Vehicle ${created.vehicleNumber} - Driver ${created.driverName || 'n/a'}. Proceed to Gate to collect sample.`,
        right: 'corn_sample',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: created.tokenNumber,
        raisedBy: req.user.username,
        company: created.company
    });

    await writeAudit(req, 'BULK_ARRIVAL_TOKEN', 'corn-token', created.tokenNumber, {
        materialCategory: created.materialCategory, vehicle: created.vehicleNumber, driver: created.driverName
    });
    res.status(201).json(created);
}));

/**
 * SAMPLE COLLECTION - the Sample Man logs the 3kg sample gathered at the gate
 * for a bulk token. The token moves to 'Sample1_Pending_Lab', which drops it
 * straight into rehan / nadeem.tahir's Lab Testing queue.
 */
router.put('/tokens/:id/collect-sample', requireEditRight('corn_sample'), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Awaiting_Sample_Collection') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only Awaiting_Sample_Collection tokens need the 3kg sample logged.` });
    }

    token.status = 'Sample1_Pending_Lab';
    token.sampleCollectedBy = req.user.username;
    token.sampleCollectedAt = new Date();
    // Multi-sampler accountability: the exact sample man + timestamp.
    token.sample1CollectedBy = req.user.username;
    token.sample1CollectedAt = new Date();
    token.notes = `3kg sample logged by ${req.user.username} - sent to Lab.`;
    await token.save();

    // The Lab Testing queue (rehan + nadeem.tahir) is told immediately.
    for (const right of ['lab_requisition', 'lab_head']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Sample collected - token ${token.tokenNumber} awaiting test`,
            message: `${req.user.username} logged the 3kg ${token.materialCategory} sample for truck ${token.vehicleNumber} (driver ${token.driverName || 'n/a'}). Test moisture / mold / heated / broken in the Corn Lab panel.`,
            right,
            sourceModule: 'corn',
            refType: 'corn-token',
            refId: token.tokenNumber,
            raisedBy: req.user.username,
            company: token.company
        });
    }

    await writeAudit(req, 'COLLECT_SAMPLE', 'corn-token', token.tokenNumber, { by: req.user.username, category: token.materialCategory });
    res.json(token);
}));

/**
 * STEP B - Lab tests Sample 1 (Lab Assistant rehan OR Lab Head nadeem.tahir -
 * the Head has FULL override authority). Approve -> Passed_For_Gross_Weight
 * (the Weighbridge records the GROSS weight); Reject -> Initial_Rejected
 * (truck never enters, goes straight to Gate Out).
 *
 * Every decision records approvedBy: req.user.username (+ approvedByRole so
 * the Gate and Lab dashboards can badge "Approved by Lab Head (nadeem.tahir)").
 */
router.put('/tokens/:id/sample1', requireLabAuthority, validate(sample1Rules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Sample1_Pending_Lab') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only Sample1_Pending_Lab tokens can be tested.` });
    }

    const decision = req.body.decision === 'Rejected' ? 'Rejected' : 'Passed';
    // MANDATORY REJECTION GUARD - moisture above the 18.0% reject limit can
    // never be approved, no matter what the lab clicks.
    const moisture = Number(req.body.moisture);
    if (decision === 'Passed' && moisture > CornToken.MOISTURE_LIMITS.MAX_REJECT) {
        return res.status(400).json({
            message: `Moisture ${moisture}% exceeds the ${CornToken.MOISTURE_LIMITS.MAX_REJECT}% reject limit - approval is not allowed. Mark this token Rejected.`
        });
    }

    const approverRole = labRoleLabel(req.user);   // 'Lab Head' | 'Lab Assistant'
    token.sample1Lab = {
        moisture: Number(req.body.moisture),
        mold: Number(req.body.mold),
        heated: !!req.body.heated,
        broken: Number(req.body.broken),
        testedBy: req.user.username,
        testedAt: new Date(),
        result: decision,
        approvedBy: req.user.username,
        approvedByRole: hasEditRight(req.user, 'lab_head') ? 'lab_head' : 'lab_requisition'
    };
    token.status = decision === 'Passed' ? 'Passed_For_Gross_Weight' : 'Initial_Rejected';
    await token.save();

    // Real-time fan-out: Weighbridge/Gate, Sample Man and BOTH lab identities
    // are told immediately who decided the token (live toaster via the bell).
    const decisionAlert = {
        type: 'MATERIAL_REQUEST',
        title: decision === 'Passed'
            ? `Token ${token.tokenNumber} PASSED - approved by ${approverRole} (${req.user.username})`
            : `Token ${token.tokenNumber} REJECTED by ${approverRole} (${req.user.username})`,
        message: decision === 'Passed'
            ? `${req.user.username} (${approverRole}) approved Sample 1 for truck ${token.vehicleNumber} (${token.supplierName}): moisture ${token.sample1Lab.moisture}%, mold ${token.sample1Lab.mold}%, heated ${token.sample1Lab.heated ? 'YES' : 'no'}, broken ${token.sample1Lab.broken}%. Record the GROSS weight on the weighbridge.`
            : `${req.user.username} (${approverRole}) REJECTED Sample 1 for truck ${token.vehicleNumber} (${token.supplierName}): moisture ${token.sample1Lab.moisture}%, mold ${token.sample1Lab.mold}%. The truck is turned away at the gate.`,
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    };
    for (const right of ['gate', 'corn_sample', 'lab_requisition', 'lab_head']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({ ...decisionAlert, right }, null);
    }

    await writeAudit(req, decision === 'Passed' ? 'SAMPLE1_PASS' : 'SAMPLE1_REJECT', 'corn-token', token.tokenNumber, {
        moisture: token.sample1Lab.moisture, mold: token.sample1Lab.mold, broken: token.sample1Lab.broken, heated: token.sample1Lab.heated,
        approvedBy: token.sample1Lab.approvedBy, approvedByRole: token.sample1Lab.approvedByRole
    });

    // Automated Alert Engine: Lab Sample 1 rejection -> WhatsApp/Email dispatch.
    if (decision === 'Rejected') {
        try {
            await dispatchMillAlert({
                triggerEvent: 'Lab_Sample_Rejected',
                recipientRole: 'procHead',
                recipientName: 'Procurement Head',
                messageBody: `Lab Sample 1 REJECTED for truck ${token.vehicleNumber} (${token.supplierName}): moisture ${token.sample1Lab.moisture}%, mold ${token.sample1Lab.mold}%, heated ${token.sample1Lab.heated ? 'YES' : 'no'}, broken ${token.sample1Lab.broken}%. Vendor ${token.supplierName} - immediate gate-out advised.`,
                referenceDoc: token.tokenNumber,
                meta: { vehicleNumber: token.vehicleNumber, supplierName: token.supplierName, moisture: token.sample1Lab.moisture, mold: token.sample1Lab.mold, truckId: token.tokenNumber }
            });
        } catch (alertError) {
            console.warn('[ALERT] Lab rejection dispatch failed:', alertError.message);
        }
    }

    // BRIDGE: a Sample 1 rejection immediately re-syncs the linked vendor's
    // rejection count / quality score in the Procurement Vendor Master and
    // alerts the Head of Procurement once the vendor reaches 3 rejections.
    if (decision === 'Rejected') {
        try {
            await syncVendorQuality({ triggeredBy: req.user.username, reason: 'Lab Sample 1 rejection' });
        } catch (syncError) {
            console.warn('[VENDOR SYNC] Sample 1 rejection sync failed:', syncError.message);
        }
    }

    res.json(token);
}));

/**
 * STEP C1 - Weighbridge (Gate) records the GROSS weight. The truck then goes
 * to the Warehouse Manager for an unloading spot.
 */
router.put('/tokens/:id/gross-weight', requireRight('gate'), validate(weightRules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Passed_For_Gross_Weight') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only Passed_For_Gross_Weight tokens can be weighed (gross).` });
    }

    token.weights.grossWeight = Number(req.body.weight);
    token.weights.grossWeightBy = req.user.username;
    token.weights.grossWeightAt = new Date();
    token.status = 'Pending_Warehouse_Allocation';
    await token.save();

    // Warehouse Manager: allocate an unloading spot.
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Token ${token.tokenNumber} needs unloading spot`,
        message: `Gross weight ${token.weights.grossWeight} kg recorded by ${req.user.username} for truck ${token.vehicleNumber} (${token.supplierName}). Allocate Silo 1 / Silo 2 / Platform / Stacks and start unloading.`,
        right: 'warehouse',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    });

    await writeAudit(req, 'GROSS_WEIGHT', 'corn-token', token.tokenNumber, { grossWeight: token.weights.grossWeight });
    res.json(token);
}));

/**
 * STEP D - Warehouse Manager selects the unloading spot (Silo 1 / Silo 2 /
 * Platform / Stacks + Stack #) and starts unloading.
 */
router.put('/tokens/:id/allocate', requireRight('warehouse'), validate(allocateRules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Pending_Warehouse_Allocation') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only Pending_Warehouse_Allocation tokens can be allocated.` });
    }

    const location = String(req.body.location || '');
    const stackNumber = String(req.body.stackNumber || '').trim();
    if (location === 'Stacks' && !stackNumber) {
        return res.status(400).json({ message: 'A stack number is required when unloading onto Stacks.' });
    }

    // ------------------------------------------------------------------
    // OVER-FILLING PREVENTION - strict capacity check against the storage
    // unit BEFORE the truck is committed. Stacks are dynamic (a new stack
    // self-creates with its own 1,000-Ton cap on first use).
    // ------------------------------------------------------------------
    const gross = Number(token.weights.grossWeight);
    if (!(gross > 0)) {
        return res.status(409).json({ message: 'No gross weight recorded for this token - weigh the truck before allocating a spot.' });
    }
    const unitName = location === 'Stacks' ? `Stack-${stackNumber}` : location;
    const unitType = location === 'Stacks' ? 'Stack' : (location === 'Platform' ? 'Platform' : 'Silo');
    const maxCapacityKg = unitType === 'Silo' ? WarehouseStorage.SILO_MAX_KG
        : unitType === 'Platform' ? WarehouseStorage.PLATFORM_MAX_KG
        : WarehouseStorage.STACK_MAX_KG;

    // eslint-disable-next-line no-await-in-loop
    let unit = await WarehouseStorage.findOneAndUpdate(
        { location: unitName },
        { $setOnInsert: { location: unitName, unitType, maxCapacityKg, currentStockKg: 0, reservedKg: 0 } },
        { upsert: true, new: true }
    );
    const occupiedKg = Number(unit.currentStockKg || 0) + Number(unit.reservedKg || 0);
    if (occupiedKg + gross > unit.maxCapacityKg) {
        return res.status(409).json({
            message: `Capacity Exceeded! Select another Silo or Stack. ${unitName} already holds ${occupiedKg} kg of ${unit.maxCapacityKg} kg (${(occupiedKg / 1000).toLocaleString()} / ${(unit.maxCapacityKg / 1000).toLocaleString()} Tons) - this truck's ${gross} kg would overflow the limit.`,
            storage: { location: unitName, occupiedKg, maxCapacityKg, truckKg: gross }
        });
    }
    // Reserve the truck's gross weight so concurrent allocations cannot
    // double-book the same unit before tare.
    // eslint-disable-next-line no-await-in-loop
    await WarehouseStorage.updateOne({ _id: unit._id }, { $inc: { reservedKg: gross } });

    token.warehouseAllocation = { location, stackNumber, storageUnit: unitName, allocatedBy: req.user.username, allocatedAt: new Date() };
    token.status = 'Unloading_In_Progress';
    await token.save();

    // Sample Man + Lab watch the unloading (Sample 2 checkpoint is theirs).
    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Token ${token.tokenNumber} unloading started`,
        message: `${req.user.username} allocated ${location}${stackNumber ? ` (Stack ${stackNumber})` : ''} [${unitName}] for truck ${token.vehicleNumber} - ${gross} kg reserved against capacity. Unloading is in progress - monitor with Sample 2 and HOLD/STOP if the material fails.`,
        right: 'corn_sample',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    });

    await writeAudit(req, 'ALLOCATE', 'corn-token', token.tokenNumber, { location, stackNumber });
    res.json(token);
}));

/**
 * STEP E - Sample Man triggers the 2nd-stage HOLD / STOP UNLOADING. Only
 * allowed while material is physically being unloaded.
 */
router.put('/tokens/:id/hold', requireEditRight('corn_sample'), validate(holdRules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Unloading_In_Progress') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - a hold can only be triggered while Unloading_In_Progress.` });
    }

    token.sample2Hold = {
        isHeld: true,
        holdReason: String(req.body.holdReason || '').trim(),
        heldBy: req.user.username,
        heldAt: new Date(),
        resolvedBy: '',
        resolvedAt: null,
        resolution: ''
    };
    // MULTI-SAMPLER: the sample man logging the 2nd/unloading sample is
    // stamped, and the STOP is mirrored top-level for the live tracker board.
    token.sample2CollectedBy = req.user.username;
    token.sample2CollectedAt = new Date();
    token.holdReason = String(req.body.holdReason || '').trim();
    token.heldBy = `${req.user.username} (Sample Man)`;
    token.status = 'HOLD_PENDING_LAB';
    await token.save();

    // PROMINENT ALERT: Sample Man, Lab Assistant, Lab Head, Warehouse, Gate.
    const holdAlert = {
        type: 'CORN_HOLD',
        title: `UNLOADING HOLD - token ${token.tokenNumber}`,
        message: `${req.user.username} issued HOLD/STOP UNLOADING on truck ${token.vehicleNumber} (${token.supplierName}). Reason: ${token.sample2Hold.holdReason}. Lab must Approve & Continue or Reject & Stop.`,
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    };
    for (const right of ['corn_sample', 'lab_requisition', 'lab_head', 'warehouse', 'gate']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({ ...holdAlert, right }, null);
    }

    await writeAudit(req, 'CORN_HOLD', 'corn-token', token.tokenNumber, { reason: token.sample2Hold.holdReason });
    res.json(token);
}));

/**
 * STEP F - Hold resolution (LAB ONLY: rehan / nadeem.tahir).
 *   Approved_Continue -> back to Unloading_In_Progress
 *   Rejected_Stop     -> Partial_Rejected_To_Tare (partially unloaded truck is
 *                        re-weighed for the exact net weight before Gate Out)
 */
router.put('/tokens/:id/hold-resolve', requireHoldResolver, validate(resolveRules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'HOLD_PENDING_LAB') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only HOLD_PENDING_LAB tokens can be resolved.` });
    }

    const resolution = req.body.resolution === 'Rejected_Stop' ? 'Rejected_Stop' : 'Approved_Continue';
    const approverRole = labRoleLabel(req.user);   // 'Lab Head' | 'Lab Assistant'

    // SAMPLE 2 MOISTURE (optional, entered by the Lab during its hold
    // inspection) - supersedes the Sample 1 moisture for the deduction engine
    // and enforces the mandatory rejection limit.
    const sample2Moisture = req.body.moisture != null && req.body.moisture !== '' ? Number(req.body.moisture) : null;
    if (sample2Moisture != null) {
        if (!Number.isFinite(sample2Moisture) || sample2Moisture < 0 || sample2Moisture > 100) {
            return res.status(400).json({ message: 'Sample 2 moisture must be a number between 0 and 100.' });
        }
        if (resolution === 'Approved_Continue' && sample2Moisture > CornToken.MOISTURE_LIMITS.MAX_REJECT) {
            return res.status(400).json({
                message: `Sample 2 moisture ${sample2Moisture}% exceeds the ${CornToken.MOISTURE_LIMITS.MAX_REJECT}% reject limit - Approve & Continue is not allowed. Reject & Stop the unloading.`
            });
        }
    }

    token.sample2Hold.isHeld = false;
    if (sample2Moisture != null) token.sample2Hold.moisture = sample2Moisture;
    token.sample2Hold.resolvedBy = req.user.username;
    token.sample2Hold.resolvedAt = new Date();
    token.sample2Hold.resolution = resolution;
    token.sample2Hold.approvedBy = req.user.username;
    token.sample2Hold.approvedByRole = hasEditRight(req.user, 'lab_head') ? 'lab_head' : 'lab_requisition';
    token.status = resolution === 'Approved_Continue' ? 'Unloading_In_Progress' : 'Partial_Rejected_To_Tare';
    // STOP TRANSPARENCY: a lab Reject & Stop becomes the final "who stopped
    // it" record (role-tagged), while the original reason is preserved.
    if (resolution === 'Rejected_Stop') {
        token.heldBy = `${req.user.username} (${hasEditRight(req.user, 'lab_head') ? 'Lab Head' : 'Lab'})`;
        const moisturePart = sample2Moisture != null ? ` Sample 2 moisture ${sample2Moisture}%.` : '';
        token.holdReason = `${token.sample2Hold.holdReason || 'Sample 2 hold'} | Lab: Reject & Stop.${moisturePart}`.trim();
    }
    await token.save();

    // Tell the Sample Man + Warehouse + Gate + the Lab what was decided, with
    // the approver identity so their dashboards badge "Approved by Lab Head".
    const moistureNote = sample2Moisture != null ? ` Sample 2 moisture: ${sample2Moisture}%.` : '';
    const resolveAlert = {
        type: 'CORN_HOLD',
        title: `Hold ${resolution === 'Approved_Continue' ? 'APPROVED - continue' : 'REJECTED - stop'} - token ${token.tokenNumber} (by ${approverRole} ${req.user.username})`,
        message: `${req.user.username} (${approverRole}) resolved the hold on truck ${token.vehicleNumber}: ${resolution === 'Approved_Continue' ? 'unloading CONTINUES' : 'unloading STOPPED - proceed to tare weight for exact net'}.${moistureNote}`,
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    };
    for (const right of ['corn_sample', 'lab_requisition', 'lab_head', 'warehouse', 'gate']) {
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({ ...resolveAlert, right }, null);
    }

    await writeAudit(req, 'CORN_HOLD_RESOLVE', 'corn-token', token.tokenNumber, {
        resolution,
        approvedBy: token.sample2Hold.approvedBy,
        approvedByRole: token.sample2Hold.approvedByRole
    });

    // BRIDGE: a Sample 2 hold rejection updates the linked vendor's rejection
    // count / quality score immediately and alerts the Head of Procurement once
    // the vendor reaches 3 rejections.
    if (resolution === 'Rejected_Stop') {
        try {
            await syncVendorQuality({ triggeredBy: req.user.username, reason: 'Lab Sample 2 hold rejection' });
        } catch (syncError) {
            console.warn('[VENDOR SYNC] Sample 2 rejection sync failed:', syncError.message);
        }
    }

    res.json(token);
}));

/** Warehouse finishes unloading -> Ready_For_Tare_Weight. */
router.put('/tokens/:id/unloading-complete', requireRight('warehouse'), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });
    if (token.status !== 'Unloading_In_Progress') {
        return res.status(409).json({ message: `Token ${tokenNumber} is "${token.status}" - only Unloading_In_Progress tokens can finish unloading.` });
    }

    token.status = 'Ready_For_Tare_Weight';
    await token.save();

    await pushNotification({
        type: 'MATERIAL_REQUEST',
        title: `Token ${token.tokenNumber} ready for tare weight`,
        message: `${req.user.username} finished unloading truck ${token.vehicleNumber} (${token.warehouseAllocation.location}). Record the TARE weight on the weighbridge.`,
        right: 'gate',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    });

    await writeAudit(req, 'UNLOADING_COMPLETE', 'corn-token', token.tokenNumber, {});
    res.json(token);
}));

/**
 * LOT LEDGER - all corn batches in FIFO order (oldest unloaded first).
 */
router.get('/lots', asyncHandler(async (req, res) => {
    const query = scopeFilter(req);
    if (req.query.status) query.status = String(req.query.status);
    const lots = await CornLot.find(query).sort({ unloadedDate: 1, lotId: 1 }).lean();
    res.json({ data: lots });
}));

/**
 * TRACEABILITY LOOKUP - by Lot ID (LOT-2026-001) or Token Number (TKN-1001).
 * Returns the lot plus the full token record (supplier, vehicle, lab report,
 * silo) and the production batches that consumed it.
 */
router.get('/lots/lookup/:id', asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id).trim();
    const lot = await CornLot.findOne({ $or: [{ lotId: id }, { tokenNumber: id }] }).lean();
    if (!lot) return res.status(404).json({ message: `No corn lot found for "${id}".` });
    const token = await CornToken.findOne({ tokenNumber: lot.tokenNumber }).lean();
    res.json({ data: { lot, token: token || null } });
}));

/**
 * FIFO ISSUANCE TO PRODUCTION (warehouse right).
 *
 * Body: { quantityKg, productionRef?, lotId? }
 *   - lotId omitted  -> AUTO-FIFO: deduct across the oldest active lots until
 *                       the quantity is filled (cascade).
 *   - lotId given    -> manual pick, BLOCKED with a strict FIFO warning if any
 *                       older active lot still holds stock.
 * Deducts lot availability (Exhausted at 0), records consumption entries and
 * reduces the silo/stack stock - all in ONE atomic transaction.
 */
router.post('/lots/issue', requireRight('warehouse'), asyncHandler(async (req, res) => {
    const quantity = Number(req.body.quantityKg);
    if (!Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ message: 'quantityKg must be a positive number (kg of corn to issue to production).' });
    }
    const productionRef = String(req.body.productionRef || '').trim().slice(0, 120);

    const committed = await atomicOrRespond(req, res, async (session) => {
        // eslint-disable-next-line no-await-in-loop
        const activeLots = await CornLot.find({ status: 'Active', availableQuantity: { $gt: 0 } })
            .sort({ unloadedDate: 1, lotId: 1 }).session(session);
        if (!activeLots.length) throw httpError(409, 'No active corn lots with available stock.');

        const totalAvailable = activeLots.reduce((sum, l) => sum + Number(l.availableQuantity || 0), 0);
        if (quantity > totalAvailable) {
            throw httpError(409, `Insufficient corn stock: ${totalAvailable} kg available across ${activeLots.length} active lot(s) - requested ${quantity} kg.`);
        }

        const breakdown = [];
        let remaining = quantity;

        if (req.body.lotId) {
            // MANUAL PICK - strictly FIFO-guarded.
            const requested = activeLots.find(l => l.lotId === String(req.body.lotId));
            if (!requested) {
                throw httpError(404, `Lot "${req.body.lotId}" not found or has no available stock.`);
            }
            const oldest = activeLots[0];
            if (requested.lotId !== oldest.lotId) {
                throw httpError(409, `FIFO violation: ${oldest.lotId} (unloaded ${new Date(oldest.unloadedDate).toISOString().slice(0, 10)}) still has ${oldest.availableQuantity} kg available - it must be issued FIRST. Use ${oldest.lotId} or issue without a lot id for automatic FIFO.`);
            }
            if (quantity > Number(requested.availableQuantity)) {
                throw httpError(409, `Lot ${requested.lotId} only has ${requested.availableQuantity} kg available - requested ${quantity} kg.`);
            }
            requested.availableQuantity = Number(requested.availableQuantity) - quantity;
            requested.consumptions.push({ quantityKg: quantity, productionRef, consumedBy: req.user.username, consumedAt: new Date() });
            if (requested.availableQuantity <= 0) { requested.availableQuantity = 0; requested.status = 'Exhausted'; }
            await requested.save({ session });
            breakdown.push({ lotId: requested.lotId, location: requested.siloOrStackLocation, quantityKg: quantity, remainingInLot: requested.availableQuantity, lotStatus: requested.status });
            remaining = 0;
        } else {
            // AUTO-FIFO cascade - oldest lot first until the demand is filled.
            for (const lot of activeLots) {
                if (remaining <= 0) break;
                // eslint-disable-next-line no-await-in-loop
                const fresh = await CornLot.findOne({ lotId: lot.lotId }).session(session);
                const take = Math.min(remaining, Number(fresh.availableQuantity));
                if (take <= 0) continue;
                fresh.availableQuantity = Number(fresh.availableQuantity) - take;
                fresh.consumptions.push({ quantityKg: take, productionRef, consumedBy: req.user.username, consumedAt: new Date() });
                if (fresh.availableQuantity <= 0) { fresh.availableQuantity = 0; fresh.status = 'Exhausted'; }
                await fresh.save({ session });
                breakdown.push({ lotId: fresh.lotId, location: fresh.siloOrStackLocation, quantityKg: take, remainingInLot: fresh.availableQuantity, lotStatus: fresh.status });
                remaining -= take;
            }
        }

        // The issued corn leaves the warehouse - reduce the storage gauge too
        // (aggregated per unit, in the same transaction).
        const perLocation = {};
        breakdown.forEach(b => { perLocation[b.location] = (perLocation[b.location] || 0) + b.quantityKg; });
        for (const [loc, kg] of Object.entries(perLocation)) {
            // eslint-disable-next-line no-await-in-loop
            await WarehouseStorage.updateOne(
                { location: loc },
                { $inc: { currentStockKg: -kg } },
                { session }
            );
        }

        // Production is told the corn is on its way.
        await pushNotification({
            type: 'MATERIAL_ISSUED',
            title: `Corn issued to production - ${quantity} kg`,
            message: `${req.user.username} issued ${quantity} kg of corn${productionRef ? ` for ${productionRef}` : ''} from lot(s): ${breakdown.map(b => `${b.lotId} (${b.quantityKg} kg from ${b.location})`).join(', ')}. FIFO order enforced.`,
            right: 'production',
            sourceModule: 'corn',
            refType: 'corn-lot',
            refId: breakdown.map(b => b.lotId).join('+'),
            raisedBy: req.user.username,
            company: req.user.role === 'SUPERADMIN' ? null : req.user.company
        }, session);

        return { issued: quantity, productionRef, breakdown };
    }, 'CORN-FIFO');

    if (!committed) return;
    await writeAudit(req, 'CORN_FIFO_ISSUE', 'corn-lot', committed.breakdown.map(b => b.lotId).join('+'), { issued: committed.issued, productionRef: committed.productionRef });
    res.json(committed);
}));

/**
 * STEP C2 - Weighbridge (Gate) records the TARE weight. netWeight is computed
 * server-side (gross - tare, never negative) and ONE atomic transaction also
 * books the Finance payment voucher and alerts Accounts. Allowed from both
 * the normal Ready_For_Tare_Weight state and Partial_Rejected_To_Tare (the
 * partially unloaded truck is re-weighed for the exact net).
 */
router.put('/tokens/:id/tare-weight', requireRight('gate'), validate(weightRules), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const token = await CornToken.findOne({ tokenNumber }).session(session);
        if (!token) throw httpError(404, `Corn token "${tokenNumber}" was not found.`);
        if (token.status !== 'Ready_For_Tare_Weight' && token.status !== 'Partial_Rejected_To_Tare') {
            throw httpError(409, `Token ${tokenNumber} is "${token.status}" - only Ready_For_Tare_Weight or Partial_Rejected_To_Tare tokens can be weighed (tare).`);
        }
        if (token.weights.tareWeight != null) {
            throw httpError(409, `Tare weight was already recorded for token ${tokenNumber} - the lot and stock were already booked.`);
        }
        if (token.weights.grossWeight == null) throw httpError(409, 'No gross weight recorded for this token - cannot compute net weight.');

        const tare = Number(req.body.weight);
        if (tare > Number(token.weights.grossWeight)) {
            throw httpError(400, `Tare weight (${tare} kg) cannot exceed the gross weight (${token.weights.grossWeight} kg).`);
        }

        const fromPartial = token.status === 'Partial_Rejected_To_Tare';
        token.weights.tareWeight = tare;
        token.weights.tareWeightBy = req.user.username;
        token.weights.tareWeightAt = new Date();
        token.weights.netWeight = Number(token.weights.grossWeight) - tare;
        token.status = 'Ready_For_Tare_Weight';
        token.markModified('weights');

        // MOISTURE DEDUCTION & NET PAYABLE WEIGHT ENGINE:
        //   grossNetWeight = gross - tare
        //   moistureDeductionWeight = net * (excessMoisture * 0.012)
        //   finalPayableWeight = net - moistureDeductionWeight
        const moisture = effectiveMoisture(token);
        const { excessMoisture, deductionKg } = computeMoistureDeduction(token.weights.netWeight, moisture);
        const finalPayable = Math.round((token.weights.netWeight - deductionKg) * 100) / 100;
        token.weights.moisturePct = moisture;
        token.weights.moistureDeductionWeight = deductionKg;
        token.weights.finalPayableWeight = finalPayable;
        token.markModified('weights');

        // LIVE STORAGE: commit the actual delivered weight into the allocated
        // silo/stack and release the gross reservation - same transaction as
        // the tare write, so gauge and weights can never disagree.
        if (token.warehouseAllocation && token.warehouseAllocation.storageUnit) {
            // eslint-disable-next-line no-await-in-loop
            await WarehouseStorage.updateOne(
                { location: token.warehouseAllocation.storageUnit },
                { $inc: { currentStockKg: token.weights.netWeight, reservedKg: -Number(token.weights.grossWeight) } },
                { session }
            );
        }

        // AUTO-LOT GENERATION: every completed unloading becomes a traceable
        // batch (LOT-<year>-<seq>) linked to its token, supplier, silo/stack,
        // unload date, lab moisture and available (net) quantity.
        if (token.weights.netWeight > 0) {
            const year = new Date().getFullYear();
            // eslint-disable-next-line no-await-in-loop
            const lastLot = await CornLot.findOne({ lotId: new RegExp(`^LOT-${year}-`) }).sort({ lotId: -1 }).session(session);
            let seq = 1;
            if (lastLot) {
                const lastSeq = parseInt(lastLot.lotId.split('-').pop(), 10);
                if (Number.isFinite(lastSeq)) seq = lastSeq + 1;
            }
            const lotId = `LOT-${year}-${String(seq).padStart(3, '0')}`;
            // eslint-disable-next-line no-await-in-loop
            await new CornLot({
                lotId,
                tokenNumber: token.tokenNumber,
                supplierName: token.supplierName,
                vehicleNumber: token.vehicleNumber,
                siloOrStackLocation: (token.warehouseAllocation && token.warehouseAllocation.storageUnit) || 'N/A',
                unloadedDate: new Date(),
                labMoisture: moisture,
                initialQuantity: token.weights.netWeight,
                availableQuantity: token.weights.netWeight,
                status: 'Active'
            }).save({ session });
            token.lotId = lotId;
        }

        // MANDI RATE BRIDGE: pull the active Daily CommodityRate locked by the
        // Commodity Buyer (usman.khalid) for this token's business date. A
        // supplier Rate Agreement always wins. Compute the exact PKR payable so
        // Finance's 3-Way Matching & Pending Payments queue receives a valued
        // voucher the moment the weighbridge closes.
        const { agreement: payableRate, source: rateSource } = await resolveCornRate(token, session);
        const payable = payableRate ? computeCornPayment(finalPayable, payableRate) : null;

        // Finance payment voucher. When a rate is available the voucher carries
        // the exact PKR amount; otherwise Accounts resolves the rate manually.
        const rateCopy = payable
            ? ` | Rate ${rateSource}: PKR ${payableRate.ratePerUnit}/${payableRate.unit} x ${payable.quantity} ${payableRate.unit} = PKR ${payable.amount}`
            : ' | No active rate agreement / mandi rate for this date';
        const voucher = new Invoice({
            id: `CV-${token.tokenNumber.replace('TKN-', '')}`,
            client: token.supplierName,
            amount: payable ? payable.amount : 0,
            desc: `Corn payment voucher - token ${token.tokenNumber}, truck ${token.vehicleNumber}, net ${token.weights.netWeight} kg (${fromPartial ? 'PARTIAL unloading after Lab hold rejection' : 'full unloading'}) - ${token.warehouseAllocation.location || 'N/A'} | Moisture ${moisture != null ? moisture + '%' : 'not tested'}, deduction ${deductionKg} kg, FINAL PAYABLE ${finalPayable} kg${rateCopy}`,
            status: 'Pending',
            source: 'corn-token',
            sourceId: token.tokenNumber
        });
        voucher.company = req.user.role === 'SUPERADMIN' ? (token.company || null) : req.user.company;
        await voucher.save({ session });
        token.voucherId = voucher.id;
        await token.save({ session });

        await pushNotification({
            type: 'PAYMENT_PENDING',
            title: `Corn payment voucher - ${voucher.id}${payable ? ` (PKR ${payable.amount})` : ''}`,
            message: `Weighbridge closed token ${token.tokenNumber}: gross ${token.weights.grossWeight} kg - tare ${tare} kg = NET ${token.weights.netWeight} kg from ${token.supplierName}. Moisture ${moisture != null ? moisture + '%' : 'not tested'} (limit 14%), deduction ${deductionKg} kg (excess ${excessMoisture}%), FINAL PAYABLE ${finalPayable} kg.${rateCopy}. Payment voucher ${voucher.id} is in the 3-Way Matching & Pending Payments queue awaiting settlement by Accounts.`,
            right: 'accounts',
            sourceModule: 'corn',
            refType: 'invoice',
            refId: voucher.id,
            raisedBy: req.user.username,
            company: voucher.company
        }, session);

        return { token: token.toObject(), voucher: voucher.toObject() };
    }, 'CORN-TARE');

    if (!committed) return;

    await writeAudit(req, 'TARE_WEIGHT', 'corn-token', tokenNumber, {
        tare: committed.token.weights.tareWeight,
        net: committed.token.weights.netWeight,
        voucher: committed.voucher.id
    });
    res.json(committed);
}));

/**
 * Final step - Gate Out (truck leaves the premises). STRICT QR / TOKEN
 * VERIFICATION: the gatekeeper must present the token number exactly as
 * printed on the weighbridge slip QR code (scan or manual entry) and the
 * token must have its tare weight (net) finalized.
 *
 * Eligible statuses:
 *   Ready_For_Tare_Weight       + tare completed (net != null)
 *   Partial_Rejected_To_Tare    + tare completed (net != null)
 *   Initial_Rejected            (truck turned away at the gate, never weighed)
 */
router.put('/tokens/:id/gate-out', requireRight('gate'), asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber });
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });

    // (b) QR / Token verification - no verified token number, no exit.
    const verifiedToken = String(req.body.verifiedToken || '').trim();
    if (!verifiedToken) {
        return res.status(400).json({
            message: 'Gate Out BLOCKED: scan the QR code on the printed weighbridge slip (or type the Token Number) to verify this truck.'
        });
    }
    if (verifiedToken.toUpperCase() !== token.tokenNumber.toUpperCase()) {
        return res.status(400).json({
            message: `Gate Out BLOCKED: verification failed - scanned/entered token "${verifiedToken}" does not match this weighbridge token (${token.tokenNumber}).`
        });
    }

    // (a) Status gate - the slip must be finalized before the truck exits.
    const w = token.weights || {};
    const tareDone = w.netWeight != null;
    const eligible =
        (token.status === 'Ready_For_Tare_Weight' && tareDone) ||
        (token.status === 'Partial_Rejected_To_Tare' && tareDone) ||
        token.status === 'Initial_Rejected';
    if (token.status === 'Completed_Gate_Out') {
        return res.status(409).json({
            message: `Token ${tokenNumber} already exited (Completed_Gate_Out${token.gateOutAt ? ` at ${new Date(token.gateOutAt).toLocaleString()}` : ''}).`
        });
    }
    if (!eligible) {
        return res.status(409).json({
            message: `Gate Out BLOCKED: token ${tokenNumber} is "${token.status}"${tareDone ? '' : ' and its tare weight is not recorded yet'} - the weighbridge slip must be finalized first.`
        });
    }

    token.status = 'Completed_Gate_Out';
    token.gateOutBy = req.user.username;
    token.gateOutAt = new Date(); // exact exit timestamp
    await token.save();

    await pushNotification({
        type: 'DISPATCH_PENDING',
        title: `Token ${token.tokenNumber} gate out complete`,
        message: `Truck ${token.vehicleNumber} (${token.supplierName}) left the premises at ${new Date(token.gateOutAt).toLocaleString()}. Net delivered: ${token.weights.netWeight} kg. Verified & closed by ${req.user.username}.`,
        right: 'corn_sample',
        sourceModule: 'corn',
        refType: 'corn-token',
        refId: token.tokenNumber,
        raisedBy: req.user.username,
        company: token.company
    });

    await writeAudit(req, 'GATE_OUT', 'corn-token', token.tokenNumber, {
        net: token.weights.netWeight,
        verifiedToken,
        exitedAt: token.gateOutAt
    });
    res.json(token);
}));

/**
 * Digital Weighbridge Slip (Kanta Parchi) payload - everything the printable
 * receipt shows, plus the exact QR payload the slip encodes
 * (Token ID + status + final payable weight).
 */
router.get('/tokens/:id/slip', asyncHandler(async (req, res) => {
    const tokenNumber = decodeURIComponent(req.params.id);
    const token = await CornToken.findOne({ tokenNumber }).lean();
    if (!token) return res.status(404).json({ message: `Corn token "${tokenNumber}" was not found.` });

    const w = token.weights || {};
    if (w.netWeight == null) {
        return res.status(409).json({ message: `Slip not ready: token ${tokenNumber} has no tare weight recorded yet.` });
    }

    const alloc = token.warehouseAllocation || {};
    const s1 = token.sample1Lab || {};
    const s2 = token.sample2Hold || {};
    const status = token.status;

    const qrPayload = `MATCO-ERP|STARCH-DIV|${token.tokenNumber}|${status}|${w.finalPayableWeight != null ? w.finalPayableWeight : w.netWeight}kg`;

    res.json({
        data: {
            slipNumber: `WBS-${token.tokenNumber}`,
            qrPayload,
            tokenNumber: token.tokenNumber,
            vehicleNumber: token.vehicleNumber,
            supplierName: token.supplierName,
            driverName: token.driverName,
            location: alloc.storageUnit || alloc.location || '',
            stackNumber: alloc.stackNumber || '',
            grossWeight: w.grossWeight,
            tareWeight: w.tareWeight,
            tareWeightAt: w.tareWeightAt,
            netWeight: w.netWeight,
            moisturePct: w.moisturePct,
            moistureDeductionWeight: w.moistureDeductionWeight,
            finalPayableWeight: w.finalPayableWeight,
            labClearance: {
                sample1: s1.result || '',
                sample1By: s1.testedBy || '',
                sample1Moisture: s1.moisture,
                sample2Resolution: s2.resolution || '',
                sample2By: s2.resolvedBy || '',
                sample2Moisture: s2.moisture != null ? s2.moisture : null
            },
            voucherId: token.voucherId || '',
            lotId: token.lotId || '',
            status,
            gateOutBy: token.gateOutBy || '',
            gateOutAt: token.gateOutAt || null,
            tareWeightBy: w.tareWeightBy || ''
        }
    });
}));

module.exports = router;
