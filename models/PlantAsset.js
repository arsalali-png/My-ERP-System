const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const plantAssetSchema = new mongoose.Schema({
    assetCode: { type: String, unique: true, trim: true },
    machineName: { type: String, required: true, trim: true },
    section: {
        type: String,
        required: true,
        enum: ['Wet Milling & Grinding', 'Centrifuge & Separation', 'Starch Flash Dryer', 'Glucose Refinery', 'Boiler & Powerhouse', 'Silo Conveyors']
    },
    manufacturer: { type: String, default: '', trim: true },
    criticality: { type: String, enum: ['Critical', 'High', 'Normal'], default: 'Normal' },
    status: { type: String, enum: ['Operational', 'Under_Maintenance', 'Breakdown_Stopped'], default: 'Operational' },
    lastServiceDate: { type: String, default: '', trim: true },
    nextServiceDueDate: { type: String, default: '', trim: true },
    totalDowntimeHours: { type: Number, default: 0, min: 0 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

plantAssetSchema.pre('save', async function autoCode() {
    if (!this.assetCode) {
        const Model = mongoose.models.PlantAsset || mongoose.model('PlantAsset');
        const count = await Model.countDocuments();
        this.assetCode = `MCH-${String(count + 1).padStart(3, '0')}`;
    }
});

const PlantAsset = mongoose.models.PlantAsset || mongoose.model('PlantAsset', plantAssetSchema);

PlantAsset.SEED_ASSETS = [
    { machineName: 'Wet Milling Grinder #1', section: 'Wet Milling & Grinding', manufacturer: 'Matco', criticality: 'Critical', status: 'Operational' },
    { machineName: 'Starch Separation Centrifuge #2', section: 'Centrifuge & Separation', manufacturer: 'Matco', criticality: 'Critical', status: 'Operational' },
    { machineName: 'Flash Dryer Unit A', section: 'Starch Flash Dryer', manufacturer: 'Matco', criticality: 'High', status: 'Operational' },
    { machineName: 'Steam Boiler #1 (Husk/Shell)', section: 'Boiler & Powerhouse', manufacturer: 'Matco', criticality: 'Critical', status: 'Operational' },
    { machineName: 'Silo Intake Bucket Elevator', section: 'Silo Conveyors', manufacturer: 'Matco', criticality: 'High', status: 'Operational' }
];

module.exports = PlantAsset;