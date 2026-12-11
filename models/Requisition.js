/**
 * Store requisition - a department asking the store to release stock.
 * `id` is the requisition number, e.g. REQ-1234.
 */
const mongoose = require('mongoose');

const requisitionSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },
    // Interconnected references: the requesting user and the target department
    // (links Requisitions -> Users -> Departments for reporting/aggregation).
    user: { type: String, default: '' },
    userRef: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    dept: { type: String, default: '' },
    itemCode: { type: String, default: '' },
    itemName: { type: String, default: '' },
    qty: { type: Number, default: 0, min: 0 },
    status: { type: String, default: 'Pending Store Issuance' },
    departmentAccepted: { type: Boolean, default: false },
    // HEAD-APPROVAL GATE stamps (who decided on the demand)
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    rejectedBy: { type: String, default: null },
    rejectedAt: { type: Date, default: null },
    rejectReason: { type: String, default: null },
    issuedBy: { type: String, default: null },
    issuedAt: { type: Date, default: null },
    // RECEIPT CONFIRMATION stamps (who acknowledged the handover)
    receivedBy: { type: String, default: null },
    receivedAt: { type: Date, default: null },
    // "Report Issue / Not Received" stamps raised by the requester
    issueReportedBy: { type: String, default: null },
    issueReportedAt: { type: Date, default: null },
    issueReportNote: { type: String, default: null },
    // Departmental workflow fields: where the requisition came from and the
    // operational-log entry written once the store releases the material.
    sourceType: { type: String, default: 'manual', enum: ['manual', 'department'] },
    logId: { type: String, default: null },   // DepartmentLog.id written on issue
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const Requisition = mongoose.models.Requisition || mongoose.model('Requisition', requisitionSchema);

module.exports = Requisition;