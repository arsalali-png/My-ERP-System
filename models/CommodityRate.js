/**
 * DAILY COMMODITY / MANDI SPOT RATE BOARD (Procurement Department).
 *
 * One locked rate card per business day (YYYY-MM-DD, Pakistan time). The Grain
 * & Commodity Buyer (usman.khalid) or the Head of Procurement locks today's
 * rates for Corn (per 40kg Maund and per Ton), Patay/Husk and Corn Shells.
 *
 * Finance's corn payment queue falls back to the active day's card when no
 * supplier Rate Agreement exists (see routes/finance.js), so the weighbridge
 * token is always billable at the locked spot rate.
 */
const mongoose = require('mongoose');

const RATE_STATUSES = ['Active', 'Superseded'];

const commodityRateSchema = new mongoose.Schema({
    date: { type: String, required: true, trim: true, index: true },   // YYYY-MM-DD (PKT)
    cornRatePerMaund: { type: Number, default: 0, min: 0 },
    cornRatePerTon: { type: Number, default: 0, min: 0 },
    patayHuskRatePerTon: { type: Number, default: 0, min: 0 },
    cornShellsRatePerTon: { type: Number, default: 0, min: 0 },
    lockedBy: { type: String, required: true, trim: true },
    lockedAt: { type: Date, default: Date.now },
    status: { type: String, enum: RATE_STATUSES, default: 'Active', index: true },
    notes: { type: String, default: '', maxLength: 300 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

commodityRateSchema.index({ date: 1, company: 1 }, { unique: true });

const CommodityRate = mongoose.models.CommodityRate || mongoose.model('CommodityRate', commodityRateSchema);
CommodityRate.STATUSES = RATE_STATUSES;

/** Today's date in Pakistan Standard Time as YYYY-MM-DD. */
CommodityRate.todayPKT = function todayPKT() {
    return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date());
};

/** Maps a corn material category to the rate field that prices it. */
CommodityRate.rateFieldFor = function rateFieldFor(materialCategory) {
    const label = String(materialCategory || '').toLowerCase();
    if (label.includes('patay') || label.includes('husk')) return 'patayHuskRatePerTon';
    if (label.includes('shell')) return 'cornShellsRatePerTon';
    return 'cornRatePerTon';
};

module.exports = CommodityRate;
