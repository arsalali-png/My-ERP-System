/**
 * WAREHOUSE STORAGE & CAPACITY MANAGEMENT (Matco Starch Division).
 *
 * One document per physical storage unit (silo, platform or corn stack).
 * The Corn Procurement workflow writes into it:
 *
 *   - allocate  -> capacity check, then gross weight RESERVED  (reservedKg)
 *   - tare      -> net weight committed into stock, reservation released
 *
 * Strict caps:
 *   Silo 1 / Silo 2 : 10,000 Tons  (10,000,000 kg)
 *   Platform        :  5,000 Tons  ( 5,000,000 kg)
 *   Stack-<n>       :  1,000 Tons  ( 1,000,000 kg) per stack, dynamic
 */
const mongoose = require('mongoose');

const SILO_MAX_KG = 10000000;     // 10,000 Tons
const PLATFORM_MAX_KG = 5000000;  //  5,000 Tons
const STACK_MAX_KG = 1000000;     //  1,000 Tons per stack

const warehouseStorageSchema = new mongoose.Schema({
    // Physical unit name: 'Silo 1' | 'Silo 2' | 'Platform' | 'Stack-<n>'
    location: { type: String, required: true, unique: true, trim: true },
    unitType: { type: String, required: true, enum: ['Silo', 'Platform', 'Stack'] },
    maxCapacityKg: { type: Number, required: true, min: 0 },
    // Committed net corn (weighed & accepted).
    currentStockKg: { type: Number, default: 0, min: 0 },
    // Corn of trucks allocated but not yet tare-weighed (still in the silo
    // intake pit) - reserved so two trucks can never over-book one unit.
    reservedKg: { type: Number, default: 0, min: 0 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const WarehouseStorage = mongoose.models.WarehouseStorage || mongoose.model('WarehouseStorage', warehouseStorageSchema);
WarehouseStorage.SILO_MAX_KG = SILO_MAX_KG;
WarehouseStorage.PLATFORM_MAX_KG = PLATFORM_MAX_KG;
WarehouseStorage.STACK_MAX_KG = STACK_MAX_KG;
WarehouseStorage.STANDARD_UNITS = [
    { location: 'Silo 1', unitType: 'Silo', maxCapacityKg: SILO_MAX_KG },
    { location: 'Silo 2', unitType: 'Silo', maxCapacityKg: SILO_MAX_KG },
    { location: 'Platform', unitType: 'Platform', maxCapacityKg: PLATFORM_MAX_KG }
];

module.exports = WarehouseStorage;
