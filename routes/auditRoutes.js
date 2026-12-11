/**
 * Audit trail - append-only.
 *   POST /api/v1/audit  - any authenticated user (the actor is taken from the token)
 *   GET  /api/v1/audit  - SUPERADMIN only
 *
 * There is deliberately no PUT or DELETE: an audit record that can be edited is
 * not an audit record.
 */
const express = require('express');

const AuditLog = require('../models/AuditLog');
const { authenticate, requireSuperAdmin } = require('../middleware/auth');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();
router.use(authenticate);

router.post('/', asyncHandler(async (req, res) => {
    const body = req.body || {};

    await AuditLog.create({
        actor: req.user.username,          // from the verified token, not the body
        actorRole: req.user.role,
        actorCompany: req.user.company || null,
        action: String(body.action || 'LOG'),
        resource: String(body.resource || 'unknown'),
        resourceId: body.resourceId ? String(body.resourceId) : null,
        detail: body.detail || {},
        ip: req.ip || null
    });

    res.status(201).json({ logged: true });
}));

router.get('/', requireSuperAdmin, asyncHandler(async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const query = req.query.resource ? { resource: String(req.query.resource) } : {};

    res.json({ data: await AuditLog.find(query).sort({ createdAt: -1 }).limit(limit).lean() });
}));

module.exports = router;