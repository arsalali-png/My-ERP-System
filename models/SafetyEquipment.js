const mongoose = require('mongoose');

const safetyEquipmentSchema = new mongoose.Schema({
    equipCode: { type: String, unique: true, trim: true },
    equipmentType: { type: String, enum: ['Fire Extinguisher CO2', 'Fire Extinguisher DCP', 'Fire Hydrant Hose', 'First Aid Box', 'Gas Detector', 'Emergency Shower'], required: true },
    locationZone: { type: String, required: true, trim: true },
    lastInspectionDate: { type: String, default: '', trim: true },
    expiryOrRefillDate: { type: String, default: '', trim: true },
    status: { type: String, enum: ['Active_Valid', 'Expiring_Soon', 'Expired_Needs_Refill'], default: 'Active_Valid' },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

safetyEquipmentSchema.pre('save', async function autoCode() {
    if (!this.equipCode) {
        const Model = mongoose.models.SafetyEquipment || mongoose.model('SafetyEquipment');
        const count = await Model.countDocuments();
        this.equipCode = `SFT-${String(count + 1).padStart(3, '0')}`;
    }
});

const SafetyEquipment = mongoose.models.SafetyEquipment || mongoose.model('SafetyEquipment', safetyEquipmentSchema);

SafetyEquipment.SEED_EQUIPMENT = [
    { equipmentType: 'Fire Extinguisher CO2', locationZone: 'Boiler House', lastInspectionDate: '2026-10-01', expiryOrRefillDate: '2027-10-01', status: 'Active_Valid' },
    { equipmentType: 'Fire Extinguisher DCP', locationZone: 'Starch Flash Dryer', lastInspectionDate: '2026-10-01', expiryOrRefillDate: '2027-10-01', status: 'Active_Valid' },
    { equipmentType: 'Fire Hydrant Hose', locationZone: 'Silo Area', lastInspectionDate: '2026-09-01', expiryOrRefillDate: '2027-09-01', status: 'Active_Valid' },
    { equipmentType: 'First Aid Box', locationZone: 'Main Lab', lastInspectionDate: '2026-10-15', expiryOrRefillDate: '2027-10-15', status: 'Active_Valid' },
    { equipmentType: 'Gas Detector', locationZone: 'Boiler House', lastInspectionDate: '2026-10-01', expiryOrRefillDate: '2027-10-01', status: 'Active_Valid' }
];

module.exports = SafetyEquipment;