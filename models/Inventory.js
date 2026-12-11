/**
 * Stock / material items.
 *
 * `code` is the natural REST identifier (routes address items as /inventory/:code)
 * and matches app.js getRecordKey(), which prefers the server-owned business key
 * over any client-side helper field.
 */
const mongoose = require('mongoose');

const inventorySchema = new mongoose.Schema({
    code: { type: String, required: [true, 'Item code is required'], unique: true, trim: true },
    sku: { type: String, required: [true, 'Item name is required'], trim: true },
    category: { type: String, required: true, trim: true },
    rack: { type: String, default: 'Rack A-1', trim: true },
    qty: { type: Number, default: 0, min: [0, 'Quantity cannot be negative'] },
    minQty: { type: Number, default: 5, min: 0 },
    price: { type: Number, default: 0, min: [0, 'Price cannot be negative'] },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

inventorySchema.index({ category: 1 });
inventorySchema.index({ code: 'text', sku: 'text' });

const Inventory = mongoose.models.Inventory || mongoose.model('Inventory', inventorySchema);

module.exports = Inventory;