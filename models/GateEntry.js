/**
 * Gate Inward pass (material arriving at the gate).
 * `id` is the printed pass number, e.g. GIN-1234.
 */
const mongoose = require('mongoose');

const gateEntrySchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },
    timestamp: { type: String, default: '' },
    supplier: { type: String, default: '' },
    driverName: { type: String, default: '' },
    driverPhone: { type: String, default: '' },
    vehicleNo: { type: String, default: '' },
    requestedBy: { type: String, default: '' },
    purpose: { type: String, default: 'Direct Purchase' },
    destination: { type: String, default: 'Main Store' },
    itemName: { type: String, default: '' },
    // MATCO WORKFLOW - Stage 2 conditional QC:
    //   'Raw Material - Corn' / 'Boiler Fuel' -> Lab/QC inspection + sample clearance
    //   'General/Consumables'                 -> skips QC entirely, auto-stocked
    materialType: {
        type: String,
        enum: ['Raw Material - Corn', 'Boiler Fuel', 'General/Consumables'],
        default: 'General/Consumables'
    },
    assignedCode: { type: String, default: '' },
    qty: { type: Number, default: 0, min: 0 },
    price: { type: Number, default: 0, min: 0 },
    // PO-LINKED INWARD (Feature 3): the gate pass points at an Approved_Issued /
    // Partially_Received purchase order. Remaining qty is validated server-side
    // and the PO's receivedQty is incremented when the goods land.
    poNumber: { type: String, default: '', trim: true, index: true },
    poVendorName: { type: String, default: '', trim: true },
    poRemainingBefore: { type: Number, default: 0 },
    // EXTERNAL INWARD WORKFLOW (Gate -> QC -> Store):
    //   Pending_QC                 - gatekeeper logged the delivery
    //   Sample_Accepted_Pending_QC - Lab/QC took the sample, inspection in progress
    //   QC_Cleared_Pending_Store   - QC passed it; waiting for Store "Receive to Stock"
    //   Completed                  - Store merged the quantities into Inventory
    status: { type: String, default: 'Pending_QC' },
    acceptedBy: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    // QC checkpoint stamps (Lab/QC portal)
    sampleAcceptedBy: { type: String, default: null },
    sampleAcceptedAt: { type: Date, default: null },
    qcClearedBy: { type: String, default: null },
    qcClearedAt: { type: Date, default: null },
    // Interconnected output - set by PUT /:id/accept when the accept transaction
    // auto-books the supplier invoice into Finance (source: 'gate-inward').
    invoiceId: { type: String, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const GateEntry = mongoose.models.GateEntry || mongoose.model('GateEntry', gateEntrySchema);

module.exports = GateEntry;