/**
 * Internal requisition workflow (Lab department <-> Main Store).
 *
 * The 4-step enterprise workflow, one status transition per actor:
 *
 *   1. Pending_Head_Approval   - Lab Assistant (rehan) raises the demand
 *   2. Approved_By_Head        - Lab Head (nadeem.tahir) approves it
 *   3. Issued_By_Store         - Store (ali) atomically deducts stock & issues
 *   4. Received_By_Department  - Lab Assistant confirms physical receipt
 *
 * `requestedBy` / `approvedBy` are real User refs; `requestedByName` /
 * `approvedByName` keep the printed record readable without a population.
 */
const mongoose = require('mongoose');

const requisitionItemSchema = new mongoose.Schema({
    itemId: { type: String, required: true, trim: true },      // Inventory.code
    itemName: { type: String, default: '', trim: true },
    qty: { type: Number, required: true, min: [1, 'Quantity must be at least 1'] }
}, { _id: false });

const labRequisitionSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // e.g. LREQ-482910
    requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'A requisition needs a requesting user']
    },
    requestedByName: { type: String, default: '', trim: true },
    department: { type: String, default: 'lab', trim: true },
    items: {
        type: [requisitionItemSchema],
        validate: {
            validator: (items) => Array.isArray(items) && items.length > 0,
            message: 'A requisition needs at least one item'
        }
    },
    status: {
        type: String,
        enum: ['Pending_Head_Approval', 'Approved_By_Head', 'Rejected_By_Head', 'Issued_Pending_Acceptance', 'Received_By_Department'],
        default: 'Pending_Head_Approval',
        index: true
    },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    approvedByName: { type: String, default: '', trim: true },
    approvedAt: { type: Date, default: null },
    issuedBy: { type: String, default: null },
    issuedAt: { type: Date, default: null },
    receivedAt: { type: Date, default: null },
    // Items whose stock could not cover the requested qty at issue time (the
    // issue transaction is all-or-nothing, so this stays informational).
    issueShortfalls: [{
        itemId: { type: String, default: '' },
        available: { type: Number, default: 0 }
    }],
    notes: { type: String, default: '', maxLength: 400, trim: true },
    sourceTicketNumber: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

labRequisitionSchema.index({ department: 1, status: 1, createdAt: -1 });

const LabRequisition = mongoose.models.LabRequisition || mongoose.model('LabRequisition', labRequisitionSchema);

module.exports = LabRequisition;
