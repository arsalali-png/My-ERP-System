/**
 * Department operational logs (Maintenance / Production / Lab history).
 *
 *   GET /api/v1/logs           - all department logs (tenant scoped)
 *   GET /api/v1/logs?dept=X    - one department's history
 *   GET /api/v1/logs?category=maintenance
 *
 * Entries are written BY the requisition-issue transaction
 * (PUT /api/v1/requisition/:id/issue), never by hand - the department log and
 * the store ledger are two views of the same stock movement, which is why they
 * are created inside one MongoDB transaction rather than two requests.
 */
const express = require('express');

const DepartmentLog = require('../models/DepartmentLog');
const { authenticate } = require('../middleware/auth');
const { scopeFilter } = require('../middleware/tenant');
const { asyncHandler } = require('../utils/helpers');

const router = express.Router();
router.use(authenticate);

router.get('/', asyncHandler(async (req, res) => {
    const filter = scopeFilter(req);

    if (req.query.dept) filter.dept = String(req.query.dept);
    if (req.query.category) filter.category = String(req.query.category);

    const logs = await DepartmentLog.find(filter).sort({ createdAt: -1 }).limit(200).lean();
    res.json({ data: logs });
}));

module.exports = router;
