/**
 * Contractor daily gate attendance - Patch 2.
 * One row per contractor gate-in (with matching gate-out when they leave).
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

const contractorAttendanceSchema = new mongoose.Schema({
    contractorPassId: { type: String, required: true, trim: true, index: true },
    workerName: { type: String, default: '', trim: true },
    companyName: { type: String, default: '', trim: true },
    cnic: { type: String, default: '', trim: true, index: true },
    workZone: { type: String, default: '', trim: true },
    datePKT: { type: String, default: pktToday, trim: true },
    checkInTimePKT: { type: Date, default: Date.now },
    checkOutTimePKT: { type: Date, default: null },
    checkedInBy: { type: String, default: '', trim: true },
    checkedOutBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const ContractorAttendance = mongoose.models.ContractorAttendance || mongoose.model('ContractorAttendance', contractorAttendanceSchema);
module.exports = ContractorAttendance;
