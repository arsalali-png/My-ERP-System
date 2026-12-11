/**
 * Export & International Trade (Patch 1).
 *   ExportBuyer + ExportShipment (Proforma Invoice -> Export Order lifecycle).
 *   Cross-dept bridges: FinishedGoodsStock validation + Lab COA attach.
 */
const express = require('express');

const ExportBuyer = require('../models/ExportBuyer');
const ExportShipment = require('../models/ExportShipment');
const FinishedGoodsStock = require('../models/FinishedGoodsStock');
const FinanceVoucher = require('../models/FinanceVoucher');
const LedgerAccount = require('../models/LedgerAccount');
const { authenticate, requireRight, requireAnyRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { asyncHandler, httpError } = require('../utils/helpers');
const { pushNotification } = require('../utils/notify');
const { atomicOrRespond } = require('../utils/transactions');

const router = express.Router();
router.use(authenticate);

// ---------------------------------------------------------------------------
// BUYERS
// ---------------------------------------------------------------------------
router.get('/buyers', requireAnyRight('export', 'export_view'), asyncHandler(async (req, res) => {
    const data = await ExportBuyer.find(scopeFilter(req)).sort({ companyName: 1 }).lean();
    res.json({ data });
}));

router.post('/buyers', requireAnyRight('export', 'pi_create', 'doc_prepare'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    if (!body.companyName) throw httpError(400, 'companyName is required.');
    const buyer = await new ExportBuyer(applyScope({
        companyName: String(body.companyName).trim(),
        country: String(body.country || '').trim(),
        portOfDischarge: String(body.portOfDischarge || '').trim(),
        contactPerson: String(body.contactPerson || '').trim(),
        email: String(body.email || '').trim(),
        currency: body.currency || 'USD',
        paymentTerm: body.paymentTerm || '100% Advance TT',
        receivableForeignCurrency: Number(body.receivableForeignCurrency) || 0,
        status: body.status || 'Active'
    }, req)).save();
    await writeAudit(req, 'CREATE', 'export-buyer', buyer.buyerCode, { companyName: buyer.companyName });
    res.status(201).json(buyer.toObject());
}));

// ---------------------------------------------------------------------------
// SHIPMENTS / PROFORMA INVOICES
// ---------------------------------------------------------------------------
router.get('/shipments', requireAnyRight('export', 'export_view'), asyncHandler(async (req, res) => {
    const data = await ExportShipment.find(scopeFilter(req)).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

// NOTE: specific /shipments/<name> routes must precede /shipments/:id
router.get('/shipments/stuffing-queue', requireAnyRight('inventory', 'warehouse', 'export'), asyncHandler(async (req, res) => {
    const data = await ExportShipment.find({ ...scopeFilter(req), status: 'PI_Approved_Awaiting_Stuffing' }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));
router.get('/shipments/gate-queue', requireAnyRight('gate', 'export', 'shipment_clear'), asyncHandler(async (req, res) => {
    const data = await ExportShipment.find({ ...scopeFilter(req), status: 'Container_Loaded_At_Warehouse' }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));
router.get('/shipments/realization-queue', requireAnyRight('accounts', 'finance', 'finance_head', 'ar_manage', 'export'), asyncHandler(async (req, res) => {
    const data = await ExportShipment.find({ ...scopeFilter(req), status: { $in: ['Customs_GD_Cleared_Gate_Out', 'Realized_In_Bank'] } }).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.get('/shipments/:id', requireAnyRight('export', 'export_view'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] }).lean();
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    res.json(ship);
}));

// POST /shipments - hina.doc drafts a Proforma Invoice (PI)
router.post('/shipments', requireAnyRight('export', 'pi_create'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const items = Array.isArray(body.items) ? body.items : [];
    if (!body.buyerId && !body.buyerName) throw httpError(400, 'buyerId or buyerName is required.');
    if (!items.length) throw httpError(400, 'At least one item line is required.');

    // BRIDGE 1: Finished Goods Stock validation
    for (const it of items) {
        if (!it.productCode) continue;
        const fg = await FinishedGoodsStock.findOne({ productCode: it.productCode }).lean();
        if (fg && Number(fg.availableQty) < Number(it.bagsOrDrumsQty || 0)) {
            return res.status(409).json({ message: `Insufficient finished goods stock for ${it.productCode}: ${fg.availableQty} available, ${it.bagsOrDrumsQty} requested.` });
        }
    }

    const buyer = body.buyerId ? await ExportBuyer.findOne({ buyerCode: body.buyerId }).lean() : null;
    const ship = await new ExportShipment(applyScope({
        buyerId: String(body.buyerId || '').trim(),
        buyerName: body.buyerName || (buyer ? buyer.companyName : ''),
        country: body.country || (buyer ? buyer.country : ''),
        portOfLoading: body.portOfLoading || 'Karachi Port (KICT)',
        portOfDischarge: body.portOfDischarge || (buyer ? buyer.portOfDischarge : ''),
        incoterm: body.incoterm || 'FOB Karachi',
        currency: body.currency || (buyer ? buyer.currency : 'USD'),
        exchangeRatePKR: Number(body.exchangeRatePKR) || 278.5,
        items: items.map(it => ({
            productCode: String(it.productCode || '').trim(), productName: String(it.productName || '').trim(),
            bagsOrDrumsQty: Number(it.bagsOrDrumsQty) || 0, netWeightTons: Number(it.netWeightTons) || 0,
            unitPriceFX: Number(it.unitPriceFX) || 0, lineTotalFX: Number(it.lineTotalFX) || 0
        })),
        containerNumber: String(body.containerNumber || '').trim(),
        customsSealNumber: String(body.customsSealNumber || '').trim(),
        gdNumber: String(body.gdNumber || '').trim(),
        shippingLine: String(body.shippingLine || '').trim(),
        certificates: {
            certificateOfOrigin: Boolean(body.certificates && body.certificates.certificateOfOrigin),
            halalCert: Boolean(body.certificates && body.certificates.halalCert),
            healthAndPhytosanitary: Boolean(body.certificates && body.certificates.healthAndPhytosanitary),
            labCoaAttached: Boolean(body.certificates && body.certificates.labCoaAttached)
        },
        status: 'PI_Pending_Approval',
        createdBy: req.user.username
    }, req)).save();

    await pushNotification({
        type: 'EXPORT_PI', title: `Proforma Invoice ${ship.piNumber}`,
        message: `${req.user.username} drafted PI ${ship.piNumber} for ${ship.buyerName} (${ship.currency} ${ship.totalAmountFX}). Awaiting Export Manager approval.`,
        right: 'export', sourceModule: 'export', refType: 'export-shipment', refId: ship.exportRef, raisedBy: req.user.username, company: ship.company
    });
    await writeAudit(req, 'CREATE', 'export-shipment', ship.exportRef, { piNumber: ship.piNumber, totalAmountFX: ship.totalAmountFX });
    res.status(201).json(ship.toObject());
}));

// PUT /shipments/:id/approve-pi - usman.export approves the Proforma Invoice
router.put('/shipments/:id/approve-pi', requireAnyRight('export_head', 'pi_approve'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    if (ship.status !== 'PI_Pending_Approval') return res.status(409).json({ message: `Shipment is ${ship.status}.` });
    ship.status = 'PI_Approved_Awaiting_Stuffing';
    ship.approvedBy = req.user.username;
    await ship.save();
    await pushNotification({
        type: 'EXPORT_PI', title: `PI Approved - ${ship.piNumber}`,
        message: `${req.user.username} approved PI ${ship.piNumber} for ${ship.buyerName} (${ship.currency} ${ship.totalAmountFX}). Container stuffing can begin.`,
        right: 'export', sourceModule: 'export', refType: 'export-shipment', refId: ship.exportRef, raisedBy: req.user.username, company: ship.company
    });
    await writeAudit(req, 'APPROVE', 'export-shipment', ship.exportRef, { approvedBy: req.user.username });
    res.json(ship.toObject());
}));

// PUT /shipments/:id/coa - Lab Head (nadeem.tahir) or export attaches verified batch QC COA
router.put('/shipments/:id/coa', requireAnyRight('lab_head', 'export', 'export_head', 'pi_create', 'doc_prepare'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    ship.certificates = ship.certificates || {};
    ship.certificates.labCoaAttached = true;
    ship.markModified('certificates');
    await ship.save();
    await writeAudit(req, 'COA_ATTACH', 'export-shipment', ship.exportRef, { by: req.user.username });
    res.json(ship.toObject());
}));

// PUT /shipments/:id - update shipment fields (container, GD, certificates, status forward)
router.put('/shipments/:id', requireAnyRight('export', 'pi_create', 'shipment_clear'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    const body = req.body || {};
    for (const f of ['containerNumber', 'customsSealNumber', 'gdNumber', 'shippingLine', 'exchangeRatePKR', 'currency', 'incoterm', 'portOfDischarge']) if (body[f] !== undefined) ship[f] = body[f];
    if (body.certificates) { ship.certificates = Object.assign({}, ship.certificates, body.certificates); ship.markModified('certificates'); }
    await ship.save();
    await writeAudit(req, 'UPDATE', 'export-shipment', ship.exportRef, {});
    res.json(ship.toObject());
}));

// ---------------------------------------------------------------------------
// TAB 3: EXPORT DOCUMENTATION CHECKLIST + CONTAINER DETAILS (Patch 2)
// ---------------------------------------------------------------------------
// PUT /shipments/:id/documents - hina.doc records cert readiness + shipping/container/GD details
router.put('/shipments/:id/documents', requireAnyRight('export', 'pi_create', 'doc_prepare'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    const body = req.body || {};
    ship.certificates = ship.certificates || {};
    if (body.certificates) { ship.certificates = Object.assign({}, ship.certificates, body.certificates); }
    ship.markModified('certificates');
    for (const f of ['shippingLine', 'containerNumber', 'customsSealNumber', 'gdNumber']) if (body[f] !== undefined) ship[f] = String(body[f]).trim();
    await ship.save();
    await writeAudit(req, 'DOC_UPDATE', 'export-shipment', ship.exportRef, {});
    res.json(ship.toObject());
}));

// PUT /shipments/:id/confirm-stuffed - Bridge 1: Warehouse confirms container stuffed & sealed
router.put('/shipments/:id/confirm-stuffed', requireAnyRight('inventory', 'warehouse', 'export', 'shipment_clear'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);

    const committed = await atomicOrRespond(req, res, async (session) => {
        const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] }).session(session);
        if (!ship) { const e = new Error('Export shipment not found.'); e.status = 404; throw e; }
        if (ship.status !== 'PI_Approved_Awaiting_Stuffing') { const e = new Error(`Shipment is ${ship.status}.`); e.status = 409; throw e; }

        // body may supply container + seal now
        if (req.body) {
            if (req.body.containerNumber !== undefined) ship.containerNumber = String(req.body.containerNumber).trim();
            if (req.body.customsSealNumber !== undefined) ship.customsSealNumber = String(req.body.customsSealNumber).trim();
        }
        if (!ship.containerNumber) { const e = new Error('containerNumber is required.'); e.status = 400; throw e; }
        if (!ship.customsSealNumber) { const e = new Error('customsSealNumber is required.'); e.status = 400; throw e; }

        // atomically deduct exact bag/drum quantities from FinishedGoodsStock
        for (const it of (ship.items || [])) {
            if (!it.productCode || !it.bagsOrDrumsQty) continue;
            const fg = await FinishedGoodsStock.findOne({ productCode: it.productCode }).session(session);
            if (fg) {
                const upd = await FinishedGoodsStock.updateOne(
                    { productCode: it.productCode, availableQty: { $gte: it.bagsOrDrumsQty } },
                    { $inc: { availableQty: -Number(it.bagsOrDrumsQty) } },
                    { session }
                );
                if (upd.modifiedCount === 0) { const e = new Error(`Insufficient stock for ${it.productCode}.`); e.status = 409; throw e; }
            }
        }

        ship.status = 'Container_Loaded_At_Warehouse';
        await ship.save({ session });
        await writeAudit(req, 'CONFIRM_STUFFED', 'export-shipment', ship.exportRef, { by: req.user.username });
        return ship.toObject();
    }, 'EXPORT-STUFF');

    if (!committed) return;
    res.json(committed);
}));

// PUT /shipments/:id/gate-out - Bridge 2: Gatekeeper authorizes export container gate out
router.put('/shipments/:id/gate-out', requireAnyRight('gate', 'export', 'shipment_clear'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    if (ship.status !== 'Container_Loaded_At_Warehouse') return res.status(409).json({ message: `Shipment is ${ship.status}.` });

    // require Customs GD number + Certificate of Origin + verified container & seal
    const gd = (req.body && req.body.gdNumber) ? String(req.body.gdNumber).trim() : (ship.gdNumber || '');
    if (req.body && req.body.gdNumber !== undefined) ship.gdNumber = gd;
    if (!gd) return res.status(409).json({ message: 'gdNumber (Customs Goods Declaration) is required before gate out.' });
    if (!(ship.certificates && ship.certificates.certificateOfOrigin === true)) return res.status(409).json({ message: 'Certificate of Origin must be verified before gate out.' });
    if (!ship.containerNumber) return res.status(409).json({ message: 'containerNumber missing.' });
    if (!ship.customsSealNumber) return res.status(409).json({ message: 'customsSealNumber missing.' });
    // verify container + seal match if provided
    if (req.body && req.body.containerNumber && String(req.body.containerNumber).trim() !== ship.containerNumber) return res.status(409).json({ message: 'containerNumber mismatch.' });
    if (req.body && req.body.customsSealNumber && String(req.body.customsSealNumber).trim() !== ship.customsSealNumber) return res.status(409).json({ message: 'customsSealNumber mismatch.' });

    ship.status = 'Customs_GD_Cleared_Gate_Out';
    ship.gdNumber = gd;
    await ship.save();

    // Patch 3 BRIDGE: increment Export Buyer foreign receivable + notify Finance
    const fxAmount = Number(ship.totalAmountFX) || 0;
    if (fxAmount > 0) {
        if (ship.buyerId) await ExportBuyer.updateOne({ buyerCode: ship.buyerId }, { $inc: { receivableForeignCurrency: fxAmount } });
        else if (ship.buyerName) {
            const b = await ExportBuyer.findOne({ companyName: ship.buyerName }).lean();
            if (b) await ExportBuyer.updateOne({ _id: b._id }, { $inc: { receivableForeignCurrency: fxAmount } });
        }
        await pushNotification({
            type: 'EXPORT_RECEIVABLE', title: `Export Receivable - ${ship.piNumber}`,
            message: `Container gate out for ${ship.buyerName} (${ship.currency} ${ship.totalAmountFX}). Foreign receivable booked; ready for remittance realization.`,
            right: 'finance', sourceModule: 'export', refType: 'export-shipment', refId: ship.exportRef, raisedBy: req.user.username, company: ship.company
        });
    }

    await writeAudit(req, 'GATE_OUT', 'export-shipment', ship.exportRef, { by: req.user.username, gd });
    res.json(ship.toObject());
}));

// ---------------------------------------------------------------------------
// TAB 4: FOREIGN CURRENCY EXPORT REALIZATION (Patch 3) - Finance / GL
// ---------------------------------------------------------------------------
// POST /shipments/:id/realize - ayesha.ar / farhan.cfo records LC/TT remittance
router.post('/shipments/:id/realize', requireAnyRight('accounts', 'finance', 'finance_head', 'ar_manage'), asyncHandler(async (req, res) => {
    const id = decodeURIComponent(req.params.id);
    const ship = await ExportShipment.findOne({ $or: [{ exportRef: id }, { piNumber: id }] });
    if (!ship) return res.status(404).json({ message: 'Export shipment not found.' });
    if (ship.status !== 'Customs_GD_Cleared_Gate_Out' && ship.status !== 'Realized_In_Bank') {
        return res.status(409).json({ message: `Shipment is ${ship.status}; must be Customs_GD_Cleared_Gate_Out.` });
    }

    const body = req.body || {};
    const realizedAmountFX = Number(body.realizedAmountFX) || 0;
    const bankRealizationRatePKR = Number(body.bankRealizationRatePKR) || 0;
    const prcReferenceNo = String(body.prcReferenceNo || '').trim();
    if (realizedAmountFX <= 0) throw httpError(400, 'realizedAmountFX must be > 0.');
    if (bankRealizationRatePKR <= 0) throw httpError(400, 'bankRealizationRatePKR must be > 0.');

    // realizedPKR = realizedAmountFX * bankRealizationRatePKR; FX gain/loss vs booking rate
    const realizedPKR = Math.round(realizedAmountFX * bankRealizationRatePKR * 100) / 100;
    const bookedPKR = Math.round(realizedAmountFX * (Number(ship.exchangeRatePKR) || 0) * 100) / 100;
    const fxGainLossPKR = Math.round((realizedPKR - bookedPKR) * 100) / 100;

    // posted Receipt_Voucher + credit Meezan Bank (1001) in PKR
    const voucher = await new FinanceVoucher(applyScope({
        date: new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10),
        voucherType: 'Receipt_Voucher', partyType: 'Customer', partyId: ship.buyerId || '', partyName: ship.buyerName || '',
        referenceDoc: ship.exportRef, debitAccount: '1100', creditAccount: '1001', amountPKR: realizedPKR,
        paymentMode: 'Online Bank Transfer', status: 'Posted_Approved', createdBy: req.user.username, approvedBy: req.user.username,
        remarks: `Export realization ${ship.exportRef} PRC ${prcReferenceNo}`
    }, req)).save();

    // ledger balances: credit Meezan Bank +realizedPKR; reduce Accounts Receivable
    const bank = await LedgerAccount.findOne({ accountCode: '1001' });
    if (bank) { bank.balancePKR = (Number(bank.balancePKR) || 0) + realizedPKR; await bank.save(); }
    const ar = await LedgerAccount.findOne({ accountCode: '1100' });
    if (ar) { ar.balancePKR = (Number(ar.balancePKR) || 0) - realizedPKR; await ar.save(); }

    // reduce foreign receivable
    if (ship.buyerId) await ExportBuyer.updateOne({ buyerCode: ship.buyerId }, { $inc: { receivableForeignCurrency: -realizedAmountFX } });
    else if (ship.buyerName) { const b = await ExportBuyer.findOne({ companyName: ship.buyerName }).lean(); if (b) await ExportBuyer.updateOne({ _id: b._id }, { $inc: { receivableForeignCurrency: -realizedAmountFX } }); }

    ship.status = 'Realized_In_Bank';
    await ship.save();

    await writeAudit(req, 'EXPORT_REALIZED', 'export-shipment', ship.exportRef, { realizedPKR, fxGainLossPKR, prcReferenceNo, voucher: voucher.voucherNumber });
    res.json({ shipment: ship.toObject(), voucher: voucher.toObject(), realizedPKR, realizedAmountFX, bankRealizationRatePKR, bookedPKR, fxGainLossPKR, prcReferenceNo });
}));

// ---------------------------------------------------------------------------
// KPI SUMMARY
// ---------------------------------------------------------------------------
router.get('/summary', requireAnyRight('export', 'export_view'), asyncHandler(async (req, res) => {
    const scope = scopeFilter(req);
    const [activeOrders, pendingPI, approvedPI, inTransit, realized, pendingRealization] = await Promise.all([
        ExportShipment.countDocuments({ ...scope, status: { $nin: ['Realized_In_Bank'] } }),
        ExportShipment.countDocuments({ ...scope, status: 'PI_Pending_Approval' }),
        ExportShipment.countDocuments({ ...scope, status: 'PI_Approved_Awaiting_Stuffing' }),
        ExportShipment.countDocuments({ ...scope, status: { $in: ['Container_Loaded_At_Warehouse', 'Customs_GD_Cleared_Gate_Out'] } }),
        ExportShipment.countDocuments({ ...scope, status: 'Realized_In_Bank' }),
        ExportShipment.countDocuments({ ...scope, status: { $nin: ['Realized_In_Bank'] } })
    ]);
    // sum active orders value (FX) for non-realized
    const rows = await ExportShipment.find({ ...scope, status: { $nin: ['Realized_In_Bank'] } }).lean();
    const activeOrdersFX = Math.round(rows.reduce((s, r) => s + (Number(r.totalAmountFX) || 0), 0) * 100) / 100;
    res.json({ activeOrders, pendingPI, approvedPI, containersInTransit: inTransit, realized, pendingRealization, activeOrdersFX });
}));

module.exports = router;
