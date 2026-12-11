/**
 * User account.
 *
 * The password is stored ONLY as a bcrypt hash (enforced by the pre('save')
 * hook) and is `select: false`, so it is excluded from every query unless a
 * handler explicitly asks for it with .select('+password').
 *
 * GRANULAR RBAC (enterprise model):
 *   viewRights  - READ-ONLY module access.  Keys are "<module>_view"
 *                 (e.g. 'inventory_view' can see stock but never writes it).
 *   editRights  - FULL module access.       Keys are the bare module names
 *                 (e.g. 'inventory' can add / deduct / delete stock), plus the
 *                 lab workflow rights 'lab_requisition' (assistant) and
 *                 'lab_head' (approve requisitions).
 *
 * The legacy `rights` array is kept as a compatibility MIRROR: it is always
 * re-computed on save as the union of view + edit rights, so every existing
 * reader (JWT payload, hasRight, older clients) keeps working unchanged while
 * the granular arrays are the source of truth.
 */
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const CONFIG = require('../config');

/** Read-only permission keys (one per module). Includes the lab workflow
 * view keys and the Quality Control view key so ticking "Manage/Edit" on a
 * module (which auto-implies "<key>_view") never fails the schema validator. */
const VIEW_RIGHTS = [
    'gate_view', 'inventory_view', 'accounts_view', 'crm_view',
    'hr_view', 'sales_view', 'procurement_view', 'production_view',
    'lab_requisition_view', 'lab_head_view', 'qc_view',
    'maintenance_view', 'finance_view', 'costing_view', 'fleet_view', 'ehs_view',
    // SECURITY & GATE PASS MANAGEMENT:
    'security_view',
    // EXPORT & INTERNATIONAL TRADE:
    'export_view',
    // R&D & CUSTOMER CAPA:
    'rnd_view'
];

/** Full-access (edit/manage) permission keys, including lab workflow rights,
 *  Quality Control and the Corn Procurement (Starch Division) workflow rights. */
const EDIT_RIGHTS = [
    'gate', 'inventory', 'accounts', 'crm', 'hr', 'sales',
    'procurement', 'production', 'lab_requisition', 'lab_head',
    'warehouse', 'corn_sample', 'qc',
    // HR & PAYROLL - 3-tier departmental hierarchy:
    'hr_head', 'payroll_approve', 'employee_manage',
    'shift_roster', 'payroll_generate', 'loan_manage',
    'attendance_mark', 'employee_onboard',
    // PROCUREMENT DEPARTMENT - 4-tier hierarchy (Head / Officer / Buyer /
    // Vendor & GRN Coordinator). Every key is a granular permission:
    'procurement_head', 'vendor_manage', 'po_create', 'rfq_manage',
    'commodity_rates', 'vendor_onboard', 'grn_verify',
    // PRODUCTION / STARCH DIVISION (Production, Starch Processing & Boiler):
    'production_head', 'batch_approve', 'batch_create', 'silo_consume', 'boiler_log',
    // SALES & DISPATCH (Starch Division):
    'sales_head', 'customer_manage', 'so_approve', 'so_create', 'dispatch_plan',
    // PLANT MAINTENANCE & ENGINEERING (Starch Division):
    'maintenance', 'maintenance_head', 'maint_approve', 'ticket_work', 'spare_request',
    // FINANCE & COST ACCOUNTING (Starch Division):
    'finance', 'finance_head', 'voucher_approve', 'payroll_disburse', 'ap_manage', 'voucher_create', 'ar_manage', 'costing_view',
    // FLEET & DIESEL (Starch Division):
    'fleet', 'fleet_head', 'vehicle_manage', 'fuel_audit', 'fuel_issue', 'trip_log',
    // EHS & SAFETY (Starch Division):
    'ehs', 'ehs_head', 'compliance_approve', 'permit_issue', 'etp_log', 'incident_report', 'ppe_request',
    // COMMUNICATIONS / NOTICEBOARD:
    'comm_publish', 'handover_log',
    // SECURITY & GATE PASS MANAGEMENT (2-tier):
    'security', 'security_head', 'contractor_approve', 'blacklist_manage',
    'visitor_checkin', 'badge_issue',
    // EXPORT & INTERNATIONAL TRADE (2-tier):
    'export', 'export_head', 'pi_approve', 'shipment_clear',
    'pi_create', 'doc_prepare',
    // R&D & CUSTOMER CAPA (2-tier):
    'rnd', 'rnd_head', 'formula_approve', 'capa_close',
    'trial_create', 'capa_log'
];

const userSchema = new mongoose.Schema({
    username: {
        type: String,
        required: [true, 'username is required'],
        unique: true,
        trim: true,
        lowercase: true,
        index: true
    },
    password: {
        type: String,
        required: [true, 'password is required'],
        select: false
    },
    company: { type: String, default: 'ALL', trim: true },
    dept: { type: String, default: 'General', trim: true },
    // Designation shown in the header / org charts (e.g. 'Head of Procurement').
    jobTitle: { type: String, default: '', trim: true, maxLength: 120 },
    role: {
        type: String,
        enum: ['SUPERADMIN', 'USER'],
        default: 'USER'
    },
    // GRANULAR RBAC --------------------------------------------------------
    viewRights: {
        type: [String],
        default: [],
        validate: {
            validator: (values) => values.every((v) => VIEW_RIGHTS.includes(v)),
            message: 'viewRights contains an unknown permission'
        }
    },
    editRights: {
        type: [String],
        default: [],
        validate: {
            validator: (values) => values.every((v) => EDIT_RIGHTS.includes(v)),
            message: 'editRights contains an unknown permission'
        }
    },
    // COMPATIBILITY MIRROR - always the union of view + edit (see the
    // pre('validate') hook). Never authoritative; never sent by clients.
    rights: {
        type: [String],
        default: []
    },
    // Soft-disable flag - flipped by the Exit Clearance finalize bridge so a
    // deactivated employee is immediately blocked from logging into the ERP.
    isActive: { type: Boolean, default: true, index: true }
}, { timestamps: true });

/** Derive the union permission set from the granular arrays. */
function unionRights(doc) {
    return [...new Set([...(doc.viewRights || []), ...(doc.editRights || [])])];
}

/** Keep the legacy `rights` mirror in sync on every save path. */
userSchema.pre('validate', function syncRightsMirror() {
    this.rights = unionRights(this);
});

/**
 * Hash the password automatically whenever it is set or changed, so every write
 * path (seeding, user creation, password reset) gets bcrypt for free and nobody
 * can accidentally store a plaintext password.
 *
 * NOTE: this must be an `async function` WITHOUT a `next` parameter - Mongoose
 * detects async hooks and awaits the returned promise instead, so passing
 * `next` would throw "next is not a function".
 */
userSchema.pre('save', async function hashPassword() {
    if (!this.isModified('password')) return;
    const salt = await bcrypt.genSalt(CONFIG.BCRYPT_SALT_ROUNDS);
    this.password = await bcrypt.hash(this.password, salt);
});

/** Constant-time comparison of a plaintext candidate against the stored hash. */
userSchema.methods.verifyPassword = function verifyPassword(candidate) {
    return bcrypt.compare(candidate, this.password);
};

/** True when the user holds FULL (edit/manage) access to the given module. */
userSchema.methods.hasEditAccess = function hasEditAccess(moduleKey) {
    return (this.editRights || []).includes(moduleKey);
};

/** True when the user can at least SEE the given module. */
userSchema.methods.hasViewAccess = function hasViewAccess(moduleKey) {
    return this.hasEditAccess(moduleKey) || (this.viewRights || []).includes(`${moduleKey}_view`);
};

userSchema.set('toJSON', {
    transform(doc, ret) {
        delete ret.password;
        delete ret.__v;
        ret.id = ret._id;
        delete ret._id;
        return ret;
    }
});

const User = mongoose.models.User || mongoose.model('User', userSchema);

/** The exact shape of a user returned to a client - never includes a password. */
function toPublicUser(user) {
    return {
        id: user._id.toString(),
        username: user.username,
        company: user.company,
        dept: user.dept,
        jobTitle: user.jobTitle || '',
        role: user.role,
        viewRights: user.viewRights || [],
        editRights: user.editRights || [],
        rights: unionRights(user)   // legacy union for older readers
    };
}

module.exports = { User, toPublicUser, VIEW_RIGHTS, EDIT_RIGHTS, unionRights };
