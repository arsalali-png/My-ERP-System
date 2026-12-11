/**
 * Storage unit initialization - idempotent seed of the standard warehouse
 * storage units (Silo 1, Silo 2, Platform) with their strict tonnage caps.
 * Stack units are dynamic and self-create on first allocation.
 * Never resets stock: existing documents are left untouched.
 */
const WarehouseStorage = require('../models/WarehouseStorage');

async function ensureStorageUnits() {
    for (const unit of WarehouseStorage.STANDARD_UNITS) {
        // eslint-disable-next-line no-await-in-loop
        await WarehouseStorage.updateOne(
            { location: unit.location },
            { $setOnInsert: { ...unit, currentStockKg: 0, reservedKg: 0 } },
            { upsert: true }
        );
    }
}

module.exports = { ensureStorageUnits };
