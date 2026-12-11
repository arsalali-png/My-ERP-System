/**
 * User administration. SUPERADMIN only for every operation - a normal user has
 * no reason to read the account directory.
 *   GET    /api/v1/users
 *   POST   /api/v1/users
 *   DELETE /api/v1/users/:username
 */
const express = require('express');

const { User, toPublicUser } = require('../models/User');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();
router.use(authenticate, requireSuperAdmin);

/** Field rules for creating a user. Granular RBAC: view-only vs full access. */
const userRules = {
    username: { required: true, type: 'string', minLength: 3, maxLength: 64, pattern: /^[A-Za-z0-9._-]+$/ },
    password: { type: 'string', minLength: 6, maxLength: 128 },
    pass: { type: 'string', minLength: 6, maxLength: 128 },   // legacy field name
    company: { type: 'string', maxLength: 120, default: 'ALL' },
    dept: { type: 'string', maxLength: 80, default: 'General' },
    role: { type: 'string', enum: ['SUPERADMIN', 'USER'], default: 'USER' },
    viewRights: { type: 'array', of: 'string', enum: ['gate_view', 'inventory_view', 'accounts_view', 'crm_view', 'hr_view', 'sales_view', 'procurement_view', 'production_view', 'lab_requisition_view', 'lab_head_view', 'qc_view'], default: [] },
    editRights: { type: 'array', of: 'string', enum: ['gate', 'inventory', 'accounts', 'crm', 'hr', 'sales', 'procurement', 'production', 'lab_requisition', 'lab_head', 'warehouse', 'corn_sample', 'qc'], default: [] },
    rights: { type: 'array', of: 'string' }   // ignored - the model recomputes the union mirror
};

/** Field rules for updating a user (everything optional). */
const userUpdateRules = {
    password: { type: 'string', minLength: 6, maxLength: 128 },
    company: { type: 'string', maxLength: 120 },
    dept: { type: 'string', maxLength: 80 },
    role: { type: 'string', enum: ['SUPERADMIN', 'USER'] },
    viewRights: { type: 'array', of: 'string', enum: ['gate_view', 'inventory_view', 'accounts_view', 'crm_view', 'hr_view', 'sales_view', 'procurement_view', 'production_view', 'lab_requisition_view', 'lab_head_view', 'qc_view'] },
    editRights: { type: 'array', of: 'string', enum: ['gate', 'inventory', 'accounts', 'crm', 'hr', 'sales', 'procurement', 'production', 'lab_requisition', 'lab_head', 'warehouse', 'corn_sample', 'qc'] },
    rights: { type: 'array', of: 'string' }   // ignored - the model recomputes the union mirror
};

router.get('/', asyncHandler(async (req, res) => {
    // password is select:false, so it can never appear here.
    res.json({ data: await User.find().sort({ username: 1 }).lean() });
}));

router.post('/', validate(userRules), asyncHandler(async (req, res) => {
    const body = req.body || {};

    // The front-end still posts the legacy `pass` field; accept it but prefer
    // the canonical `password`. TODO: drop `pass` once app.js sends `password`.
    const plainPassword = body.password || body.pass;
    if (body.pass && !body.password) {
        console.warn('[API] Legacy "pass" field received from the client - migrate it to "password".');
    }

    const payload = {
        username: String(body.username || '').trim().toLowerCase(),
        password: plainPassword,
        company: body.company || 'ALL',
        dept: body.dept || 'General',
        role: body.role === 'SUPERADMIN' ? 'SUPERADMIN' : 'USER',
        // Granular RBAC - the model recomputes the legacy `rights` union.
        viewRights: Array.isArray(body.viewRights) ? body.viewRights : [],
        editRights: Array.isArray(body.editRights) ? body.editRights : [],
        rights: []
    };

    if (!payload.username || !payload.password) {
        return res.status(400).json({ message: 'Both username and password are required.' });
    }
    if (await User.findOne({ username: payload.username })) {
        return res.status(409).json({ message: `Username "${payload.username}" is already taken.` });
    }

    // .save() (not insertMany/updateOne) so the pre('save') bcrypt hook runs.
    let created;
    try {
        created = await new User(payload).save();
    } catch (err) {
        if (err && err.name === 'ValidationError') {
            // Surface the EXACT Mongoose validation messages instead of a
            // generic "Validation failed." so the client can see what broke.
            const details = Object.values(err.errors || {}).map(e => e.message);
            console.error(`[API] User creation failed Mongoose validation for "${payload.username}":`, details.join(' | ') || err.message);
            return res.status(400).json({
                message: details.length ? `User validation failed: ${details.join('; ')}` : 'User validation failed.',
                errors: details
            });
        }
        if (err && err.code === 11000) {
            console.error(`[API] User creation duplicate key for "${payload.username}":`, err.keyValue);
            return res.status(409).json({ message: `Username "${payload.username}" is already taken.` });
        }
        console.error(`[API] Unexpected error creating user "${payload.username}":`, err && err.stack || err);
        throw err;
    }
    await writeAudit(req, 'CREATE', 'user', created._id, { username: created.username, role: created.role });

    // Cross-department sync: auto-create a linked EmployeeProfile in HR.
    try {
        const EmployeeProfile = require('../models/EmployeeProfile');
        const exists = await EmployeeProfile.findOne({ username: created.username });
        if (!exists) {
            await new EmployeeProfile({
                userId: created._id,
                username: created.username,
                fullName: created.username,
                department: created.dept || 'General',
                designation: created.role === 'SUPERADMIN' ? 'Super Admin' : 'Staff',
                employmentType: 'Permanent',
                status: 'Active',
                company: (req.user && req.user.company) || created.company || null
            }).save();
        }
    } catch (syncErr) {
        console.warn('[HR] EmployeeProfile auto-sync failed:', syncErr.message);
    }

    res.status(201).json(toPublicUser(created));
}));

/**
 * PUT /api/v1/users/:username   (SUPERADMIN)
 * Update an existing user's role, rights, company, dept and/or password.
 * The User schema's pre('save') hook bcrypt-hashes any new password.
 */
router.put('/:username', validate(userUpdateRules), asyncHandler(async (req, res) => {
    const username = decodeURIComponent(req.params.username).toLowerCase();
    const user = await User.findOne({ username });
    if (!user) return res.status(404).json({ message: `User "${username}" was not found.` });

    const changes = {};

    if (req.body.role !== undefined) {
        changes.role = req.body.role === 'SUPERADMIN' ? 'SUPERADMIN' : 'USER';
    }
    if (Array.isArray(req.body.viewRights)) {
        changes.viewRights = req.body.viewRights;
    }
    if (Array.isArray(req.body.editRights)) {
        changes.editRights = req.body.editRights;
    }
    if (req.body.company !== undefined) {
        changes.company = String(req.body.company).trim() || 'ALL';
    }
    if (req.body.dept !== undefined) {
        changes.dept = String(req.body.dept).trim() || 'General';
    }
    if (req.body.password) {
        changes.password = req.body.password; // pre('save') hook bcrypt-hashes it
    }

    if (Object.keys(changes).length === 0) {
        return res.status(400).json({ message: 'No fields to update.' });
    }

    Object.assign(user, changes);
    await user.save();

    await writeAudit(req, 'UPDATE', 'user', user._id, { username, changes });

    res.json(toPublicUser(user));
}));

router.delete('/:username', asyncHandler(async (req, res) => {
    const username = decodeURIComponent(req.params.username).toLowerCase();

    // Lockout protection: removing your own account ends your session.
    if (username === req.user.username) {
        return res.status(400).json({ message: 'You cannot delete your own account.' });
    }

    const deleted = await User.findOneAndDelete({ username });
    if (!deleted) return res.status(404).json({ message: `User "${username}" was not found.` });

    await writeAudit(req, 'DELETE', 'user', deleted._id, { username });
    res.json({ deleted: true, id: username });
}));

module.exports = router;