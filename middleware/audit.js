/**
 * Audit trail writer.
 *
 * Fails open on purpose: a broken audit write must not roll back a legitimate
 * business transaction, but it is logged loudly so it cannot pass unnoticed.
 */
const AuditLog = require('../models/AuditLog');

async function writeAudit(req, action, resource, resourceId, detail) {
    try {
        await AuditLog.create({
            actor: (req.user && req.user.username) || 'anonymous',
            actorRole: (req.user && req.user.role) || 'NONE',
            actorCompany: (req.user && req.user.company) || null,
            action,
            resource,
            resourceId: resourceId ? String(resourceId) : null,
            detail: detail || {},
            ip: (req.ip || null)
        });
    } catch (error) {
        console.error(`[AUDIT] Failed to record ${action} on ${resource}:`, error.message);
    }
}

module.exports = { writeAudit };