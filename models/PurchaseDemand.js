/**
 * PURCHASE DEMAND (Matco workflow - Stage 1).
 *
 * Lab raises a demand for items that are NOT yet in stock (e.g. tissues,
 * acid kits) and must be bought:
 *
 *   1. POST /lab/demands              - Lab Assistant ('lab_requisition')
 *                                       -> Pending_Head_Approval
 *   2. PUT  /lab/demands/:id/approve  - Lab Head ('lab_head')
 *                                       -> Approved_By_Head
 *   3. PUT  /lab/demands/:id/order    - Procurement ('procurement')
 *                                       -> Ordered_By_Procurement
 *   4. goods arrive at the Gate; the Gatekeeper logs an inward entry whose
 *      status follows the gate workflow (conditional QC -> auto stock).
 *
 * Items are free-text (name + qty) because the demanded items do not exist
 * in Inventory yet - there is no itemId to join with.
 */
const mongoose = require('mongoose');

const purchaseDemandItemSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    qty: { type: Number, required: true, min: 0.01 },
    _id: false
}, { strict: false });

const purchaseDemandSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },
    requestedBy: { type: String, default: null },
    requestedByName: { type: String, default: '' },
    department: { type: String, default: 'lab' },
    items: { type: [purchaseDemandItemSchema], default: [] },
    // Pending_Head_Approval -> Approved_By_Head -> Ordered_By_Procurement
    status: { type: String, default: 'Pending_Head_Approval', index: true },
    notes: { type: String, default: '' },
    approvedBy: { type: String, default: null },
    approvedByName: { type: String, default: '' },
    approvedAt: { type: Date, default: null },
    orderedBy: { type: String, default: null },
    orderedByName: { type: String, default: '' },
    orderedAt: { type: Date, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const PurchaseDemand = mongoose.models.PurchaseDemand || mongoose.model('PurchaseDemand', purchaseDemandSchema);

module.exports = PurchaseDemand;
