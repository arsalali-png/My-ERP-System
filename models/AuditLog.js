/**
 * Append-only trail of every state change.
 *
 * Deliberately has NO update or delete route: an audit record that can be edited
 * is not an audit record. The actor is always taken from the verified JWT
 * (middleware/audit.js), never from the request body, so a user cannot sign
 * their writes under someone else's name.
 */
const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
    actor: { type: String, required: true },
    actorRole: { type: String, default: 'UNKNOWN' },
    actorCompany: { type: String, default: null },
    action: { type: String, required: true },      // CREATE | UPDATE | DELETE | LOGIN | LOGIN_FAILED
    resource: { type: String, required: true },    // inventory | gate-inward | ...
    resourceId: { type: String, default: null },
    detail: { type: mongoose.Schema.Types.Mixed, default: {} },
    ip: { type: String, default: null }
}, { timestamps: { createdAt: true, updatedAt: false } });

auditLogSchema.index({ createdAt: -1 });
auditLogSchema.index({ resource: 1, resourceId: 1 });

const AuditLog = mongoose.models.AuditLog || mongoose.model('AuditLog', auditLogSchema);

module.exports = AuditLog;