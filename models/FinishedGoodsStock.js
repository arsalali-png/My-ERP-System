const mongoose = require('mongoose');

const finishedGoodsStockSchema = new mongoose.Schema({
    productCode: { type: String, required: true, unique: true, trim: true },
    productName: { type: String, required: true, trim: true },
    unit: { type: String, required: true, trim: true },
    availableQty: { type: Number, default: 0, min: 0 },
    reservedQty: { type: Number, default: 0, min: 0 },
    lastUpdated: { type: Date, default: Date.now }
}, { timestamps: true });

const FinishedGoodsStock = mongoose.models.FinishedGoodsStock || mongoose.model('FinishedGoodsStock', finishedGoodsStockSchema);

FinishedGoodsStock.SEED_PRODUCTS = [
    { productCode: 'FG-STARCH-50', productName: 'Native Starch (50kg Bag)', unit: 'Bags', availableQty: 0, reservedQty: 0 },
    { productCode: 'FG-GLUCOSE-300', productName: 'Liquid Glucose (300kg Drum)', unit: 'Drums', availableQty: 0, reservedQty: 0 },
    { productCode: 'FG-DEXTROSE-50', productName: 'Dextrose (50kg Bag)', unit: 'Bags', availableQty: 0, reservedQty: 0 },
    { productCode: 'FG-GLUTEN-50', productName: 'Corn Gluten (50kg Bag)', unit: 'Bags', availableQty: 0, reservedQty: 0 }
];

module.exports = FinishedGoodsStock;