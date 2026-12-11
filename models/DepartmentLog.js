/**
 * Department operational log - the department's own consumption record.
 *
 * When the Store issues material to Maintenance / Production (or any other
 * department), PUT /api/v1/requisition/:id/issue writes one of these in the
 * SAME transaction that deducts stock and flips the requisition status, so the
 * department's operational history can never drift from the store ledger.
 */
const mongoose = require('mongoose');

const departmentLogSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // e.g. LOG-482910
    dept: { type: String, required: true, trim: true },
    category: {
        type: String,
        enum: ['maintenance', 'production', 'general'],
        default: 'general'
    },
    sourceRequisition: { type: String, default: '' },  // REQ-1234
    itemCode: { type: String, default: '' },
    itemName: { type: String, default: '' },
    qty: { type: Number, default: 0, min: 0 },
    unitPrice: { type: Number, default: 0, min: 0 },
    action: { type: String, default: 'Material Issued & Consumed' },
    issuedBy: { type: String, default: '', trim: true },  // storekeeper / gatekeeper
    requestedBy: { type: String, default: '', trim: true },
    notes: { type: String, default: '', maxLength: 300 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

departmentLogSchema.index({ dept: 1, createdAt: -1 });
departmentLogSchema.index({ category: 1, createdAt: -1 });

module.exports = mongoose.models.DepartmentLog || mongoose.model('DepartmentLog', departmentLogSchema);
