/**
 * APPROVED VENDOR MASTER (Procurement Department).
 *
 * The single source of truth for who Matco buys from. A vendor is onboarded by
 * the Vendor & GRN Coordinator (hamza.rizvi) as 'Pending_Approval'; only the
 * Head of Procurement (tariq.mahmood) or the SUPERADMIN can approve, warn or
 * blacklist it. Blacklisted vendors are refused at PO creation AND at the gate
 * (both corn tokens and PO-linked inward passes).
 *
 * Quality score is auto-synced from the corn/lab rejection history - see
 * routes/procurement.js syncVendorQuality().
 */
const mongoose = require('mongoose');

const VENDOR_CATEGORIES = ['General', 'Chemical', 'Grain', 'Boiler Fuel'];
const VENDOR_STATUSES = ['Pending_Approval', 'Approved', 'High_Risk_Warning', 'Blacklisted'];

const vendorSchema = new mongoose.Schema({
    vendorCode: { type: String, required: true, unique: true, trim: true, index: true },
    name: { type: String, required: [true, 'Vendor name is required'], trim: true, maxLength: 160, index: true },
    category: { type: String, enum: VENDOR_CATEGORIES, default: 'General', index: true },
    ntnNumber: { type: String, default: '', trim: true, maxLength: 40 },
    strnNumber: { type: String, default: '', trim: true, maxLength: 40 },
    bankDetails: { type: String, default: '', trim: true, maxLength: 300 },
    contactPerson: { type: String, default: '', trim: true, maxLength: 120 },
    phone: { type: String, default: '', trim: true, maxLength: 40 },
    status: { type: String, enum: VENDOR_STATUSES, default: 'Pending_Approval', index: true },
    totalDeliveries: { type: Number, default: 0, min: 0 },
    rejectionsCount: { type: Number, default: 0, min: 0 },
    qualityScore: { type: Number, default: 100, min: 0, max: 100 },
    // Highest rejection count already alerted to the Head of Procurement - keeps
    // the "3 rejections" bell alert from firing on every scorecard read.
    lastAlertedRejections: { type: Number, default: 0, min: 0 },
    onboardedBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    approvedAt: { type: Date, default: null },
    autoFlagged: { type: Boolean, default: false },
    statusNote: { type: String, default: '', maxLength: 300 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

vendorSchema.index({ name: 1, company: 1 });

const Vendor = mongoose.models.Vendor || mongoose.model('Vendor', vendorSchema);
Vendor.CATEGORIES = VENDOR_CATEGORIES;
Vendor.STATUSES = VENDOR_STATUSES;

module.exports = Vendor;
