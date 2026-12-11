/**
 * SUPPLIER QUALITY SCORECARD & RISK RATING (Matco Starch Division).
 *
 * One document per corn supplier. Performance metrics (trucks, rejections,
 * moisture) are computed LIVE from CornToken records; this collection keeps
 * the persisted RISK STATUS:
 *
 *   'Preferred'          - green (default)
 *   'High_Risk_Warning'  - yellow, auto-set when total rejections >= 3
 *   'Blacklisted'        - red, set ONLY by Admin or Lab Head; blocks new
 *                          gate tokens for the supplier
 */
const mongoose = require('mongoose');

const SUPPLIER_STATUSES = ['Preferred', 'High_Risk_Warning', 'Blacklisted'];
const AUTO_FLAG_REJECTIONS = 3;   // rejections (S1 or S2 hold) that trigger the warning

const supplierScorecardSchema = new mongoose.Schema({
    supplierName: { type: String, required: true, unique: true, trim: true },
    status: { type: String, enum: SUPPLIER_STATUSES, default: 'Preferred', index: true },
    // Who last set the status: a username, or 'auto' for the 3-rejection rule.
    statusBy: { type: String, default: '' },
    statusAt: { type: Date, default: null },
    // True when the yellow warning was set automatically (can auto-revert).
    autoFlagged: { type: Boolean, default: false },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const SupplierScorecard = mongoose.models.SupplierScorecard || mongoose.model('SupplierScorecard', supplierScorecardSchema);
SupplierScorecard.STATUSES = SUPPLIER_STATUSES;
SupplierScorecard.AUTO_FLAG_REJECTIONS = AUTO_FLAG_REJECTIONS;

module.exports = SupplierScorecard;
