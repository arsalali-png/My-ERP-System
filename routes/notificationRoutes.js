/**
 * Cross-department notification feed (the data behind the bell icon).
 *
 *   GET  /api/v1/notifications           - this user's scoped feed
 *   PUT  /api/v1/notifications/:id/read  - acknowledge one
 *   PUT  /api/v1/notifications/read-all  - acknowledge everything in scope
 *
 * SCOPING IS RBAC, NOT just tenancy: a notification reaches this user when
 *   - it targets one of the user's rights  (e.g. right:'accounts'  -> invoice alerts)
 *   - OR it targets the user's own department (e.g. dept:'Maintenance')
 *   - OR it is an untargeted company broadcast
 *   - and it belongs to the user's company (standard tenant scoping).
 * SUPERADMIN sees everything.
 */
const express = require('express');

const Notification = require('../models/Notification');
const { authenticate } = require('../middleware/auth');
const { scopeFilter } = require('../middleware/tenant');
const { asyncHandler, isValidObjectId } = require('../utils/helpers');

const router = express.Router();
router.use(authenticate);

/** Mongo filter combining tenant scope + RBAC fan-out for this signed-in user. */

/**
 * CORN-ONLY SESSIONS (e.g. sampleman - 'corn_sample' and nothing else):
 * these users sit at the gate collecting samples, NOT in the lab or the
 * store. Their dept ('lab') would otherwise drag every department-wide
 * requisition alert ("Material issued - REQ-...") into their bell - so
 * their feed is locked strictly to their own workflow: corn-sample alerts
 * and gate bulk-arrival popups, nothing else.
 */
const CORN_ONLY_TYPES = ['BULK_ARRIVAL', 'GATE_BULK_ARRIVAL'];

function isCornOnlyUser(user) {
    if (!user) return false;
    if (user.username === 'sampleman') return true;
    const rights = Array.isArray(user.rights) ? user.rights : [];
    return rights.length > 0 && rights.every((r) => r === 'corn_sample');
}

function feedFilter(req) {
    const base = scopeFilter(req);
    if (!req.user || req.user.role === 'SUPERADMIN') return base;

    // Sample-collection isolation: ONLY gate-arrival + corn-sample alerts.
    if (isCornOnlyUser(req.user)) {
        return Object.assign({}, base, {
            $or: [
                { right: 'corn_sample' },
                { type: { $in: CORN_ONLY_TYPES } }
            ]
        });
    }

    const rights = Array.isArray(req.user.rights) ? req.user.rights : [];
    return Object.assign({}, base, {
        $or: [
            { right: { $in: rights } },
            { dept: req.user.dept || '__none__' },
            { right: null, dept: null }
        ]
    });
}

router.get('/', asyncHandler(async (req, res) => {
    const items = await Notification.find(feedFilter(req)).sort({ createdAt: -1 }).limit(100).lean();
    const unread = items.filter((n) => !n.isRead).length;
    res.json({ data: items, unread });
}));

router.put('/read-all', asyncHandler(async (req, res) => {
    const result = await Notification.updateMany(feedFilter(req), {
        $set: { isRead: true, readBy: req.user.username, readAt: new Date() }
    });

    await writeAuditSafe(req, 'READ_ALL', 'notification', null, { modified: result.modifiedCount });
    res.json({ acknowledged: result.modifiedCount });
}));

router.put('/:id/read', asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    if (!isValidObjectId(id)) return res.status(400).json({ message: 'Malformed notification id.' });

    const updated = await Notification.findOneAndUpdate(
        { _id: id, ...scopeFilter(req) },
        { $set: { isRead: true, readBy: req.user.username, readAt: new Date() } },
        { returnDocument: 'after' }
    );
    if (!updated) return res.status(404).json({ message: 'Notification not found or out of scope.' });

    res.json(updated);
}));

/** Audit for the feed is best-effort only - a read state never blocks work. */
async function writeAuditSafe(req, action, resource, id, detail) {
    try {
        const { writeAudit } = require('../middleware/audit');
        await writeAudit(req, action, resource, id, detail);
    } catch {
        /* read-path acknowledgement must never become a hard failure */
    }
}

module.exports = router;
