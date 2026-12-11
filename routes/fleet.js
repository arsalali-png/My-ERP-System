const express = require('express');
const mongoose = require('mongoose');

const FleetAsset = require('../models/FleetAsset');
const FuelIssueLog = require('../models/FuelIssueLog');
const VehicleTripLog = require('../models/VehicleTripLog');
const Inventory = require('../models/Inventory');
const { authenticate, requireRight, requireAnyEditRight, hasEditRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');

const router = express.Router();
router.use(authenticate);

function hasAnyEdit(user, keys) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return keys.some(k => rights.includes(k));
}

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

// Assets
router.get('/assets', asyncHandler(async (req, res) => {
    const data = await FleetAsset.find(scopeFilter(req)).sort({ assetCode: 1 }).lean();
    res.json({ data });
}));

router.post('/assets', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['vehicle_manage', 'fleet_head', 'fleet'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await new FleetAsset(applyScope({
        registrationOrSerial: String(body.registrationOrSerial || '').trim(),
        assetName: String(body.assetName || '').trim(),
        category: body.category,
        assignedDriverOrOperator: String(body.assignedDriverOrOperator || '').trim(),
        currentOdometerOrHours: Number(body.currentOdometerOrHours) || 0,
        expectedEfficiency: Number(body.expectedEfficiency) || 0,
        fitnessAndTokenExpiry: body.fitnessAndTokenExpiry || '',
        status: body.status || 'Active'
    }, req)).save();
    res.status(201).json(asset.toObject());
}));

router.put('/assets/:code/status', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['vehicle_manage', 'fleet_head', 'fleet'])) return res.status(403).json({ message: 'Forbidden' });
    const a = await FleetAsset.findOne({ assetCode: req.params.code });
    if (!a) return res.status(404).json({ message: 'Asset not found.' });
    a.status = req.body.status || a.status;
    await a.save();
    res.json(a.toObject());
}));

// Fuel issue
router.get('/fuel-issues', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.assetCode) q.assetCode = String(req.query.assetCode);
    const data = await FuelIssueLog.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/fuel-issues', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['fuel_issue', 'fleet'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await FleetAsset.findOne({ assetCode: body.assetCode });
    if (!asset) return res.status(404).json({ message: 'Asset not found.' });
    const prev = Number(body.previousReading != null ? body.previousReading : asset.currentOdometerOrHours);
    const curr = Number(body.currentReading);
    if (!(curr > prev)) return res.status(400).json({ message: 'currentReading must be > previousReading.' });

    const committed = await atomicOrRespond(req, res, async (session) => {
        const inv = await Inventory.findOne({ code: '401', ...scopeFilter(req) }).session(session);
        if (!inv) throw httpError(404, 'Diesel inventory item 401 not found.');
        if (Number(inv.qty) < Number(body.litersIssued)) throw httpError(409, 'Insufficient diesel stock.');
        inv.qty = Number(inv.qty) - Number(body.litersIssued);
        await inv.save({ session });

        // variance check
        const dist = curr - prev;
        const eff = body.litersIssued > 0 ? dist / Number(body.litersIssued) : 0;
        const expected = Number(asset.expectedEfficiency) || 0;
        let variance = false;
        if (expected > 0 && eff > 0) {
            // for vehicles: km/liter; worse if eff < expected*0.85
            if (eff < expected * 0.85) variance = true;
        }
        // for generators efficiency is liters/hour, expected maybe liters per hour; if eff is km? We'll handle: if expected<1 (generator) treat as liters/hour: hours = dist, consumption per hour = liters/hours; worse if > expected*1.15
        if (expected > 0 && expected < 1) {
            const lph = Number(body.litersIssued) / dist;
            if (lph > expected * 1.15) variance = true;
        }

        const log = await new FuelIssueLog(applyScope({
            date: body.date || pktToday(),
            assetCode: asset.assetCode,
            assetName: asset.assetName,
            litersIssued: Number(body.litersIssued),
            previousReading: prev,
            currentReading: curr,
            issuedBy: req.user.username,
            driverSignatureName: String(body.driverSignatureName || '').trim(),
            varianceAlert: variance
        }, req)).save({ session });

        asset.currentOdometerOrHours = curr;
        await asset.save({ session });

        // low fuel alert
        if (Number(inv.qty) < 1000) {
            await pushNotification({
                type: 'LOW_FUEL',
                title: 'Low diesel stock alert',
                message: `Factory diesel tank dropped to ${inv.qty} L (below 1000 L). Reorder required.`,
                right: 'inventory',
                dept: 'procurement',
                sourceModule: 'fleet',
                refType: 'inventory',
                refId: '401',
                raisedBy: req.user.username,
                company: inv.company
            }, session);
            await pushNotification({
                type: 'LOW_FUEL',
                title: 'Low diesel stock alert',
                message: `Factory diesel tank dropped to ${inv.qty} L (below 1000 L). Reorder required.`,
                right: 'procurement',
                sourceModule: 'fleet',
                refType: 'inventory',
                refId: '401',
                raisedBy: req.user.username,
                company: inv.company
            }, session);
        }

        if (variance) {
            await pushNotification({
                type: 'LOW_FUEL',
                title: `Fuel variance alert - ${asset.assetName}`,
                message: `Efficiency anomaly on ${asset.assetName}: actual ${eff.toFixed(2)} vs expected ${expected}. Possible theft/misuse. Logged by ${req.user.username}.`,
                right: 'fleet',
                sourceModule: 'fleet',
                refType: 'fuel-issue',
                refId: log.slipNumber,
                raisedBy: req.user.username,
                company: log.company
            }, session);
        }

        return { log: log.toObject(), variance, invQty: inv.qty };
    }, 'FUEL-ISSUE');
    if (!committed) return;

    await writeAudit(req, 'FUEL_ISSUE', 'fuel-issue', committed.log._id, { slip: committed.log.slipNumber, assetCode: body.assetCode, liters: body.litersIssued, variance: committed.variance });

    res.status(201).json(committed);
}));

// Trip logs
router.get('/trip-logs', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.assetCode) q.assetCode = String(req.query.assetCode);
    const data = await VehicleTripLog.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/trip-logs', asyncHandler(async (req, res) => {
    if (!hasAnyEdit(req.user, ['trip_log', 'fleet'])) return res.status(403).json({ message: 'Forbidden' });
    const body = req.body || {};
    const asset = await FleetAsset.findOne({ assetCode: body.assetCode });
    const trip = await new VehicleTripLog(applyScope({
        assetCode: body.assetCode,
        assetName: asset ? asset.assetName : '',
        driverName: String(body.driverName || '').trim(),
        purpose: body.purpose || 'Finished Goods Delivery',
        linkedDispatchChallan: String(body.linkedDispatchChallan || '').trim(),
        routeFromTo: String(body.routeFromTo || '').trim(),
        startReading: Number(body.startReading) || 0,
        endReading: Number(body.endReading) || 0,
        status: body.status || 'On_Route'
    }, req)).save();
    res.status(201).json(trip.toObject());
}));

router.put('/trip-logs/:id/complete', asyncHandler(async (req, res) => {
    const trip = await VehicleTripLog.findOne({ $or: [{ tripId: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] });
    if (!trip) return res.status(404).json({ message: 'Trip not found.' });
    trip.status = 'Completed_Gate_In';
    if (req.body.endReading != null) trip.endReading = Number(req.body.endReading);
    await trip.save();
    res.json(trip.toObject());
}));

// Summary KPI
router.get('/fleet-summary', asyncHandler(async (req, res) => {
    const assets = await FleetAsset.find(scopeFilter(req)).lean();
    const active = assets.filter(a => a.status === 'Active').length;
    const issues = await FuelIssueLog.find(scopeFilter(req)).lean();
    const today = pktToday();
    const todayIssues = issues.filter(i => (i.date || '').slice(0, 10) === today);
    const todayLiters = todayIssues.reduce((s, i) => s + (Number(i.litersIssued) || 0), 0);
    const inv = await Inventory.findOne({ code: '401' }).lean();
    const dieselStock = inv ? Number(inv.qty) : 0;
    const varianceAlerts = issues.filter(i => i.varianceAlert).length;
    res.json({
        liveDieselStockLiters: dieselStock,
        todayDieselIssuedLiters: todayLiters,
        activeVehiclesGenerators: active,
        fuelVarianceAlerts: varianceAlerts
    });
}));

module.exports = router;