/**
 * Quality Control inspection record - the checkpoint between Gate Inward
 * Logistics and the Main Store.
 *
 * Lifecycle: a gate pass arrives (status 'Pending Store Acceptance'); the QC
 * department inspects it and PUT /api/v1/qc/:id/inspect creates this record
 * inside the same atomic transaction that (a) merges the PASSED quantity into
 * Inventory, (b) flips the gate pass status to 'QC Checked / Store Accepted'
 * and (c) auto-books the pro-rated vendor invoice into Finance. Only materials
 * that pass inspection ever reach the live store.
 *
 * `id` is the printed inspection number, e.g. QCI-6412.
 */
const mongoose = require('mongoose');

const qcInspectionSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },
    // The inbound gate pass this inspection is about ('GIN-1234' style).
    gatePassId: { type: String, required: true, trim: true, index: true },
    // Snapshot of the goods at inspection time (copied from the gate pass, so
    // a later edit of the pass can never rewrite what QC actually saw).
    itemCode: { type: String, default: '', trim: true },
    itemName: { type: String, default: '', trim: true },
    totalReceivedQty: { type: Number, default: 0, min: [0, 'Received quantity cannot be negative'] },
    passedQty: { type: Number, default: 0, min: [0, 'Passed quantity cannot be negative'] },
    rejectedQty: { type: Number, default: 0, min: [0, 'Rejected quantity cannot be negative'] },
    status: {
        type: String,
        enum: ['Pending', 'Passed', 'Rejected', 'Partially Passed'],
        default: 'Pending'
    },
    remarks: { type: String, default: '', trim: true, maxLength: 400 },
    // WHY units were rejected - a per-reason breakdown so management can
    // analyze vendor quality ("moisture damaged: 6", "packaging torn: 4").
    // The inspect route enforces that the reason quantities always add up to
    // rejectedQty, so the ledger can never carry a phantom rejection.
    rejectReasons: [{
        _id: false,
        reason: { type: String, required: true, trim: true, maxLength: 160 },
        qty: { type: Number, required: true, min: 0 }
    }],
    inspectedBy: { type: String, default: null },
    inspectedAt: { type: Date, default: null },
    // Interconnected outputs, stamped by the inspect transaction exactly the
    // way GateEntry.invoiceId is stamped by the accept transaction:
    //   mergedItemCode     - the Inventory code the passed units were merged into
    //   mergedItemCreated  - true when the merge created a brand-new stock item
    //   invoiceId          - the pro-rated vendor invoice (passedQty x unit price)
    mergedItemCode: { type: String, default: null },
    mergedItemCreated: { type: Boolean, default: false },
    invoiceId: { type: String, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

qcInspectionSchema.index({ gatePassId: 1, status: 1 });

const QCInspection = mongoose.models.QCInspection ||
    mongoose.model('QCInspection', qcInspectionSchema);

module.exports = QCInspection;
