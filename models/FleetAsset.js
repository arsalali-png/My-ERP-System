const mongoose = require('mongoose');

const fleetAssetSchema = new mongoose.Schema({
    assetCode: { type: String, unique: true, trim: true },
    registrationOrSerial: { type: String, default: '', trim: true },
    assetName: { type: String, required: true, trim: true },
    category: { type: String, enum: ['Delivery Truck', 'Silo Loader / Tractor', 'Staff Van', 'Backup Generator'], required: true },
    assignedDriverOrOperator: { type: String, default: '', trim: true },
    currentOdometerOrHours: { type: Number, default: 0, min: 0 },
    expectedEfficiency: { type: Number, default: 0, min: 0 },
    fitnessAndTokenExpiry: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Active', 'In_Maintenance', 'Grounded'], default: 'Active' },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

fleetAssetSchema.pre('save', async function autoCode() {
    if (!this.assetCode) {
        const Model = mongoose.models.FleetAsset || mongoose.model('FleetAsset');
        const count = await Model.countDocuments();
        this.assetCode = `FLT-${String(count + 1).padStart(3, '0')}`;
    }
});

const FleetAsset = mongoose.models.FleetAsset || mongoose.model('FleetAsset', fleetAssetSchema);

FleetAsset.SEED_ASSETS = [
    { registrationOrSerial: 'FSD-8821', assetName: 'Mazda Delivery Truck #1', category: 'Delivery Truck', assignedDriverOrOperator: 'Driver A', currentOdometerOrHours: 12000, expectedEfficiency: 8, fitnessAndTokenExpiry: '2027-01-01', status: 'Active' },
    { registrationOrSerial: 'FSD-8822', assetName: 'Silo Tractor Loader #2', category: 'Silo Loader / Tractor', assignedDriverOrOperator: 'Operator B', currentOdometerOrHours: 4500, expectedEfficiency: 6, fitnessAndTokenExpiry: '2027-01-01', status: 'Active' },
    { registrationOrSerial: 'FSD-8823', assetName: 'Staff Van #1', category: 'Staff Van', assignedDriverOrOperator: 'Driver C', currentOdometerOrHours: 8000, expectedEfficiency: 10, fitnessAndTokenExpiry: '2027-01-01', status: 'Active' },
    { registrationOrSerial: 'GEN-CAT-500KVA', assetName: 'Caterpillar 500kVA Backup Generator', category: 'Backup Generator', assignedDriverOrOperator: 'Gen Op', currentOdometerOrHours: 1200, expectedEfficiency: 0.25, fitnessAndTokenExpiry: '2027-01-01', status: 'Active' }
];

module.exports = FleetAsset;