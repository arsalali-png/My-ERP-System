/**
 * Security Blacklist - CNICs barred from premises access.
 * Security & Gate Pass Management (Patch 1). One sample CNIC seeded.
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

function normalizeCnic(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 13) return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
    return String(raw || '').trim();
}

const securityBlacklistSchema = new mongoose.Schema({
    cnic: { type: String, required: true, unique: true, trim: true, index: true },
    personName: { type: String, default: '', trim: true },
    reason: { type: String, default: '', trim: true },
    flaggedBy: { type: String, default: '', trim: true },
    dateAddedPKT: { type: String, default: pktToday, trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

securityBlacklistSchema.pre('save', function normCnic() { if (this.cnic) this.cnic = normalizeCnic(this.cnic); });

const SecurityBlacklist = mongoose.models.SecurityBlacklist || mongoose.model('SecurityBlacklist', securityBlacklistSchema);
SecurityBlacklist.normalizeCnic = normalizeCnic;
module.exports = SecurityBlacklist;
