/**
 * Cross-department notification factory.
 *
 * Raised INSIDE the same transaction as the business write that triggers it
 * (stock acceptance, issuance, payroll, close-won), so "the accountant sees a
 * pending payment alert" implies "the invoice for it truly exists and is
 * visible to the accounts right-holder" - either both exist or neither does.
 *
 * `company` must be passed explicitly because notifications created inside a
 * Mongoose session skip the ordinary document-save path used elsewhere.
 */
const Notification = require('../models/Notification');

/**
 * Creates one notification doc inside the given (or no) session.
 *
 * @param {object} payload
 *   type         enum value from models/Notification.js
 *   title        headline, <= 120 chars
 *   message      detail sentence
 *   right        RBAC target ('accounts'|'gate'|...) or null for a dept/rollout target
 *   dept         department name target (e.g. the requesting department)
 *   sourceModule originating module, e.g. 'store', 'crm', 'hr', 'gate'
 *   refType      linked resource type, e.g. 'invoice'
 *   refId        linked business id, e.g. 'INV-482910'
 *   raisedBy     acting username
 *   company      tenant name
 * @param {import('mongoose').ClientSession} [session] optional - omit for freestanding writes
 */
async function pushNotification(payload, session = null) {
    const doc = new Notification({
        type: payload.type,
        title: payload.title,
        message: payload.message,
        right: payload.right || null,
        dept: payload.dept || null,
        sourceModule: payload.sourceModule || '',
        refType: payload.refType || '',
        refId: payload.refId || '',
        raisedBy: payload.raisedBy || '',
        company: payload.company || null
    });

    if (session) return doc.save({ session });
    return doc.save();
}

/**
 * Convenience wrapper for notifications aimed at a department's own staff
 * (e.g. "your requisition was issued"), which target by dept name.
 */
function notifyDepartment(notif, session = null) {
    return pushNotification(Object.assign({ type: 'MATERIAL_ISSUED' }, notif), session);
}

module.exports = { pushNotification, notifyDepartment };
