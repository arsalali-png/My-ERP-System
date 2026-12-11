/**
 * 3-VENDOR COMPARATIVE STATEMENT (RFQ) - Procurement Department.
 *
 * Built by the Senior Procurement Officer (adeel) from a head-approved Purchase
 * Demand: exactly three vendor quotes, the lowest evaluated bidder is flagged
 * as the recommendation, and the statement is submitted to the Head of
 * Procurement (tariq.mahmood) for approval. An approved CS is the source of a
 * tiered Purchase Order.
 */
const mongoose = require('mongoose');

const CS_STATUSES = ['Pending_Head_Approval', 'Approved', 'Rejected'];

const quoteSchema = new mongoose.Schema({
    vendorId: { type: String, default: '', trim: true },
    vendorName: { type: String, required: true, trim: true, maxLength: 160 },
    unitPrice: { type: Number, required: true, min: 0 },
    deliveryDays: { type: Number, default: 0, min: 0 },
    paymentTerms: { type: String, default: '', trim: true, maxLength: 120 }
}, { _id: false });

const comparativeStatementSchema = new mongoose.Schema({
    csNumber: { type: String, required: true, unique: true, trim: true, index: true },
    sourceDemandId: { type: String, default: '', trim: true, index: true },
    itemName: { type: String, required: true, trim: true, maxLength: 160 },
    qty: { type: Number, required: true, min: 0.01 },
    quotes: {
        type: [quoteSchema],
        validate: {
            validator: (q) => Array.isArray(q) && q.length === 3,
            message: 'A comparative statement requires exactly 3 vendor quotes.'
        }
    },
    recommendedVendorId: { type: String, default: '', trim: true },
    recommendedVendorName: { type: String, default: '', trim: true },
    recommendedAmount: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: CS_STATUSES, default: 'Pending_Head_Approval', index: true },
    createdBy: { type: String, required: true, trim: true },
    approvedBy: { type: String, default: '', trim: true },
    approvedAt: { type: Date, default: null },
    rejectedBy: { type: String, default: '', trim: true },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: '', maxLength: 300 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const ComparativeStatement = mongoose.models.ComparativeStatement
    || mongoose.model('ComparativeStatement', comparativeStatementSchema);
ComparativeStatement.STATUSES = CS_STATUSES;

module.exports = ComparativeStatement;
