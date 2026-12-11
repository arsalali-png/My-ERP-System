/**
 * CORN LOT (Batch) - FIFO TRACEABILITY (Matco Starch Division).
 *
 * One lot is created automatically the moment a corn truck finishes unloading
 * and its tare weight is recorded (net committed into a silo/stack). Lots are
 * issued to Production strictly FIFO - the OLDEST active lot (unloadedDate
 * ascending) is always consumed first.
 */
const mongoose = require('mongoose');

const cornLotSchema = new mongoose.Schema({
    // LOT-2026-001 (auto-generated, per-year sequence)
    lotId: { type: String, required: true, unique: true, trim: true },
    tokenNumber: { type: String, required: true, trim: true, index: true },
    supplierName: { type: String, default: '', trim: true },
    vehicleNumber: { type: String, default: '', trim: true },
    // Exact storage unit the net weight was committed into ('Silo 1' | 'Stack-01' | ...)
    siloOrStackLocation: { type: String, default: '', trim: true },
    unloadedDate: { type: Date, default: Date.now, index: true },
    labMoisture: { type: Number, default: null },
    initialQuantity: { type: Number, required: true, min: 0 },   // kg
    availableQuantity: { type: Number, required: true, min: 0 }, // kg, decremented FIFO
    status: { type: String, enum: ['Active', 'Exhausted'], default: 'Active', index: true },
    // FIFO consumption history - the traceability chain to production batches.
    consumptions: [{
        quantityKg: { type: Number, required: true, min: 0 },
        productionRef: { type: String, default: '', maxLength: 120 },
        consumedBy: { type: String, default: '' },
        consumedAt: { type: Date, default: Date.now }
    }],
    company: { type: String, default: null, index: true }
}, { timestamps: true });

cornLotSchema.index({ status: 1, unloadedDate: 1 });

const CornLot = mongoose.models.CornLot || mongoose.model('CornLot', cornLotSchema);

module.exports = CornLot;
