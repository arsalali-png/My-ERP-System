/**
 * VENDOR QUALITY SYNC BRIDGE (Procurement Vendor Master <-> Lab / Weighbridge).
 *
 * Every corn token (delivery) of a supplier is aggregated live from the
 * weighbridge + Lab QC records to recompute the 0-100% quality score used by
 * the Procurement Vendor Master. This module is shared so the scorecard is
 * refreshed both when Procurement reads the master AND immediately after a
 * Lab Sample 1 rejection / Sample 2 hold rejection is recorded.
 *
 * Rules:
 *   - deliveries      = every corn token logged for the supplier.
 *   - rejects         = Initial_Rejected + Partial_Rejected_To_Tare +
 *                       Sample 2 hold resolution 'Rejected_Stop'.
 *   - qualityScore    = 100 x (1 - rejects/deliveries) - moisture penalty,
 *                       clamped to 0..100.
 *   - A vendor crossing the risk line is auto-flagged 'High_Risk_Warning'
 *     (never overriding a manual blacklist or a pending onboarding).
 *   - When a vendor first reaches REJECTION_ALERT_THRESHOLD rejections the
 *     Head of Procurement (tariq.mahmood, right 'procurement_head') is alerted
 *     exactly once per threshold crossing.
 */
const Vendor = require('../models/Vendor');
const CornToken = require('../models/CornToken');
const { pushNotification } = require('./notify');

const REJECTION_ALERT_THRESHOLD = 3;

/**
 * Recompute every vendor's delivery / rejection / quality figures.
 *
 * @param {object} [options]
 * @param {string} [options.triggeredBy] username that caused the sync (audit copy)
 * @param {string} [options.reason]      human label for the alert copy
 * @returns {Promise<Array>} the updated vendor documents
 */
async function syncVendorQuality(options = {}) {
    const triggeredBy = String(options.triggeredBy || 'system');
    const reason = String(options.reason || 'quality sync');

    const vendors = await Vendor.find({});
    if (!vendors.length) return vendors;

    const agg = await CornToken.aggregate([
        { $match: { supplierName: { $nin: ['', null] } } },
        {
            $group: {
                _id: '$supplierName',
                deliveries: { $sum: 1 },
                rejects: {
                    $sum: {
                        $cond: [{
                            $or: [
                                { $eq: ['$status', 'Initial_Rejected'] },
                                { $eq: ['$status', 'Partial_Rejected_To_Tare'] },
                                { $eq: ['$sample2Hold.resolution', 'Rejected_Stop'] }
                            ]
                        }, 1, 0]
                    }
                },
                avgMoisture: { $avg: '$sample1Lab.moisture' }
            }
        }
    ]);

    const byName = new Map(agg.map((row) => [String(row._id).trim().toLowerCase(), row]));
    const alerts = [];

    for (const vendor of vendors) {
        const row = byName.get(String(vendor.name).trim().toLowerCase());
        const deliveries = row ? row.deliveries : 0;
        const rejects = row ? row.rejects : 0;
        const avgMoisture = row && row.avgMoisture != null ? row.avgMoisture : null;

        let score = 100;
        if (deliveries > 0) {
            score = 100 * (1 - rejects / deliveries);
            if (avgMoisture != null) score -= Math.max(0, avgMoisture - 14) * 4;
        }
        score = Math.max(0, Math.min(100, Math.round(score * 10) / 10));

        let changed = false;
        if (vendor.totalDeliveries !== deliveries) { vendor.totalDeliveries = deliveries; changed = true; }
        if (vendor.rejectionsCount !== rejects) { vendor.rejectionsCount = rejects; changed = true; }
        if (vendor.qualityScore !== score) { vendor.qualityScore = score; changed = true; }

        // Risk flagging (never touches Blacklisted / Pending_Approval).
        const risky = deliveries >= 3 && (score < 60 || rejects >= 3);
        if (risky && vendor.status === 'Approved') {
            vendor.status = 'High_Risk_Warning';
            vendor.autoFlagged = true;
            vendor.statusNote = `Auto-flagged: ${rejects}/${deliveries} rejected deliveries, quality score ${score}%.`;
            changed = true;
        } else if (!risky && vendor.autoFlagged && vendor.status === 'High_Risk_Warning') {
            vendor.status = 'Approved';
            vendor.autoFlagged = false;
            vendor.statusNote = 'Auto-restored: rejection history recovered.';
            changed = true;
        }

        // Threshold alert to the Head of Procurement - once per crossing.
        const alerted = Number(vendor.lastAlertedRejections || 0);
        if (rejects >= REJECTION_ALERT_THRESHOLD) {
            if (alerted < REJECTION_ALERT_THRESHOLD) {
                vendor.lastAlertedRejections = rejects;
                changed = true;
                alerts.push({ vendor, rejects, deliveries, score });
            }
        } else if (alerted !== rejects) {
            vendor.lastAlertedRejections = rejects;
            changed = true;
        }

        // eslint-disable-next-line no-await-in-loop
        if (changed) await vendor.save();
    }

    for (const alert of alerts) {
        const { vendor, rejects, deliveries, score } = alert;
        // eslint-disable-next-line no-await-in-loop
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `Vendor ${vendor.name} hit ${rejects} rejections`,
            message: `${vendor.vendorCode} (${vendor.name}) now has ${rejects} rejected deliveries across ${deliveries} trucks (quality score ${score}%, ${reason} by ${triggeredBy}). Review the Vendor Master and consider blacklisting.`,
            right: 'procurement_head',
            sourceModule: 'procurement',
            refType: 'vendor',
            refId: vendor.vendorCode,
            raisedBy: triggeredBy,
            company: vendor.company
        });
    }

    return vendors;
}

module.exports = { syncVendorQuality, REJECTION_ALERT_THRESHOLD };
