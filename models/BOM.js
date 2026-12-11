/**
 * Bill of Materials - defines the recipe for manufacturing one unit of a
 * finished good from raw materials.
 *
 *   finishedGoodId   - Inventory item code of the finished product
 *   finishedGoodName - denormalised item name for display
 *   rawMaterials     - array of { itemId, itemName, requiredQty }
 *                        requiredQty is the qty of raw material needed PER ONE
 *                        unit of finished good. A ProductionOrder multiplies
 *                        this by targetQuantity to compute total consumption.
 */
const mongoose = require('mongoose');

const bomLineSchema = new mongoose.Schema({
    itemId:   { type: String, required: true, trim: true },   // Inventory code
    itemName: { type: String, required: true, trim: true },
    requiredQty: { type: Number, required: true, min: [0, 'Quantity cannot be negative'] }
}, { _id: false });

const bomSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // e.g. BOM-...
    finishedGoodId:   { type: String, required: true, trim: true }, // Inventory code
    finishedGoodName: { type: String, required: true, trim: true },
    rawMaterials: [bomLineSchema],
    company: { type: String, default: null, index: true }
}, { timestamps: true });

bomSchema.index({ finishedGoodId: 1 });

const BOM = mongoose.models.BOM || mongoose.model('BOM', bomSchema);

module.exports = BOM;
