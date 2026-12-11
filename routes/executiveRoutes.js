/**
 * Executive CEO BI & backup - SUPERADMIN only.
 *   GET /api/v1/executive/summary - live aggregated KPIs across all departments
 *   GET /api/v1/executive/backup  - full snapshot + immutable AuditLog trail
 */
const express = require('express');

const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');
const { scopeFilter } = require('../middleware/tenant');

const EmployeeProfile = require('../models/EmployeeProfile');
const EmployeeLoan = require('../models/EmployeeLoan');
const PayrollRun = require('../models/PayrollRun');
const DisciplinaryRecord = require('../models/DisciplinaryRecord');
const Customer = require('../models/Customer');
const SalesOrder = require('../models/SalesOrder');
const Inventory = require('../models/Inventory');
const Invoice = require('../models/Invoice');
const Notification = require('../models/Notification');
const AuditLog = require('../models/AuditLog');
const VisitorPass = require('../models/VisitorPass');
const ContractorEntry = require('../models/ContractorEntry');
const ContractorAttendance = require('../models/ContractorAttendance');
const SecurityPatrolLog = require('../models/SecurityPatrolLog');
const ExportShipment = require('../models/ExportShipment');
const CustomerCapaTicket = require('../models/CustomerCapaTicket');
const RndFormulationTrial = require('../models/RndFormulationTrial');

const router = express.Router();
router.use(authenticate, requireSuperAdmin);

async function safeCount(Model, q) { try { return await Model.countDocuments(q); } catch (e) { return 0; } }
async function safeFind(Model, q, sort, limit) { try { return await Model.find(q).sort(sort).limit(limit || 1000).lean(); } catch (e) { return []; } }
async function safeSum(Model, match, field) {
    try {
        const rows = await Model.aggregate([{ $match: match || {} }, { $group: { _id: null, total: { $sum: `$${field}` } } }]);
        return rows.length ? Number(rows[0].total) || 0 : 0;
    } catch (e) { return 0; }
}

router.get('/summary', asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);

    const [
        employeesTotal, employeesActive, employeesWarning, employeesExited,
        loansActive, loanOutstandingPKR,
        payrollRuns, payrollNetPKR, payrollDisbursed,
        disciplinaryOpen, disciplinaryTotal,
        customersTotal, receivablePKR, salesOrdersTotal, salesOrdersCreditHold,
        inventoryItems, inventoryValuePKR,
        invoicesTotal, invoicesPaid,
        notificationsUnread, auditEntries
    ] = await Promise.all([
        safeCount(EmployeeProfile, { ...scope }),
        safeCount(EmployeeProfile, { ...scope, status: 'Active' }),
        safeCount(EmployeeProfile, { ...scope, status: 'Warning_Issued' }),
        safeCount(EmployeeProfile, { ...scope, status: 'Exited' }),
        safeCount(EmployeeLoan, { ...scope, status: 'Active' }),
        safeSum(EmployeeLoan, { ...scope, status: 'Active' }, 'remainingBalancePKR'),
        safeCount(PayrollRun, { ...scope }),
        safeSum(PayrollRun, { ...scope }, 'netPayableSalaryPKR'),
        safeCount(PayrollRun, { ...scope, status: 'Disbursed_By_Finance' }),
        safeCount(DisciplinaryRecord, { ...scope, status: 'Open_Pending_Clearance' }),
        safeCount(DisciplinaryRecord, { ...scope }),
        safeCount(Customer, { ...scope }),
        safeSum(Customer, { ...scope }, 'currentReceivablePKR'),
        safeCount(SalesOrder, { ...scope }),
        safeCount(SalesOrder, { ...scope, status: 'Credit_Hold' }),
        safeCount(Inventory, { ...scope }),
        0, // inventory value computed below
        safeCount(Invoice, { ...scope }),
        safeCount(Invoice, { ...scope, status: 'Paid' }),
        safeCount(Notification, { ...scope, isRead: false }),
        safeCount(AuditLog, {})
    ]);

    // inventory value = sum(qty * price)
    let inventoryValue = inventoryValuePKR;
    try {
        const rows = await Inventory.aggregate([{ $match: scope }, { $group: { _id: null, total: { $sum: { $multiply: ['$qty', '$price'] } } } }]);
        inventoryValue = rows.length ? Number(rows[0].total) || 0 : 0;
    } catch (e) { inventoryValue = 0; }

    res.json({
        generatedAt: new Date().toISOString(),
        hr: {
            employeesTotal, employeesActive, employeesWarningIssued: employeesWarning, employeesExited,
            loansActive, loanOutstandingPKR,
            payrollRuns, payrollNetPKR, payrollDisbursed,
            disciplinaryOpen, disciplinaryTotal
        },
        finance: { invoicesTotal, invoicesPaid, receivablePKR },
        sales: { customersTotal, salesOrdersTotal, salesOrdersCreditHold },
        production: { inventoryItems, inventoryValuePKR: inventoryValue },
        // Patch 3: emergency muster-roll - active on-premise visitor & contractor headcount
        security: await buildSecurityBlock(scope),
        // Export Patch 3: MTD export revenue (USD & PKR) + active export containers
        export: await buildExportBlock(scope),
        // R&D Patch 2: open customer CAPAs + active R&D trials
        rnd: await buildRndBlock(scope),
        system: { notificationsUnread, auditEntries }
    });
}));

async function buildRndBlock(scope) {
    try {
        const [openCapa, activeTrials, commercialReady, capaClosed] = await Promise.all([
            safeCount(CustomerCapaTicket, { ...scope, status: { $ne: 'Verified_Closed' } }),
            safeCount(RndFormulationTrial, { ...scope, status: 'In_Lab_Trial' }),
            safeCount(RndFormulationTrial, { ...scope, status: 'Commercial_Ready' }),
            safeCount(CustomerCapaTicket, { ...scope, status: 'Verified_Closed' })
        ]);
        return { openCapa, activeTrials, commercialReady, capaClosed };
    } catch (e) { return {}; }
}

async function buildExportBlock(scope) {
    try {
        const month = new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 7); // PKT YYYY-MM
        const ships = await ExportShipment.find({ ...scope, datePKT: { $gte: month + '-01', $lte: month + '-31' } }).lean();
        const mtd = ships.filter(s => s.status !== 'Cancelled');
        const mtdExportRevenueUSD = Math.round(mtd.filter(s => s.currency === 'USD').reduce((a, s) => a + (Number(s.totalAmountFX) || 0), 0) * 100) / 100;
        const mtdExportRevenueFX = Math.round(mtd.reduce((a, s) => a + (Number(s.totalAmountFX) || 0), 0) * 100) / 100;
        const mtdExportRevenuePKR = Math.round(mtd.reduce((a, s) => a + (Number(s.totalAmountPKR) || 0), 0) * 100) / 100;
        const activeExportContainers = await ExportShipment.countDocuments({ ...scope, status: { $in: ['Container_Loaded_At_Warehouse', 'Customs_GD_Cleared_Gate_Out'] } });
        const mtdOrders = mtd.length;
        return { mtdExportRevenueUSD, mtdExportRevenueFX, mtdExportRevenuePKR, activeExportContainers, mtdOrders };
    } catch (e) { return {}; }
}

async function buildSecurityBlock(scope) {
    try {
        const today = new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const [visitorsInside, visitorsOverstay, contractorsActive, contractorsOnSite, patrolsToday, blacklistTotal] = await Promise.all([
            safeCount(VisitorPass, { ...scope, status: { $in: ['Inside_Premises', 'Overstay_Alert'] } }),
            safeCount(VisitorPass, { ...scope, status: 'Overstay_Alert' }),
            safeCount(ContractorEntry, { ...scope, status: 'Active_Cleared' }),
            safeCount(ContractorAttendance, { ...scope, datePKT: today, checkOutTimePKT: null }),
            safeCount(SecurityPatrolLog, { ...scope, datePKT: today }),
            safeCount(require('../models/SecurityBlacklist'), { ...scope })
        ]);
        return {
            visitorsInside, visitorsOverstay, contractorsActive, contractorsOnSite,
            onPremiseHeadcount: visitorsInside + contractorsOnSite, patrolsToday, blacklistTotal
        };
    } catch (e) { return {}; }
}

router.get('/backup', asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);
    const [employees, loans, payroll, disciplinary, customers, salesOrders, inventory, invoices, notifications, audit, visitors, contractors, patrols, blacklist] = await Promise.all([
        safeFind(EmployeeProfile, scope, { empCode: 1 }),
        safeFind(EmployeeLoan, scope, { createdAt: -1 }),
        safeFind(PayrollRun, scope, { createdAt: -1 }),
        safeFind(DisciplinaryRecord, scope, { createdAt: -1 }),
        safeFind(Customer, scope, { createdAt: -1 }),
        safeFind(SalesOrder, scope, { createdAt: -1 }),
        safeFind(Inventory, scope, { code: 1 }),
        safeFind(Invoice, scope, { createdAt: -1 }),
        safeFind(Notification, scope, { createdAt: -1 }, 500),
        safeFind(AuditLog, {}, { createdAt: -1 }, 2000),
        safeFind(VisitorPass, scope, { checkInTimePKT: -1 }),
        safeFind(ContractorEntry, scope, { createdAt: -1 }),
        safeFind(SecurityPatrolLog, scope, { timestampPKT: -1 }),
        safeFind(require('../models/SecurityBlacklist'), scope, { createdAt: -1 })
    ]);

    res.json({
        generatedAt: new Date().toISOString(),
        generatedBy: req.user.username,
        snapshot: {
            employees, loans, payroll, disciplinary, customers, salesOrders, inventory, invoices, notifications,
            security: { visitors, contractors, patrols, blacklist }
        },
        // Append-only trail - no update/delete routes exist on AuditLog.
        auditLog: { count: audit.length, immutable: true, entries: audit }
    });
}));

module.exports = router;
