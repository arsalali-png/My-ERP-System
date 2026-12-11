/**
 * Procurement / Purchase Department - Purchase Order.
 *
 * LEGACY FIELDS (kept for the original 3-Way Match / Finance bridge):
 *   `id` is the printed PO number (also mirrored in `poNumber`), `supplier`,
 *   line items `{ code, name, qty, price }`, `totalCost`, and the historical
 *   statuses 'Pending' | 'Approved' | 'Received'.
 *
 * ENTERPRISE 4-TIER ENGINE (Procurement Command Center):
 *   `poNumber` PO-2026-XXX, vendor linkage, CS linkage, GST-aware line items
 *   (`orderedQty` / `receivedQty` / `unitPrice` / `taxPercent`), and the tiered
 *   approval statuses:
 *
 *     totalAmount <= 100,000 PKR        -> Approved_Issued (issued directly)
 *     100,000 < totalAmount <= 500,000  -> Pending_Head_Approval
 *     totalAmount > 500,000             -> Pending_SuperAdmin_Approval
 *
 *   Gate inward passes link to a PO by `poNumber`; every receipt increments
 *   `receivedQty` and flips the PO to Partially_Received / Completed_GRN.
 */
const mongoose = require('mongoose');

const ITEM_FIELDS = {
    // Legacy shape.
    code: { type: String, default: '', trim: true, maxLength: 16 },
    name: { type: String, default: '', trim: true, maxLength: 120 },
    qty: { type: Number, default: 0, min: [0, 'Item quantity cannot be negative'] },
    price: { type: Number, default: 0, min: [0, 'Item price cannot be negative'] },
    // Enterprise shape (GST-aware, GRN-tracked).
    itemCode: { type: String, default: '', trim: true, maxLength: 40 },
    itemName: { type: String, default: '', trim: true, maxLength: 160 },
    orderedQty: { type: Number, default: 0, min: 0 },
    receivedQty: { type: Number, default: 0, min: 0 },
    unitPrice: { type: Number, default: 0, min: 0 },
    taxPercent: { type: Number, default: 0, min: 0, max: 100 }
};

const PO_STATUSES = [
    // legacy lifecycle
    'Pending', 'Approved', 'Received',
    // enterprise lifecycle
    'Pending_Head_Approval', 'Pending_SuperAdmin_Approval',
    'Approved_Issued', 'Partially_Received', 'Completed_GRN', 'Rejected'
];

const receiptSchema = new mongoose.Schema({
    gatePassId: { type: String, default: '', trim: true },
    qty: { type: Number, default: 0, min: 0 },
    receivedBy: { type: String, default: '', trim: true },
    receivedAt: { type: Date, default: Date.now }
}, { _id: false });

const purchaseOrderSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // PO number
    poNumber: { type: String, default: '', trim: true, index: true },
    supplier: { type: String, required: [true, 'Supplier is required'], trim: true, maxLength: 160 },
    vendorId: { type: String, default: '', trim: true, index: true },
    vendorName: { type: String, default: '', trim: true, maxLength: 160 },
    csNumber: { type: String, default: '', trim: true, index: true },
    items: {
        type: [ITEM_FIELDS],
        validate: {
            validator: (items) => Array.isArray(items) && items.length > 0,
            message: 'A purchase order needs at least one line item.'
        }
    },
    // Authoritative order value. Computed by the route from the line items,
    // never trusted from the client payload.
    totalCost: { type: Number, default: 0, min: [0, 'Total cost cannot be negative'] },
    totalAmount: { type: Number, default: 0, min: [0, 'Total amount cannot be negative'] },
    paymentTerms: { type: String, default: '30 Days', trim: true, maxLength: 120 },
    deliveryDeadline: { type: String, default: '', trim: true, maxLength: 40 },
    status: {
        type: String,
        enum: PO_STATUSES,
        default: 'Pending',
        index: true
    },
    // Approval engine stamps.
    approvalTier: { type: String, enum: ['AUTO', 'HEAD', 'SUPERADMIN'], default: 'AUTO' },
    createdBy: { type: String, default: '', trim: true },
    headApprovedBy: { type: String, default: '', trim: true },
    headApprovedAt: { type: Date, default: null },
    superAdminApprovedBy: { type: String, default: '', trim: true },
    superAdminApprovedAt: { type: Date, default: null },
    issuedBy: { type: String, default: '', trim: true },
    issuedAt: { type: Date, default: null },
    rejectedBy: { type: String, default: '', trim: true },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: '', maxLength: 300 },
    // GRN tracking (gate receipts).
    receipts: { type: [receiptSchema], default: [] },
    grnVerifiedBy: { type: String, default: '', trim: true },
    grnVerifiedAt: { type: Date, default: null },
    // Who raised it - mirrors requestedBy on GateEntry so the audit story reads
    // the same way in every department.
    requestedBy: { type: String, default: '', trim: true },
    // Legacy status transition stamps (PUT /:id/approve, PUT /:id/receive).
    approvedBy: { type: String, default: null },
    approvedAt: { type: Date, default: null },
    receivedBy: { type: String, default: null },
    receivedAt: { type: Date, default: null },
    invoiceId: { type: String, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const PurchaseOrder = mongoose.models.PurchaseOrder || mongoose.model('PurchaseOrder', purchaseOrderSchema);
PurchaseOrder.STATUSES = PO_STATUSES;

/** Total value of one GST-aware line. */
PurchaseOrder.lineTotal = function lineTotal(item) {
    const qty = Number(item.orderedQty != null ? item.orderedQty : item.qty) || 0;
    const price = Number(item.unitPrice != null ? item.unitPrice : item.price) || 0;
    const tax = Number(item.taxPercent) || 0;
    return Math.round(qty * price * (1 + tax / 100) * 100) / 100;
};

/** Ordered quantity across every line. */
PurchaseOrder.orderedTotal = function orderedTotal(order) {
    return (order.items || []).reduce((sum, i) => sum + (Number(i.orderedQty != null ? i.orderedQty : i.qty) || 0), 0);
};

/** Received quantity across every line. */
PurchaseOrder.receivedTotal = function receivedTotal(order) {
    return (order.items || []).reduce((sum, i) => sum + (Number(i.receivedQty) || 0), 0);
};

module.exports = PurchaseOrder;
