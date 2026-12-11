/**
 * First-run seeding of the demo accounts the legacy front-end shipped with.
 *
 * They are stored with properly hashed passwords and are only created outside
 * production. The three GRANULAR-RBAC demo accounts (rehan / nadeem.tahir /
 * ali) are DEMO-ENSURED: if a previous seed version created one of them with
 * older credentials, the record is re-synced to the spec below so the lab
 * workflow demo always works with the documented logins.
 */
const CONFIG = require('../config');
const { User } = require('../models/User');
const EmployeeProfile = require('../models/EmployeeProfile');
const FinishedGoodsStock = require('../models/FinishedGoodsStock');
const Customer = require('../models/Customer');
const PlantAsset = require('../models/PlantAsset');
const LedgerAccount = require('../models/LedgerAccount');
const FleetAsset = require('../models/FleetAsset');
const Inventory = require('../models/Inventory');
const SafetyEquipment = require('../models/SafetyEquipment');
const MillNotice = require('../models/MillNotice');
const DepartmentSop = require('../models/DepartmentSop');
const AlertGatewayConfig = require('../models/AlertGatewayConfig');

const DEMO_USERS = [
    {
        username: 'arsal126',
        password: '639474',
        company: 'ALL',
        dept: 'Management',
        role: 'SUPERADMIN',
        viewRights: [],
        editRights: ['gate', 'inventory', 'accounts', 'crm', 'hr']
    },
    {
        username: 'ali',
        password: '639474',
        company: 'Alpha Corp (Global HQ)',
        dept: 'Warehouse',
        role: 'USER',
        viewRights: [],
        editRights: ['gate', 'inventory']
    }
];

/**
 * Granular-RBAC demo accounts - the 4-step lab requisition workflow:
 *   rehan (Lab Assistant)  -> raises requisitions, marks them received
 *   nadeem.tahir (Lab Head)-> approves Pending_Head_Approval requisitions
 *   ali (Store)            -> issues approved requisitions from stock
 */
const WORKFLOW_USERS = [
    {
        username: 'rehan',
        password: 'rehan123',
        company: 'ALL',
        dept: 'lab',
        role: 'USER',
        viewRights: ['inventory_view', 'production_view'],
        editRights: ['lab_requisition']
    },
    {
        username: 'nadeem.tahir',
        password: 'nadeem.tahir',
        company: 'ALL',
        dept: 'lab',
        role: 'USER',
        // LAB HEAD COMMAND SET: approves requisitions (lab_head), works the
        // Quality Control queue (qc / qc_view), assists the lab portal
        // (lab_requisition) and can step in at the gate sampling (corn_sample).
        // The startup re-sync migrates any older DB record to this spec.
        viewRights: ['qc_view'],
        editRights: ['lab_head', 'lab_requisition', 'qc', 'corn_sample']
    },
    {
        username: 'ali',
        password: 'ali123',
        company: 'ALL',
        dept: 'store',
        role: 'USER',
        viewRights: [],
        editRights: ['inventory']
    },
    // MATCO WORKFLOW actors:
    //   adeel (Procurement) -> marks head-approved Purchase Demands as Ordered
    //   ahmad (Gatekeeper)  -> logs inward entries with a Material Type
    //
    // PROCUREMENT DEPARTMENT - 4-tier hierarchy (all dept 'procurement'):
    //   tariq.mahmood (Head)          -> approves CS, POs > 100k, vendors/blacklist
    //   adeel (Senior Officer)        -> demands, 3-vendor CS, POs up to PKR 100k
    //   usman.khalid (Commodity Buyer)-> corn/husk/shells buying + daily mandi rates
    //   hamza.rizvi (Vendor & GRN)    -> vendor onboarding + PO-to-GRN tracking
    {
        username: 'tariq.mahmood',
        password: 'tariq123',
        company: 'ALL',
        dept: 'procurement',
        jobTitle: 'Head of Procurement',
        role: 'USER',
        viewRights: ['procurement_view'],
        editRights: ['procurement', 'procurement_head', 'vendor_manage']
    },
    {
        username: 'adeel',
        password: 'adeel123',
        company: 'ALL',
        dept: 'procurement',
        jobTitle: 'Senior Procurement Officer',
        role: 'USER',
        viewRights: ['procurement_view'],
        editRights: ['procurement', 'po_create', 'rfq_manage']
    },
    {
        username: 'usman.khalid',
        password: 'usman123',
        company: 'ALL',
        dept: 'procurement',
        jobTitle: 'Grain & Commodity Buyer',
        role: 'USER',
        viewRights: ['procurement_view'],
        editRights: ['procurement', 'commodity_rates']
    },
    {
        username: 'hamza.rizvi',
        password: 'hamza123',
        company: 'ALL',
        dept: 'procurement',
        jobTitle: 'Vendor & GRN Coordinator',
        role: 'USER',
        viewRights: ['procurement_view'],
        editRights: ['procurement', 'vendor_onboard', 'grn_verify']
    },
    {
        username: 'ahmad',
        password: 'ahmad123',
        company: 'ALL',
        dept: 'gate',
        role: 'USER',
        viewRights: [],
        editRights: ['gate']
    },
    // CORN PROCUREMENT (Starch Division) actors:
    //   bilal (Warehouse Manager) -> allocates Silo/Platform/Stacks, starts
    //                                and completes unloading
    //   sampleman (Sample Man)    -> logs trucks, takes the 3kg Sample 1,
    //                                can HOLD/STOP unloading on Sample 2
    {
        username: 'bilal',
        password: 'bilal123',
        company: 'ALL',
        dept: 'warehouse',
        role: 'USER',
        viewRights: [],
        editRights: ['warehouse']
    },
    {
        username: 'sampleman',
        password: 'sample123',
        company: 'ALL',
        dept: 'lab',
        role: 'USER',
        // STRICT ISOLATION: corn_sample ONLY - no inventory, requisition,
        // store or reports rights of any kind (the startup re-sync below
        // strips anything else every boot; requireStoreAccess on the backend
        // 403s his store reads and the frontend hides the whole module).
        viewRights: [],
        editRights: ['corn_sample']
    },
    // HR & PAYROLL (Starch Division) - 3-tier HR department hierarchy:
    {
        username: 'zainab.hr',
        password: 'zainab123',
        company: 'ALL',
        dept: 'hr',
        jobTitle: 'HR Manager',
        role: 'USER',
        viewRights: ['hr_view'],
        editRights: ['hr', 'hr_head', 'payroll_approve', 'employee_manage']
    },
    {
        username: 'kamran.hr',
        password: 'kamran123',
        company: 'ALL',
        dept: 'hr',
        jobTitle: 'Payroll & Attendance Officer',
        role: 'USER',
        viewRights: ['hr_view'],
        editRights: ['hr', 'shift_roster', 'payroll_generate', 'loan_manage']
    },
    {
        username: 'sana.hr',
        password: 'sana123',
        company: 'ALL',
        dept: 'hr',
        jobTitle: 'HR Coordinator / Timekeeper',
        role: 'USER',
        viewRights: ['hr_view'],
        editRights: ['hr', 'attendance_mark', 'employee_onboard']
    }
];

/**
 * PRODUCTION, STARCH PROCESSING & BOILER OPERATIONS (Starch Division) - 3-tier:
 *   faisal.prod (Production Manager)     -> approves plans, finalizes yields, signs off
 *   omer.prod   (Shift Process Engineer) -> logs crushing batches, FG output, process params
 *   yasir.boiler (Boiler & Utilities)    -> logs fuel consumption, pressure, running hours
 */
const PRODUCTION_USERS = [
    {
        username: 'faisal.prod',
        password: 'faisal123',
        company: 'ALL',
        dept: 'production',
        jobTitle: 'Production Manager',
        role: 'USER',
        viewRights: ['production_view'],
        editRights: ['production', 'production_head', 'batch_approve']
    },
    {
        username: 'omer.prod',
        password: 'omer123',
        company: 'ALL',
        dept: 'production',
        jobTitle: 'Shift Process Engineer',
        role: 'USER',
        viewRights: ['production_view'],
        editRights: ['production', 'batch_create', 'silo_consume']
    },
    {
        username: 'yasir.boiler',
        password: 'yasir123',
        company: 'ALL',
        dept: 'production',
        jobTitle: 'Boiler & Utilities Supervisor',
        role: 'USER',
        viewRights: ['production_view'],
        editRights: ['production', 'boiler_log']
    }
];

/**
 * SALES, CUSTOMER ORDERS & OUTWARD DISPATCH (Starch Division) - 3-tier:
 *   imran.sales (Sales Manager)           -> customers, credit limits, approve SO, override holds
 *   saad.sales (Sales & Order Executive)   -> create SOs, check FG availability
 *   hassan.dispatch (Dispatch & Logistics) -> assign trucks, issue loading slips
 */
const SALES_USERS = [
    {
        username: 'imran.sales',
        password: 'imran123',
        company: 'ALL',
        dept: 'sales',
        jobTitle: 'Sales Manager',
        role: 'USER',
        viewRights: ['sales_view'],
        editRights: ['sales', 'sales_head', 'customer_manage', 'so_approve']
    },
    {
        username: 'saad.sales',
        password: 'saad123',
        company: 'ALL',
        dept: 'sales',
        jobTitle: 'Sales & Order Executive',
        role: 'USER',
        viewRights: ['sales_view'],
        editRights: ['sales', 'so_create']
    },
    {
        username: 'hassan.dispatch',
        password: 'hassan123',
        company: 'ALL',
        dept: 'sales',
        jobTitle: 'Dispatch & Logistics Coordinator',
        role: 'USER',
        viewRights: ['sales_view'],
        editRights: ['sales', 'dispatch_plan']
    }
];

/**
 * PLANT MAINTENANCE & ENGINEERING (Starch Division) - 3-tier:
 *   waqas.maint (Chief Maintenance Engineer) -> assets, approve spares, PM, close tickets
 *   haris.mech (Mechanical Technician)       -> breakdown tickets, PM, spare requests
 *   zubair.elec (Electrical Technician)      -> breakdown tickets, PM, spare requests
 */
const MAINTENANCE_USERS = [
    {
        username: 'waqas.maint',
        password: 'waqas123',
        company: 'ALL',
        dept: 'maintenance',
        jobTitle: 'Chief Maintenance Engineer',
        role: 'USER',
        viewRights: ['maintenance_view'],
        editRights: ['maintenance', 'maintenance_head', 'maint_approve']
    },
    {
        username: 'haris.mech',
        password: 'haris123',
        company: 'ALL',
        dept: 'maintenance',
        jobTitle: 'Mechanical & Millwright Technician',
        role: 'USER',
        viewRights: ['maintenance_view'],
        editRights: ['maintenance', 'ticket_work', 'spare_request']
    },
    {
        username: 'zubair.elec',
        password: 'zubair123',
        company: 'ALL',
        dept: 'maintenance',
        jobTitle: 'Electrical & Instrumentation Technician',
        role: 'USER',
        viewRights: ['maintenance_view'],
        editRights: ['maintenance', 'ticket_work', 'spare_request']
    }
];

/**
 * FINANCE & COST ACCOUNTING (Starch Division) - 3-tier:
 *   farhan.cfo (CFO)               -> approve vouchers, disburse payroll, P&L
 *   noman.acc (Senior Accounts)     -> 3-way match, AP, bank/cash vouchers
 *   ayesha.ar (Receivables/Costing)-> customer receipts, receivables, batch costing
 */
const FINANCE_USERS = [
    {
        username: 'farhan.cfo',
        password: 'farhan123',
        company: 'ALL',
        dept: 'finance',
        jobTitle: 'Chief Financial Officer (CFO)',
        role: 'USER',
        viewRights: ['finance_view'],
        editRights: ['finance', 'finance_head', 'voucher_approve', 'payroll_disburse']
    },
    {
        username: 'noman.acc',
        password: 'noman123',
        company: 'ALL',
        dept: 'finance',
        jobTitle: 'Senior Accounts & Payables Officer',
        role: 'USER',
        viewRights: ['finance_view'],
        editRights: ['finance', 'ap_manage', 'voucher_create']
    },
    {
        username: 'ayesha.ar',
        password: 'ayesha.ar',
        company: 'ALL',
        dept: 'finance',
        jobTitle: 'Receivables & Cost Accountant',
        role: 'USER',
        viewRights: ['finance_view'],
        editRights: ['finance', 'ar_manage', 'costing_view']
    }
];

/**
 * FLEET & DIESEL (Starch Division) - 2-tier:
 *   kamran.fleet (Fleet & Logistics Manager) -> assets, fuel audit, hire approval
 *   rashid.fuel (Diesel Pump & Trip Supervisor) -> fuel issue, trip logs
 */
const FLEET_USERS = [
    {
        username: 'kamran.fleet',
        password: 'kamran.f123',
        company: 'ALL',
        dept: 'fleet',
        jobTitle: 'Fleet & Logistics Manager',
        role: 'USER',
        viewRights: ['fleet_view'],
        editRights: ['fleet', 'fleet_head', 'vehicle_manage', 'fuel_audit']
    },
    {
        username: 'rashid.fuel',
        password: 'rashid123',
        company: 'ALL',
        dept: 'fleet',
        jobTitle: 'Diesel Pump & Trip Supervisor',
        role: 'USER',
        viewRights: ['fleet_view'],
        editRights: ['fleet', 'fuel_issue', 'trip_log']
    }
];

/**
 * EHS & SAFETY (Starch Division) - 2-tier:
 *   tariq.ehs (EHS & Compliance Manager) -> permits, compliance, incidents
 *   salman.safety (Safety & ETP Inspector) -> ETP logs, incidents, PPE requests
 */
const EHS_USERS = [
    {
        username: 'tariq.ehs',
        password: 'tariq.e123',
        company: 'ALL',
        dept: 'ehs',
        jobTitle: 'EHS & Compliance Manager',
        role: 'USER',
        viewRights: ['ehs_view'],
        editRights: ['ehs', 'ehs_head', 'compliance_approve', 'permit_issue']
    },
    {
        username: 'salman.safety',
        password: 'salman123',
        company: 'ALL',
        dept: 'ehs',
        jobTitle: 'Safety & ETP Inspector',
        role: 'USER',
        viewRights: ['ehs_view'],
        editRights: ['ehs', 'etp_log', 'incident_report', 'ppe_request']
    }
];

async function seedUsers() {
    if (!CONFIG.SEED_DEMO_USERS) {
        console.log('[SEED] Skipped (production or SEED_DEMO_USERS=false).');
        return;
    }

    for (const demoUser of DEMO_USERS) {
        // Check-then-insert rather than an upsert: Mongoose's updateOne() does
        // NOT fire the pre('save') hook, so an upsert would happily store the
        // password in PLAINTEXT. new User().save() always runs the bcrypt hook.
        // eslint-disable-next-line no-await-in-loop
        const existing = await User.findOne({ username: demoUser.username }).select('_id');

        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(demoUser).save();
            console.log(`[SEED] Created demo user "${demoUser.username}" (${demoUser.role}).`);
        }
    }

    // The lab workflow accounts MUST match the documented demo credentials, so
    // they are synced (created if missing, credentials/granular rights
    // refreshed if a prior seed created them with an older shape).
    for (const workflowUser of WORKFLOW_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: workflowUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(workflowUser).save();
            console.log(`[SEED] Created workflow user "${workflowUser.username}" (dept: ${workflowUser.dept}).`);
        } else {
            existing.password = workflowUser.password;   // bcrypt hook re-hashes
            existing.company = workflowUser.company;
            existing.dept = workflowUser.dept;
            existing.viewRights = workflowUser.viewRights;
            existing.editRights = workflowUser.editRights;
            if (workflowUser.jobTitle) existing.jobTitle = workflowUser.jobTitle;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced workflow user "${workflowUser.username}" to the demo spec.`);
        }
    }

    // Production / Starch Division accounts are DEMO-ENSURED too.
    for (const prodUser of PRODUCTION_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: prodUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(prodUser).save();
            console.log(`[SEED] Created production user "${prodUser.username}" (dept: ${prodUser.dept}).`);
        } else {
            existing.password = prodUser.password;
            existing.company = prodUser.company;
            existing.dept = prodUser.dept;
            existing.jobTitle = prodUser.jobTitle;
            existing.role = prodUser.role;
            existing.viewRights = prodUser.viewRights;
            existing.editRights = prodUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced production user "${prodUser.username}" to the demo spec.`);
        }
    }

    // Sales & Dispatch accounts are DEMO-ENSURED too.
    for (const salesUser of SALES_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: salesUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(salesUser).save();
            console.log(`[SEED] Created sales user "${salesUser.username}" (dept: ${salesUser.dept}).`);
        } else {
            existing.password = salesUser.password;
            existing.company = salesUser.company;
            existing.dept = salesUser.dept;
            existing.jobTitle = salesUser.jobTitle;
            existing.role = salesUser.role;
            existing.viewRights = salesUser.viewRights;
            existing.editRights = salesUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced sales user "${salesUser.username}" to the demo spec.`);
        }
    }

    // Maintenance & Engineering accounts are DEMO-ENSURED too.
    for (const maintUser of MAINTENANCE_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: maintUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(maintUser).save();
            console.log(`[SEED] Created maintenance user "${maintUser.username}" (dept: ${maintUser.dept}).`);
        } else {
            existing.password = maintUser.password;
            existing.company = maintUser.company;
            existing.dept = maintUser.dept;
            existing.jobTitle = maintUser.jobTitle;
            existing.role = maintUser.role;
            existing.viewRights = maintUser.viewRights;
            existing.editRights = maintUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced maintenance user "${maintUser.username}" to the demo spec.`);
        }
    }

    // Finance & Cost Accounting accounts are DEMO-ENSURED too.
    for (const finUser of FINANCE_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: finUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(finUser).save();
            console.log(`[SEED] Created finance user "${finUser.username}" (dept: ${finUser.dept}).`);
        } else {
            existing.password = finUser.password;
            existing.company = finUser.company;
            existing.dept = finUser.dept;
            existing.jobTitle = finUser.jobTitle;
            existing.role = finUser.role;
            existing.viewRights = finUser.viewRights;
            existing.editRights = finUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced finance user "${finUser.username}" to the demo spec.`);
        }
    }

    // Fleet & Diesel accounts are DEMO-ENSURED too.
    for (const fleetUser of FLEET_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: fleetUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(fleetUser).save();
            console.log(`[SEED] Created fleet user "${fleetUser.username}" (dept: ${fleetUser.dept}).`);
        } else {
            existing.password = fleetUser.password;
            existing.company = fleetUser.company;
            existing.dept = fleetUser.dept;
            existing.jobTitle = fleetUser.jobTitle;
            existing.role = fleetUser.role;
            existing.viewRights = fleetUser.viewRights;
            existing.editRights = fleetUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced fleet user "${fleetUser.username}" to the demo spec.`);
        }
    }

    // EHS & Safety accounts are DEMO-ENSURED too.
    for (const ehsUser of EHS_USERS) {
        // eslint-disable-next-line no-await-in-loop
        let existing = await User.findOne({ username: ehsUser.username });
        if (!existing) {
            // eslint-disable-next-line no-await-in-loop
            await new User(ehsUser).save();
            console.log(`[SEED] Created ehs user "${ehsUser.username}" (dept: ${ehsUser.dept}).`);
        } else {
            existing.password = ehsUser.password;
            existing.company = ehsUser.company;
            existing.dept = ehsUser.dept;
            existing.jobTitle = ehsUser.jobTitle;
            existing.role = ehsUser.role;
            existing.viewRights = ehsUser.viewRights;
            existing.editRights = ehsUser.editRights;
            // eslint-disable-next-line no-await-in-loop
            await existing.save();
            console.log(`[SEED] Re-synced ehs user "${ehsUser.username}" to the demo spec.`);
        }
    }

    const total = await User.countDocuments();
    console.log(`[SEED] Demo users ensured. Users in database: ${total}`);
    console.log('[SEED] WARNING: demo accounts use known demo passwords - rotate them before production.');
}

async function seedFinishedGoods() {
    try {
        for (const p of FinishedGoodsStock.SEED_PRODUCTS) {
            // eslint-disable-next-line no-await-in-loop
            const exists = await FinishedGoodsStock.findOne({ productCode: p.productCode });
            if (!exists) {
                // eslint-disable-next-line no-await-in-loop
                await new FinishedGoodsStock(p).save();
            }
        }
        console.log('[SEED] Finished goods stock ensured.');
    } catch (e) {
        console.warn('[SEED] Finished goods seed failed:', e.message);
    }
}

/**
 * Auto-seed an EmployeeProfile for every existing system user that does not
 * already have one, so the HR directory is never empty on a fresh install.
 */
async function seedEmployeeProfiles() {
    try {
        const users = await User.find({}).lean();
        let created = 0;
        for (const u of users) {
            const exists = await EmployeeProfile.findOne({ userId: u._id });
            if (exists) continue;
            const byUsername = u.username ? await EmployeeProfile.findOne({ username: u.username }) : null;
            if (byUsername) continue;
            const seq = await EmployeeProfile.countDocuments();
            const empCode = `EMP-2026-${String(seq + 1).padStart(3, '0')}`;
            const shift = u.dept === 'production' ? 'Shift A: Morning (08:00-16:00)' : 'Shift A: Morning (08:00-16:00)';
            await new EmployeeProfile({
                userId: u._id,
                username: u.username,
                empCode,
                fullName: u.username.replace(/\./g, ' '),
                fatherName: '',
                cnic: '',
                cnicExpiryDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
                phone: '',
                emergencyContact: '',
                department: u.dept || 'general',
                designation: u.jobTitle || (u.role === 'SUPERADMIN' ? 'Super Admin' : 'Staff'),
                employmentType: 'Permanent',
                joiningDate: new Date(),
                bankName: 'HBL',
                ibanOrAccount: '',
                assignedShift: shift,
                basicSalary: 60000,
                houseRentAllowance: 12000,
                medicalAllowance: 5000,
                conveyanceAllowance: 3000,
                nightShiftAllowance: 3000,
                overtimeHourlyRate: 500,
                leaveBalances: { casual: 12, sick: 10, annual: 14 },
                status: 'Active',
                company: u.company || null
            }).save();
            created++;
        }

        // 5 non-portal plant floor workers (Boiler Helpers & Bag Loaders)
        const plantWorkers = [
            { fullName: 'Akram Boiler Helper', department: 'production', designation: 'Boiler Helper', employmentType: 'Daily Wage', assignedShift: 'Shift C: Night (00:00-08:00)', basicSalary: 25000 },
            { fullName: 'Rashid Boiler Helper', department: 'production', designation: 'Boiler Helper', employmentType: 'Daily Wage', assignedShift: 'Shift B: Evening (16:00-00:00)', basicSalary: 25000 },
            { fullName: 'Imran Bag Loader', department: 'warehouse', designation: 'Bag Loader', employmentType: 'Daily Wage', assignedShift: 'Shift A: Morning (08:00-16:00)', basicSalary: 22000 },
            { fullName: 'Naeem Bag Loader', department: 'warehouse', designation: 'Bag Loader', employmentType: 'Contract', assignedShift: 'Shift A: Morning (08:00-16:00)', basicSalary: 28000 },
            { fullName: 'Zahid Bag Loader', department: 'warehouse', designation: 'Bag Loader', employmentType: 'Daily Wage', assignedShift: 'Shift B: Evening (16:00-00:00)', basicSalary: 22000 }
        ];
        for (const w of plantWorkers) {
            const exists = await EmployeeProfile.findOne({ fullName: w.fullName });
            if (exists) continue;
            const seq = await EmployeeProfile.countDocuments();
            const empCode = `EMP-2026-${String(seq + 1).padStart(3, '0')}`;
            await new EmployeeProfile({
                userId: null,
                username: '',
                empCode,
                fullName: w.fullName,
                fatherName: '',
                cnic: '',
                cnicExpiryDate: new Date(Date.now() + 180 * 24 * 60 * 60 * 1000),
                phone: '',
                emergencyContact: '',
                department: w.department,
                designation: w.designation,
                employmentType: w.employmentType,
                joiningDate: new Date(),
                bankName: 'Cash',
                ibanOrAccount: '',
                assignedShift: w.assignedShift,
                basicSalary: w.basicSalary,
                houseRentAllowance: 0,
                medicalAllowance: 0,
                conveyanceAllowance: 0,
                nightShiftAllowance: 3000,
                overtimeHourlyRate: 300,
                leaveBalances: { casual: 6, sick: 6, annual: 7 },
                status: 'Active',
                company: null
            }).save();
            created++;
        }

        if (created) console.log(`[SEED] Auto-seeded ${created} employee profile(s).`);
    } catch (e) {
        console.warn('[SEED] Employee profile auto-seed failed:', e.message);
    }
}

async function seedCustomers() {
    try {
        const count = await Customer.countDocuments();
        if (count === 0) {
            for (const c of Customer.SEED_CUSTOMERS) {
                // eslint-disable-next-line no-await-in-loop
                await new Customer(c).save();
            }
            console.log('[SEED] Sample customers seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Customer seed failed:', e.message);
    }
}

async function seedPlantAssets() {
    try {
        const count = await PlantAsset.countDocuments();
        if (count === 0) {
            for (const a of PlantAsset.SEED_ASSETS) {
                // eslint-disable-next-line no-await-in-loop
                await new PlantAsset(a).save();
            }
            console.log('[SEED] Plant assets seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Plant asset seed failed:', e.message);
    }
}

async function seedLedgerAccounts() {
    try {
        const count = await LedgerAccount.countDocuments();
        if (count === 0) {
            for (const a of LedgerAccount.SEED_ACCOUNTS) {
                // eslint-disable-next-line no-await-in-loop
                await new LedgerAccount(a).save();
            }
            console.log('[SEED] Ledger accounts seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Ledger seed failed:', e.message);
    }
}

async function seedFleetAssets() {
    try {
        const count = await FleetAsset.countDocuments();
        if (count === 0) {
            for (const a of FleetAsset.SEED_ASSETS) {
                // eslint-disable-next-line no-await-in-loop
                await new FleetAsset(a).save();
            }
            console.log('[SEED] Fleet assets seeded.');
        }
        // ensure diesel inventory item
        const inv = await Inventory.findOne({ code: '401' });
        if (!inv) {
            await new Inventory({ code: '401', sku: 'High Speed Diesel (Liters)', category: 'Fuel', rack: 'Tank', qty: 5000, minQty: 1000, price: 0 }).save();
            console.log('[SEED] Diesel inventory item seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Fleet seed failed:', e.message);
    }
}

async function seedEhsAssets() {
    try {
        const count = await SafetyEquipment.countDocuments();
        if (count === 0) {
            for (const e of SafetyEquipment.SEED_EQUIPMENT) {
                // eslint-disable-next-line no-await-in-loop
                await new SafetyEquipment(e).save();
            }
            console.log('[SEED] Safety equipment seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Safety equipment seed failed:', e.message);
    }
}

async function seedCommRights() {
    const publishList = ['nadeem.tahir', 'tariq.mahmood', 'zainab.hr', 'faisal.prod', 'imran.sales', 'waqas.maint', 'farhan.cfo', 'kamran.fleet', 'tariq.ehs', 'bilal', 'ali'];
    const handoverList = ['ahmad', 'sampleman', 'rehan', 'omer.prod', 'yasir.boiler', 'haris.mech', 'zubair.elec', 'salman.safety', 'rashid.fuel', 'nadeem.tahir', 'tariq.mahmood', 'zainab.hr', 'faisal.prod', 'imran.sales', 'waqas.maint', 'farhan.cfo', 'kamran.fleet', 'tariq.ehs', 'bilal', 'ali'];
    const User = require('../models/User').User;
    const users = await User.find({});
    for (const u of users) {
        let changed = false;
        if (publishList.includes(u.username) && !(u.editRights || []).includes('comm_publish')) {
            u.editRights = [...(u.editRights || []), 'comm_publish'];
            changed = true;
        }
        if (handoverList.includes(u.username) && !(u.editRights || []).includes('handover_log')) {
            u.editRights = [...(u.editRights || []), 'handover_log'];
            changed = true;
        }
        if (changed) await u.save();
    }
}

async function seedCommNotices() {
    try {
        if (await MillNotice.countDocuments() === 0) {
            for (const n of MillNotice.SEED_NOTICES) {
                // eslint-disable-next-line no-await-in-loop
                await new MillNotice({ ...n, postedBy: 'arsal126', postedByRole: 'SUPERADMIN', postedAtPKT: new Date() }).save();
            }
            console.log('[SEED] Notices seeded.');
        }
        if (await DepartmentSop.countDocuments() === 0) {
            for (const s of DepartmentSop.SEED_SOPS) {
                // eslint-disable-next-line no-await-in-loop
                await new DepartmentSop(s).save();
            }
            console.log('[SEED] SOPs seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Comm seed failed:', e.message);
    }
}

async function seedAlertGateway() {
    try {
        if (await AlertGatewayConfig.countDocuments() === 0) {
            await AlertGatewayConfig.create(AlertGatewayConfig.SEED);
            console.log('[SEED] Alert gateway config seeded.');
        }
    } catch (e) {
        console.warn('[SEED] Alert gateway seed failed:', e.message);
    }
}

async function seedHrUsers() {
    const hrDefs = [
        { username: 'zainab.hr', password: 'zainab123', company: 'ALL', dept: 'hr', jobTitle: 'HR Manager', viewRights: ['hr_view'], editRights: ['hr', 'hr_head', 'payroll_approve', 'employee_manage'] },
        { username: 'kamran.hr', password: 'kamran123', company: 'ALL', dept: 'hr', jobTitle: 'Payroll & Attendance Officer', viewRights: ['hr_view'], editRights: ['hr', 'shift_roster', 'payroll_generate', 'loan_manage'] },
        { username: 'sana.hr', password: 'sana123', company: 'ALL', dept: 'hr', jobTitle: 'HR Coordinator / Timekeeper', viewRights: ['hr_view'], editRights: ['hr', 'attendance_mark', 'employee_onboard'] }
    ];
    try {
        const { User } = require('../models/User');
        for (const d of hrDefs) {
            let u = await User.findOne({ username: d.username });
            if (!u) {
                u = new User({ username: d.username, password: d.password, company: d.company, dept: d.dept, jobTitle: d.jobTitle, role: 'USER', viewRights: d.viewRights, editRights: d.editRights });
                await u.save();
            } else {
                let changed = false;
                if (u.jobTitle !== d.jobTitle) { u.jobTitle = d.jobTitle; changed = true; }
                if (JSON.stringify(u.viewRights) !== JSON.stringify(d.viewRights)) { u.viewRights = d.viewRights; changed = true; }
                if (JSON.stringify(u.editRights) !== JSON.stringify(d.editRights)) { u.editRights = d.editRights; changed = true; }
                if (changed) await u.save();
            }
        }
        console.log('[SEED] HR 3-tier users ensured.');
    } catch (e) {
        console.warn('[SEED] HR user seed failed:', e.message);
    }
}

async function seedAll() {
    await seedUsers();
    await seedEmployeeProfiles();
    await seedFinishedGoods();
    await seedCustomers();
    await seedPlantAssets();
    await seedLedgerAccounts();
    await seedFleetAssets();
    await seedEhsAssets();
    await seedCommRights();
    await seedCommNotices();
    await seedAlertGateway();
    await seedHrUsers();
    await seedSecurityUsers();
    await seedSecurityBlacklists();
    await seedExportUsers();
    await seedExportBuyers();
    await seedRndUsers();
}

// ---------------------------------------------------------------------------
// SECURITY & GATE PASS MANAGEMENT - 2-tier hierarchy (dept 'security')
// ---------------------------------------------------------------------------
const SECURITY_USERS = [
    {
        username: 'majid.sec',
        password: 'majid123',
        company: 'ALL',
        dept: 'security',
        jobTitle: 'Chief Security Officer (CSO)',
        role: 'USER',
        viewRights: ['security_view'],
        editRights: ['security', 'security_head', 'contractor_approve', 'blacklist_manage']
    },
    {
        username: 'bilal.guard',
        password: 'bilal.g123',
        company: 'ALL',
        dept: 'security',
        jobTitle: 'Main Gate Security Supervisor',
        role: 'USER',
        viewRights: ['security_view'],
        editRights: ['security', 'visitor_checkin', 'badge_issue']
    }
];

async function seedSecurityUsers() {
    for (const su of SECURITY_USERS) {
        let existing = await User.findOne({ username: su.username });
        if (!existing) {
            await new User(su).save();
            console.log(`[SEED] Created security user "${su.username}" (dept: security).`);
        } else {
            existing.password = su.password;
            existing.company = su.company;
            existing.dept = su.dept;
            existing.jobTitle = su.jobTitle;
            existing.role = su.role;
            existing.viewRights = su.viewRights;
            existing.editRights = su.editRights;
            await existing.save();
            console.log(`[SEED] Re-synced security user "${su.username}" to the demo spec.`);
        }
    }
}

async function seedSecurityBlacklists() {
    const SecurityBlacklist = require('../models/SecurityBlacklist');
    const sample = { cnic: '33100-9999999-9', personName: 'Blocked Individual (seed)', reason: 'Security blacklist seed sample', flaggedBy: 'seed' };
    const exists = await SecurityBlacklist.findOne({ cnic: sample.cnic });
    if (!exists) { await new SecurityBlacklist(sample).save(); console.log('[SEED] Security blacklist sample seeded.'); }
}

async function seedExportUsers() {
    const EXPORT_USERS = [
        { username: 'usman.export', password: 'usman.e123', company: 'ALL', dept: 'export', jobTitle: 'Export & International Trade Manager', role: 'USER', viewRights: ['export_view'], editRights: ['export', 'export_head', 'pi_approve', 'shipment_clear'] },
        { username: 'hina.doc', password: 'hina123', company: 'ALL', dept: 'export', jobTitle: 'Export Documentation & Logistics Officer', role: 'USER', viewRights: ['export_view'], editRights: ['export', 'pi_create', 'doc_prepare'] }
    ];
    for (const eu of EXPORT_USERS) {
        let existing = await User.findOne({ username: eu.username });
        if (!existing) { await new User(eu).save(); console.log(`[SEED] Created export user "${eu.username}" (dept: export).`); }
        else { existing.password = eu.password; existing.company = eu.company; existing.dept = eu.dept; existing.jobTitle = eu.jobTitle; existing.role = eu.role; existing.viewRights = eu.viewRights; existing.editRights = eu.editRights; await existing.save(); console.log(`[SEED] Re-synced export user "${eu.username}" to the demo spec.`); }
    }
}

async function seedRndUsers() {
    const RND_USERS = [
        { username: 'dr.kamran.rnd', password: 'kamran.r123', company: 'ALL', dept: 'rnd', jobTitle: 'Head of R&D & Product Innovation', role: 'USER', viewRights: ['rnd_view'], editRights: ['rnd', 'rnd_head', 'formula_approve', 'capa_close'] },
        { username: 'sara.rnd', password: 'sara123', company: 'ALL', dept: 'rnd', jobTitle: 'Food Technologist & Formulation Specialist', role: 'USER', viewRights: ['rnd_view'], editRights: ['rnd', 'trial_create', 'capa_log'] }
    ];
    for (const ru of RND_USERS) {
        let existing = await User.findOne({ username: ru.username });
        if (!existing) { await new User(ru).save(); console.log(`[SEED] Created R&D user "${ru.username}" (dept: rnd).`); }
        else { existing.password = ru.password; existing.company = ru.company; existing.dept = ru.dept; existing.jobTitle = ru.jobTitle; existing.role = ru.role; existing.viewRights = ru.viewRights; existing.editRights = ru.editRights; await existing.save(); console.log(`[SEED] Re-synced R&D user "${ru.username}" to the demo spec.`); }
    }
}

async function seedExportBuyers() {
    const ExportBuyer = require('../models/ExportBuyer');
    const count = await ExportBuyer.countDocuments();
    if (count > 0) return;
    const seeds = [
        { companyName: 'Al-Marai Food Industries', country: 'Saudi Arabia', portOfDischarge: 'Jeddah', contactPerson: 'Procurement', email: 'procurement@almarai.example', currency: 'USD', paymentTerm: 'Irrevocable LC', status: 'Active' },
        { companyName: 'Jebel Ali Confectionery LLC', country: 'UAE', portOfDischarge: 'Jebel Ali', contactPerson: 'Buying', email: 'buying@jebelali.example', currency: 'USD', paymentTerm: '100% Advance TT', status: 'Active' }
    ];
    for (const s of seeds) { await new ExportBuyer(s).save(); }
    console.log('[SEED] Export buyers seeded.');
}

module.exports = { DEMO_USERS, WORKFLOW_USERS, PRODUCTION_USERS, seedUsers, seedEmployeeProfiles, seedFinishedGoods, seedAll, SECURITY_USERS };