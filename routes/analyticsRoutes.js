/**
 * Analytics: aggregate reporting computed IN THE DATABASE.
 *
 * The front-end used to download every inventory row, gate pass and requisition
 * and reduce them in the browser. These pipelines do that work server-side and
 * return only the figures (and the filtered feed) that the UI renders, which
 * keeps the payload small no matter how much history accumulates.
 *
 *   GET /api/v1/analytics/store-summary - store KPIs, incl. a per-category split
 *   GET /api/v1/analytics/reports        - unified activity feed across four
 *                                          collections, filtered by department
 *
 * Access: any authenticated user, always scoped to their own company.
 */
const express = require('express');

const GateEntry = require('../models/GateEntry');
const Inventory = require('../models/Inventory');
const { authenticate, requireSuperAdmin, requireStoreAccess } = require('../middleware/auth');
const { scopeFilter } = require('../middleware/tenant');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/helpers');

// BI Dashboard additional models
const QCInspection = require('../models/QCInspection');
const PurchaseOrder = require('../models/PurchaseOrder');
const PayrollRun = require('../models/PayrollRun');
const GateOutward = require('../models/GateOutward');
const Invoice = require('../models/Invoice');

const router = express.Router();
router.use(authenticate);
// STORE ISOLATION: the store KPIs and the department activity feed are
// store data - users with no store-relevant right (e.g. 'corn_sample' only)
// get 403, mirroring the hidden "Department Reports" sidebar link.
router.use(requireStoreAccess);

/** Hard ceiling on one page, whatever the client asks for. */
const MAX_PAGE_SIZE = 200;
const DEFAULT_PAGE_SIZE = 50;

/**
 * GET /api/v1/analytics/store-summary
 *
 * One aggregation, two results: the headline totals and a category breakdown.
 * $facet lets a single round-trip serve both without re-querying.
 */
router.get('/store-summary', asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);

    const [result] = await Inventory.aggregate([
        { $match: scope },
        {
            $facet: {
                totals: [
                    {
                        $group: {
                            _id: null,
                            totalItems: { $sum: 1 },
                            totalUnits: { $sum: '$qty' },
                            // Mirrors the UI rule: qty <= minQty (default 10 when unset)
                            lowStock: {
                                $sum: {
                                    $cond: [{ $lte: ['$qty', { $ifNull: ['$minQty', 10] }] }, 1, 0]
                                }
                            },
                            outOfStock: { $sum: { $cond: [{ $eq: ['$qty', 0] }, 1, 0] } },
                            stockValue: {
                                $sum: { $multiply: ['$qty', { $ifNull: ['$price', 0] }] }
                            }
                        }
                    },
                    { $project: { _id: 0 } }
                ],
                byCategory: [
                    {
                        $group: {
                            _id: { $ifNull: ['$category', 'Uncategorised'] },
                            items: { $sum: 1 },
                            units: { $sum: '$qty' },
                            lowStock: {
                                $sum: { $cond: [{ $lte: ['$qty', { $ifNull: ['$minQty', 10] }] }, 1, 0] }
                            }
                        }
                    },
                    { $sort: { units: -1 } }
                ]
            }
        }
    ]);

    const totals = (result && result.totals && result.totals[0]) || {};
    const categories = (result && result.byCategory) || [];

    res.json({
        data: {
            totalItems: totals.totalItems || 0,
            totalUnits: totals.totalUnits || 0,
            lowStock: totals.lowStock || 0,
            outOfStock: totals.outOfStock || 0,
            stockValue: Math.round((totals.stockValue || 0) * 100) / 100,
            categories: categories.map((c) => ({
                category: c._id, items: c.items, units: c.units, lowStock: c.lowStock
            }))
        }
    });
}));

/**
 * Builds the shape of one activity entry. Every branch produces the same
 * { logType, id, dept, item, qty, type, handler, isReturnable, ts } contract so
 * the unioned feed can be filtered uniformly.
 */
const gateInwardShape = {
    _id: 0, logType: 'gate-inward', id: '$id',
    dept: { $ifNull: ['$destination', 'Gate Inward'] },
    item: { $concat: [{ $ifNull: ['$assignedCode', ''] }, ' ', { $ifNull: ['$itemName', ''] }] },
    qty: { $ifNull: ['$qty', 0] },
    type: { $concat: ['Gate Inward (', { $ifNull: ['$status', ''] }, ')'] },
    handler: {
        $concat: [
            { $ifNull: ['$requestedBy', ''] }, ' (Supplier: ', { $ifNull: ['$supplier', ''] },
            { $cond: [{ $gt: [{ $ifNull: ['$driverName', ''] }, ''] },
                { $concat: [', Driver: ', '$driverName'] }, ''] },
            ')'
        ]
    },
    isReturnable: { $literal: false },
    ts: '$createdAt'
};

const gateOutwardShape = {
    _id: 0, logType: 'gate-outward', id: '$id',
    dept: { $ifNull: ['$dispatchDept', 'Gate Outward'] },
    item: { $concat: [{ $ifNull: ['$itemCode', ''] }, ' ', { $ifNull: ['$itemName', ''] }] },
    qty: { $ifNull: ['$qty', 0] },
    type: {
        $concat: [
            'Gate Outward - ',
            { $cond: [{ $ifNull: ['$passType', ''] },
                { $cond: [{ $eq: ['$isReturnable', true] }, 'Returnable', 'Non-Returnable'] },
                'Pass'] },
            ' (', { $ifNull: ['$status', ''] }, ')'
        ]
    },
    handler: {
        $concat: ['Auth: ', { $ifNull: ['$authorizedBy', ''] }, ' (Dest: ',
            { $ifNull: ['$receiverName', ''] }, ', Carrier: ', { $ifNull: ['$carrierName', ''] }, ')']
    },
    isReturnable: { $eq: [{ $ifNull: ['$isReturnable', false] }, true] },
    ts: '$createdAt'
};

const requisitionShape = {
    _id: 0, logType: 'requisition', id: '$id',
    dept: { $ifNull: ['$dept', 'Requisition'] },
    item: { $concat: [{ $ifNull: ['$itemCode', ''] }, ' ', { $ifNull: ['$itemName', ''] }] },
    qty: { $ifNull: ['$qty', 0] },
    type: { $concat: ['Store Requisition (', { $ifNull: ['$status', ''] }, ')'] },
    handler: { $ifNull: ['$user', ''] },
    isReturnable: { $literal: false },
    ts: '$createdAt'
};

const stockShape = {
    _id: 0, logType: 'stock', id: { $concat: ['STK-', { $ifNull: ['$code', ''] }] },
    dept: { $cond: [{ $eq: [{ $ifNull: ['$category', ''] }, 'General Store'] }, 'Main Store', { $ifNull: ['$category', 'Uncategorised'] }] },
    item: { $concat: [{ $ifNull: ['$code', ''] }, ' ', { $ifNull: ['$sku', ''] }] },
    qty: { $ifNull: ['$qty', 0] },
    type: 'Current Stock Balance',
    handler: { $concat: ['Rack: ', { $ifNull: ['$rack', ''] }] },
    isReturnable: { $literal: false },
    ts: '$updatedAt'
};

/**
 * Translates the front-end's department filter into a $match stage.
 * Mirrors the original client-side filter so the UI behaves identically.
 */
function buildFilterStage(filter) {
    const value = String(filter || 'ALL').trim();
    if (!value || value === 'ALL') return {};

    const needle = value.toLowerCase();

    if (value === 'Gate Inward') return { logType: 'gate-inward' };
    if (value === 'Gate Outward') return { logType: 'gate-outward' };
    if (value === 'Gate Outward Returnable') return { logType: 'gate-outward', isReturnable: true };
    if (value === 'Main Store') return { dept: { $in: ['Main Store', 'General Store'] } };

    // Otherwise: an exact department match OR a substring of the item text.
    return {
        $or: [
            { dept: { $regex: `^${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' } },
            { item: { $regex: needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }
        ]
    };
}

/**
 * GET /api/v1/analytics/reports?filter=<department>&page=<n>&limit=<n>
 *
 * The pipeline starts on gateentries and appends the other three collections
 * with $unionWith, then applies the department filter as a $match, then $facet
 * produces three things in ONE database round-trip:
 *
 *   meta    - totalRecords for the whole filtered set (drives the page count)
 *   summary - the KPI cards, computed across ALL matching records, not just
 *             this page, so the figures stay stable while paging
 *   logs    - just the requested slice, via $skip / $limit
 *
 * 200: { data: [ ...rows ], pagination: { totalRecords, currentPage, totalPages },
 *        pageSize, hasNext, hasPrev, summary: { ...cards } }
 */
router.get('/reports', validate({
    page: { type: 'number', min: 1, max: 100000, default: 1 },
    limit: { type: 'number', min: 1, max: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE }
}, 'query'), asyncHandler(async (req, res) => {
    const filter = req.query.filter || 'ALL';
    const scope = scopeFilter(req);

    // Coerced and range-checked by the validate() middleware above.
    const currentPage = (req.validated && req.validated.page) || 1;
    const pageSize = (req.validated && req.validated.limit) || DEFAULT_PAGE_SIZE;
    const skip = (currentPage - 1) * pageSize;

    const pipeline = [
        // 1. Gate inward passes (tenant scoped) - the pipeline's base collection.
        { $match: scope },
        { $project: gateInwardShape },
        // 2-4. The other three collections are appended with the same shape.
        { $unionWith: { coll: 'gateoutwards', pipeline: [{ $match: scope }, { $project: gateOutwardShape }] } },
        { $unionWith: { coll: 'requisitions', pipeline: [{ $match: scope }, { $project: requisitionShape }] } },
        { $unionWith: { coll: 'inventories', pipeline: [{ $match: scope }, { $project: stockShape }] } },
        // 5. Apply the requested department filter to the merged stream.
        { $match: buildFilterStage(filter) },
        // 6. Counts, cards and the requested page - all in one pass.
        {
            $facet: {
                meta: [{ $count: 'totalRecords' }],
                summary: [
                    {
                        $group: {
                            _id: null,
                            totalLogs: { $sum: 1 },
                            totalUnits: { $sum: '$qty' },
                            inwardCount: { $sum: { $cond: [{ $eq: ['$logType', 'gate-inward'] }, 1, 0] } },
                            outwardCount: { $sum: { $cond: [{ $eq: ['$logType', 'gate-outward'] }, 1, 0] } },
                            requisitionCount: { $sum: { $cond: [{ $eq: ['$logType', 'requisition'] }, 1, 0] } }
                        }
                    },
                    { $project: { _id: 0 } }
                ],
                logs: [
                    { $sort: { ts: -1 } },
                    { $skip: skip },
                    { $limit: pageSize }
                ]
            }
        }
    ];

    // The base collection MUST be gateentries - the pipeline opens with that
    // collection's $match/$project and unions the rest onto it.
    const [result] = await GateEntry.db.collection('gateentries').aggregate(pipeline).toArray();

    const totalRecords = (result && result.meta && result.meta[0] && result.meta[0].totalRecords) || 0;
    const summary = (result && result.summary && result.summary[0]) || {};
    const data = (result && result.logs) || [];

    const totalPages = totalRecords === 0 ? 0 : Math.ceil(totalRecords / pageSize);

    // A page beyond the end (e.g. after records are deleted) returns an empty
    // slice rather than an error - the client can step back to the last page.
    res.json({
        data,
        pagination: {
            totalRecords,
            currentPage,
            totalPages,
            pageSize,
            hasNext: currentPage < totalPages,
            hasPrev: currentPage > 1 && totalRecords > 0
        },
        summary: {
            filter,
            totalLogs: summary.totalLogs || 0,
            totalUnits: summary.totalUnits || 0,
            inwardCount: summary.inwardCount || 0,
            outwardCount: summary.outwardCount || 0,
            requisitionCount: summary.requisitionCount || 0
        }
    });
}));

/**
 * GET /api/v1/analytics/bi-dashboard
 *
 * Executive BI dashboard. Runs all data-source queries in parallel via
 * Promise.all, then assembles the response. Restricted to SUPERADMIN.
 *
 * Response:
 *   { financials, inventory, qcLogistics, payrollTrend }
 */
router.get('/bi-dashboard', requireSuperAdmin, asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);

    // ── helpers ────────────────────────────────────────────────────────────────

    /** Round a value to 2 decimal places. */
    const r2 = (v) => Math.round((v || 0) * 100) / 100;

    /**
     * Build an array of the last N calendar months as 'YYYY-MM' strings,
     * oldest first.
     */
    function lastNMonths(n) {
        const months = [];
        const now = new Date();
        for (let i = n - 1; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            months.push(`${d.getFullYear()}-${mm}`);
        }
        return months;
    }

    // ── parallel DB queries ────────────────────────────────────────────────────

    const [
        revenueMonthly,       // [{ _id: 'YYYY-MM', revenue }]
        revenueTotals,        // [{ total }]
        poExpenseMonthly,     // [{ _id: 'YYYY-MM', expenses }]
        poExpenseTotal,       // [{ total }]
        payrollMonthly,       // [{ _id: 'YYYY-MM', expenses }]
        payrollTotal,         // [{ total }]
        inventoryResult,      // [{ totals, byCategory }]
        qcResult,             // [{ totalReceived, totalPassed, count, ... }]
        inwardMonthly,        // [{ _id: 'YYYY-MM', passes, qty }]
        outwardMonthly,       // [{ _id: 'YYYY-MM', passes, qty }]
        payrollTrendRaw       // [{ period, totalNet }]
    ] = await Promise.all([

        // 1a. Revenue by month (last 12) – CRM-deal + Sales invoices, not Cancelled
        Invoice.aggregate([
            {
                $match: {
                    ...scope,
                    source: { $in: ['crm-deal', 'sales'] },
                    status: { $ne: 'Cancelled' }
                }
            },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                    revenue: { $sum: '$amount' }
                }
            }
        ]),

        // 1b. All-time total revenue
        Invoice.aggregate([
            {
                $match: {
                    ...scope,
                    source: { $in: ['crm-deal', 'sales'] },
                    status: { $ne: 'Cancelled' }
                }
            },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),

        // 1c. PO expenses by month (last 12) – Received POs, grouped by receivedAt
        PurchaseOrder.aggregate([
            { $match: { ...scope, status: 'Received' } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$receivedAt' } },
                    expenses: { $sum: '$totalCost' }
                }
            }
        ]),

        // 1d. All-time total PO expenses
        PurchaseOrder.aggregate([
            { $match: { ...scope, status: 'Received' } },
            { $group: { _id: null, total: { $sum: '$totalCost' } } }
        ]),

        // 1e. Payroll expenses by month (Processed runs only)
        PayrollRun.aggregate([
            { $match: { ...scope, status: { $ne: 'Cancelled' } } },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                    expenses: { $sum: '$totalNet' }
                }
            }
        ]),

        // 1f. All-time total payroll net
        PayrollRun.aggregate([
            { $match: { ...scope, status: { $ne: 'Cancelled' } } },
            { $group: { _id: null, total: { $sum: '$totalNet' } } }
        ]),

        // 2. Inventory health – mirrors /store-summary logic
        Inventory.aggregate([
            { $match: scope },
            {
                $facet: {
                    totals: [
                        {
                            $group: {
                                _id: null,
                                stockValue: {
                                    $sum: { $multiply: ['$qty', { $ifNull: ['$price', 0] }] }
                                },
                                totalUnits: { $sum: '$qty' },
                                totalItems: { $sum: 1 },
                                lowStock: {
                                    $sum: { $cond: [{ $lte: ['$qty', { $ifNull: ['$minQty', 10] }] }, 1, 0] }
                                }
                            }
                        },
                        { $project: { _id: 0 } }
                    ],
                    byCategory: [
                        {
                            $group: {
                                _id: { $ifNull: ['$category', 'Uncategorised'] },
                                items: { $sum: 1 },
                                units: { $sum: '$qty' },
                                value: { $sum: { $multiply: [{ $ifNull: ['$qty', 0] }, { $ifNull: ['$price', 0] }] } }
                            }
                        },
                        { $sort: { value: -1 } }
                    ]
                }
            }
        ]),

        // 3a. QC pass / reject totals across non-Pending inspections
        QCInspection.aggregate([
            { $match: { ...scope, status: { $ne: 'Pending' } } },
            {
                $group: {
                    _id: null,
                    count: { $sum: 1 },
                    totalReceived: { $sum: '$totalReceivedQty' },
                    totalPassed: { $sum: '$passedQty' },
                    totalRejected: { $sum: '$rejectedQty' },
                    passedCount: { $sum: { $cond: [{ $eq: ['$status', 'Passed'] }, 1, 0] } },
                    partiallyCount: { $sum: { $cond: [{ $eq: ['$status', 'Partially Passed'] }, 1, 0] } },
                    rejectedCount: { $sum: { $cond: [{ $eq: ['$status', 'Rejected'] }, 1, 0] } }
                }
            }
        ]),

        // 3b. Gate-inward count + per-month received volume
        GateEntry.aggregate([
            { $match: scope },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                    passes: { $sum: 1 },
                    qty: { $sum: { $ifNull: ['$qty', 0] } }
                }
            },
            { $sort: { _id: 1 } }
        ]),

        // 3c. Gate-outward count + per-month dispatched volume
        GateOutward.aggregate([
            { $match: scope },
            {
                $group: {
                    _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } },
                    passes: { $sum: 1 },
                    qty: { $sum: { $ifNull: ['$qty', 0] } }
                }
            },
            { $sort: { _id: 1 } }
        ]),

        // 4. Last 6 payroll runs (most recent first, then reversed for the client)
        PayrollRun.find(scope)
            .sort({ createdAt: -1 })
            .limit(6)
            .select('period totalNet')
            .lean()
    ]);

    // ── financials ─────────────────────────────────────────────────────────────

    const months12 = lastNMonths(12);

    // Index DB results by month string for O(1) lookup
    const revByMonth = Object.fromEntries(
        revenueMonthly.map((d) => [d._id, d.revenue || 0])
    );
    const poExpByMonth = Object.fromEntries(
        poExpenseMonthly.map((d) => [d._id, d.expenses || 0])
    );
    const payExpByMonth = Object.fromEntries(
        payrollMonthly.map((d) => [d._id, d.expenses || 0])
    );

    const monthlyTrend = months12.map((month) => ({
        month,
        revenue: r2(revByMonth[month] || 0),
        expenses: r2((poExpByMonth[month] || 0) + (payExpByMonth[month] || 0))
    }));

    const totalRevenue = r2((revenueTotals[0] && revenueTotals[0].total) || 0);
    const totalExpenses = r2(
        ((poExpenseTotal[0] && poExpenseTotal[0].total) || 0) +
        ((payrollTotal[0] && payrollTotal[0].total) || 0)
    );
    const netProfit = r2(totalRevenue - totalExpenses);

    // ── inventory ──────────────────────────────────────────────────────────────

    const invResult = inventoryResult[0] || {};
    const invTotals = (invResult.totals && invResult.totals[0]) || {};
    const invCategories = invResult.byCategory || [];

    const stockValue = r2(invTotals.stockValue || 0);
    const byCategory = invCategories.map((c) => ({
        category: c._id,
        units: c.units || 0,
        items: c.items || 0,
        value: r2(c.value || 0)
    }));

    // ── QC & logistics ─────────────────────────────────────────────────────────

    const qc = (qcResult && qcResult[0]) || {};
    const totalInspections = qc.count || 0;
    const totalRejectedQty = qc.totalRejected || 0;
    const totalReceivedQty = qc.totalReceived || 0;
    const totalPassedQty = qc.totalPassed || 0;
    const qcPassRate = totalReceivedQty > 0
        ? r2((totalPassedQty / totalReceivedQty) * 100)
        : 0;

    // Monthly inward vs outward movement - merged over the same 12-month axis
    // as the financial trend so every chart on the dashboard lines up.
    const inByMonth = Object.fromEntries(inwardMonthly.map((d) => [d._id, { passes: d.passes || 0, qty: d.qty || 0 }]));
    const outByMonth = Object.fromEntries(outwardMonthly.map((d) => [d._id, { passes: d.passes || 0, qty: d.qty || 0 }]));
    const logisticsByMonth = months12.map((month) => ({
        month,
        inwardPasses: (inByMonth[month] && inByMonth[month].passes) || 0,
        inwardQty: r2((inByMonth[month] && inByMonth[month].qty) || 0),
        outwardPasses: (outByMonth[month] && outByMonth[month].passes) || 0,
        outwardQty: r2((outByMonth[month] && outByMonth[month].qty) || 0)
    }));
    const inwardVolume = inwardMonthly.reduce((s, d) => s + (d.passes || 0), 0);
    const inwardQtyTotal = r2(inwardMonthly.reduce((s, d) => s + (d.qty || 0), 0));
    const outwardVolume = outwardMonthly.reduce((s, d) => s + (d.passes || 0), 0);
    const outwardQtyTotal = r2(outwardMonthly.reduce((s, d) => s + (d.qty || 0), 0));

    // ── payroll trend ──────────────────────────────────────────────────────────

    // Reverse so the array is chronological (oldest → newest)
    const payrollTrend = payrollTrendRaw.reverse().map((run) => ({
        period: run.period,
        totalNet: r2(run.totalNet)
    }));

    // ── response ───────────────────────────────────────────────────────────────

    res.json({
        financials: {
            totalRevenue,
            totalExpenses,
            netProfit,
            monthlyTrend
        },
        inventory: {
            stockValue,
            totalUnits: invTotals.totalUnits || 0,
            totalItems: invTotals.totalItems || 0,
            lowStock: invTotals.lowStock || 0,
            byCategory
        },
        qcLogistics: {
            qcPassRate,
            totalInspections,
            passedCount: qc.passedCount || 0,
            partiallyCount: qc.partiallyCount || 0,
            rejectedCount: qc.rejectedCount || 0,
            totalReceived: r2(totalReceivedQty),
            totalPassed: r2(totalPassedQty),
            totalRejected: r2(totalRejectedQty),
            inwardVolume,
            inwardQty: inwardQtyTotal,
            outwardVolume,
            outwardQty: outwardQtyTotal,
            monthly: logisticsByMonth
        },
        payrollTrend
    });
}));

module.exports = router;