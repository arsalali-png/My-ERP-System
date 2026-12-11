/**
 * Cross-department notification - the message bus behind the bell icon.
 *
 * A notification is delivered through RBAC, not through a socket: it carries a
 * targeting pair (`right` / `dept`) and every dashboard shows only what its
 * signed-in user is allowed to act on. Examples:
 *
 *   Store accepts raw materials  -> { right: 'accounts',  type: 'PAYMENT_PENDING' }
 *   CRM deal closed-won          -> { right: 'accounts',  type: 'SALES_INVOICE' }
 *                                  { right: 'gate',       type: 'DISPATCH_PENDING' }
 *   Store issues requisition     -> { dept:  requisition.dept, type: 'MATERIAL_ISSUED' }
 *   Payroll processed            -> { right: 'accounts',  type: 'PAYROLL_PAYABLE' }
 *
 * Leave `right` AND `dept` null for a company-wide broadcast.
 */
const mongoose = require('mongoose');

const notificationSchema = new mongoose.Schema({
    type: {
        type: String,
        enum: [
            'PAYMENT_PENDING', 'PAYROLL_PAYABLE', 'SALES_INVOICE',
            'DISPATCH_PENDING', 'MATERIAL_ISSUED', 'MATERIAL_REQUEST',
            'LEAVE_REQUEST', 'LEAVE_DECISION', 'CORN_HOLD', 'BULK_ARRIVAL',
            'GATE_BULK_ARRIVAL', 'LOW_FUEL', 'QC_HOLD', 'QC_PASSED',
            // Automated Alert Engine & WhatsApp/Email dispatch feed
            'LAB_REJECTION', 'PO_HIGH_VALUE', 'ETP_VIOLATION', 'EMERGENCY_BREAKDOWN', 'DISPATCH_CONFIRM', 'ALERT_DISPATCHED',
            // HR & EXIT CLEARANCE (Part 4)
            'DISCIPLINARY_WARNING', 'EXIT_CLEARANCE', 'STORE_CLEARANCE',
            // SECURITY & GATE PASS MANAGEMENT
            'SECURITY_BLACKLIST_BLOCK', 'VISITOR_CHECKIN', 'VISITOR_CHECKOUT', 'CONTRACTOR_CLEARANCE', 'CONTRACTOR_INDUCTION', 'VISITOR_OVERSTAY', 'MAINTENANCE_ALERT',
            // EXPORT & INTERNATIONAL TRADE
            'EXPORT_PI', 'EXPORT_SHIPMENT', 'EXPORT_REALIZED', 'EXPORT_RECEIVABLE',
            // R&D & CUSTOMER CAPA
            'RND_COMMERCIAL_READY', 'CAPA_TICKET', 'CAPA_CLOSED'
        ],
        required: true
    },
    title: { type: String, required: true, trim: true, maxLength: 120 },
    message: { type: String, required: true, trim: true, maxLength: 400 },
    // RBAC targeting: who may see and act on this notification.
    right: { type: String, default: null },     // 'accounts' | 'gate' | 'inventory' | ...
    dept: { type: String, default: null },      // e.g. 'Maintenance Dept'
    sourceModule: { type: String, default: '' },    // module that raised it
    refType: { type: String, default: '' },         // 'invoice' | 'gate-inward' | ...
    refId: { type: String, default: '' },           // business id, e.g. INV-482910
    raisedBy: { type: String, default: '' },
    isRead: { type: Boolean, default: false },
    readBy: { type: String, default: null },
    readAt: { type: Date, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

notificationSchema.index({ type: 1, createdAt: -1 });
notificationSchema.index({ isRead: 1, createdAt: -1 });

module.exports = mongoose.models.Notification || mongoose.model('Notification', notificationSchema);
