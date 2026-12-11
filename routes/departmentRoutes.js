/**
 * Department list.
 *   GET  /api/v1/departments  - any authenticated user
 *   POST /api/v1/departments  - SUPERADMIN only
 */
const express = require('express');

const Department = require('../models/Department');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { validate } = require('../middleware/validate');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();

/** A list entry is just a non-empty, bounded name. */
const nameRules = { name: { required: true, type: 'string', minLength: 1, maxLength: 120 } };
router.use(authenticate);

router.get('/', asyncHandler(async (req, res) => {
    res.json({ data: await Department.find().sort({ name: 1 }).lean() });
}));

router.post('/', requireSuperAdmin, validate(nameRules), asyncHandler(async (req, res) => {
    const name = String((req.body || {}).name || '').trim();
    if (!name) return res.status(400).json({ message: 'Department name is required.' });

    if (await Department.findOne({ name })) {
        return res.status(409).json({ message: `Department "${name}" already exists.` });
    }

    const created = await Department.create({ name, createdBy: req.user.username });
    await writeAudit(req, 'CREATE', 'department', created._id, { name });
    res.status(201).json(created);
}));

module.exports = router;