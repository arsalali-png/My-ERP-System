/**
 * Production Order - a manufacturing job that consumes raw materials from the
 * Store and produces finished goods, all inside ONE atomic transaction.
 *
 *   bomId             - references the BOM that defines the recipe
 *   targetQuantity    - how many finished units to produce
 *   status            - Pending | In-Progress | Completed
 *   startDate         - when production began
 *   completionDate    - when it was marked Completed
 *
 * On completion (inside a single MongoDB transaction):
 *   1. Compute total raw material needed = BOM.requiredQty * targetQuantity
 *      per line item.
 *   2. Check Store Inventory has sufficient stock for every raw material
 *      (400 if any is short).
 *   3. Deduct consumed quantities from each raw-material Inventory item.
 *   4. Add targetQuantity of the Finished Good to Inventory (create or
 *      increment).
 *   5. Flip status to 'Completed' and stamp completionDate.
 */
const mongoose = require('mongoose');

const productionOrderSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // e.g. PROD-...
    bomId: { type: String, required: true, trim: true },
    bomFinishedGoodName: { type: String, required: true, trim: true },
    targetQuantity: { type: Number, required: true, min: [1, 'Quantity must be >= 1'] },
    status: {
        type: String,
        enum: ['Pending', 'In-Progress', 'Completed'],
        default: 'Pending'
    },
    startDate: { type: Date },
    completionDate: { type: Date },
    createdBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

productionOrderSchema.index({ status: 1 });
productionOrderSchema.index({ createdAt: -1 });

const ProductionOrder = mongoose.models.ProductionOrder || mongoose.model('ProductionOrder', productionOrderSchema);

module.exports = ProductionOrder;
