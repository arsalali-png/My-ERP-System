/**
 * Sales & Orders module - selling items to customers.
 *
 *   GET    /api/v1/sales/customers            - any authenticated (tenant scoped)
 *   POST   /api/v1/sales/customers            - 'sales' right
 *   GET    /api/v1/sales/orders               - 'sales' right
 *   POST   /api/v1/sales/orders               - 'sales' right
 *   PUT    /api/v1/sales/orders/:id/dispatch  - 'sales' right
 *
 * Dispatch is ONE atomic transaction:
 *   1. stock check - every line item must have sufficient qty in Inventory
 *   2. stock deduction - sold quantities removed from Main Store stock
 *   3. revenue invoice booked into Finance (source: 'sales') - feeds BI revenue
 *   4. order flipped to 'Dispatched', stamped with invoiceId
 *   5. accounts alert - the receivable is visible to Finance instantly
 *
 * Stock, money and the order status stand or fall together - a sale can never
 * be half-dispatched.
 */
const express = require('express');
const mongoose = require('mongoose');

const Customer = require('../models/Customer');
const SalesOrder = require('../models/SalesOrder');
const Inventory = require('../models/Inventory');
const FinishedGoodsStock = require('../models/FinishedGoodsStock');
const DispatchChallan = require('../models/DispatchChallan');
const Invoice = require('../models/Invoice');
const { authenticate, requireRight, requireAnyEditRight, hasEditRight } = require('../middleware/auth');
const { writeAudit } = require('../middleware/audit');
const { scopeFilter, applyScope } = require('../middleware/tenant');
const { validate, toNumber } = require('../middleware/validate');
const { asyncHandler, genRef, httpError, isValidObjectId } = require('../utils/helpers');
const { atomicOrRespond } = require('../utils/transactions');
const { pushNotification } = require('../utils/notify');
const { dispatchMillAlert } = require('../utils/alerts');
const { sendEmailAlert } = require('../services/notificationService');

const MAX_ITEMS = 100;
const BUSINESS_KEY = /^[A-Za-z0-9_.-]{1,40}$/;

/** Field rules for a customer record. */
const customerRules = {
    name: { required: true, type: 'string', minLength: 1, maxLength: 120 },
    contact: { type: 'string', maxLength: 160, default: '' },
    address: { type: 'string', maxLength: 300, default: '' }
};

/** Field rules for a sales order. */
const orderRules = {
    customerId: { required: true, type: 'string', maxLength: 40 },
    items: { required: true, type: 'array' }
};

/** Validates and normalizes one sales line item. */
function sanitizeItem(raw, index) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw httpError(400, `Item #${index + 1} must be an object { code, name, qty, unitPrice }.`);
    }

    const code = typeof raw.code === 'string' ? raw.code.trim() : '';
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!code && !name) {
        throw httpError(400, `Item #${index + 1} needs at least a code or a name.`);
    }

    const qty = toNumber(raw.qty);
    const unitPrice = toNumber(raw.unitPrice);
    if (qty === null || qty <= 0) throw httpError(400, `Item #${index + 1}: qty must be a number > 0.`);
    if (unitPrice === null || unitPrice < 0) throw httpError(400, `Item #${index + 1}: unitPrice must be a number >= 0.`);

    return {
        code: code.slice(0, 32),
        name: name.slice(0, 120),
        qty: Math.round(qty * 100) / 100,
        unitPrice: Math.round(unitPrice * 100) / 100
    };
}

const router = express.Router();
router.use(authenticate);

// ---------------------------------------------------------------------------
// CUSTOMERS
// ---------------------------------------------------------------------------

router.get('/customers', asyncHandler(async (req, res) => {
    res.json({ data: await Customer.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

router.post('/customers', requireRight('sales'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    let payload;
    if (body.companyName) {
        payload = {
            companyName: String(body.companyName).trim(),
            contactPerson: String(body.contactPerson || '').trim(),
            phone: String(body.phone || '').trim(),
            city: String(body.city || '').trim(),
            ntnNumber: String(body.ntnNumber || '').trim(),
            strnNumber: String(body.strnNumber || '').trim(),
            creditLimitPKR: Number(body.creditLimitPKR) || 0,
            paymentTerms: body.paymentTerms || 'Advance Cash',
            status: body.status || 'Active'
        };
    } else {
        payload = {
            id: genRef('CUST'),
            name: body.name,
            contact: body.contact || '',
            address: body.address || ''
        };
    }
    const created = await new Customer(applyScope(payload, req)).save();
    await writeAudit(req, 'CREATE', 'sales-customer', created._id, { name: created.companyName || created.name });
    res.status(201).json(created);
}));

// ---------------------------------------------------------------------------
// SALES ORDERS
// ---------------------------------------------------------------------------

router.get('/orders', requireRight('sales'), asyncHandler(async (req, res) => {
    res.json({ data: await SalesOrder.find(scopeFilter(req)).sort({ createdAt: -1 }).lean() });
}));

/** Create a sales order (legacy or new SO). */
router.post('/orders', requireRight('sales'), asyncHandler(async (req, res) => {
    const body = req.body || {};
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!rawItems.length || rawItems.length > MAX_ITEMS) {
        return res.status(400).json({ message: `Items must contain between 1 and ${MAX_ITEMS} line items.` });
    }

    // New-style SO?
    const isNewStyle = rawItems.length && (rawItems[0].productCode || rawItems[0].productName || body.deliveryAddress !== undefined || body.gstAmount !== undefined);

    const customer = await Customer.findOne(
        mongoose.isValidObjectId(body.customerId) ? { _id: body.customerId } : { $or: [{ customerCode: body.customerId }, { id: body.customerId }] }
    );
    const customerName = body.customerName || (customer ? (customer.companyName || customer.name) : body.customerId);

    let items;
    try {
        if (isNewStyle) {
            items = rawItems.map((raw, idx) => {
                const qty = Number(raw.qty);
                const unitPrice = Number(raw.unitPrice);
                if (!Number.isFinite(qty) || qty <= 0) throw httpError(400, `Item #${idx+1}: qty must be > 0.`);
                if (!Number.isFinite(unitPrice) || unitPrice < 0) throw httpError(400, `Item #${idx+1}: unitPrice >= 0.`);
                const productCode = String(raw.productCode || raw.code || '').trim();
                const productName = String(raw.productName || raw.name || '').trim();
                if (!productCode && !productName) throw httpError(400, `Item #${idx+1}: product required.`);
                return {
                    productCode, productName,
                    qty, unitPrice,
                    lineTotal: Math.round(qty * unitPrice * 100) / 100,
                    code: productCode, name: productName
                };
            });
        } else {
            items = rawItems.map(sanitizeItem);
        }
    } catch (error) {
        return res.status(error.status || 400).json({ message: error.message });
    }

    // Bridge 1: Stock guard for new-style SO against FinishedGoodsStock
    if (isNewStyle) {
        for (const it of items) {
            const fg = await FinishedGoodsStock.findOne({ productCode: it.productCode });
            if (fg && Number(fg.availableQty) < Number(it.qty)) {
                return res.status(409).json({ message: `Insufficient finished goods stock for ${it.productCode}: ${fg.availableQty} available, ${it.qty} ordered.` });
            }
        }
    } else {
        // legacy stock check against Inventory
        // (keep minimal)
    }

    const subTotal = Math.round(items.reduce((s, it) => s + (Number(it.lineTotal) || (it.qty * it.unitPrice)), 0) * 100) / 100;
    const gstAmount = body.gstAmount != null ? Number(body.gstAmount) : 0;
    const grandTotalPKR = Math.round((subTotal + gstAmount) * 100) / 100;
    const totalAmount = isNewStyle ? grandTotalPKR : Math.round(items.reduce((sum, item) => sum + item.qty * item.unitPrice, 0) * 100) / 100;

    // Credit limit check (new style)
    let status = isNewStyle ? 'Pending_Sales_Head' : 'Pending';
    if (isNewStyle && customer && customer.paymentTerms !== 'Advance Cash') {
        const newReceivable = (Number(customer.currentReceivablePKR) || 0) + grandTotalPKR;
        if (newReceivable > (Number(customer.creditLimitPKR) || 0)) {
            status = 'Credit_Hold';
        }
    }

    const payload = isNewStyle ? {
        soNumber: undefined,
        date: body.date,
        customerId: body.customerId,
        customerName,
        items,
        subTotal,
        gstAmount,
        grandTotalPKR,
        deliveryAddress: body.deliveryAddress || '',
        status,
        createdBy: req.user.username
    } : {
        id: genRef('SO'),
        customerId: body.customerId,
        customerName: customerName || body.customerId || 'Walk-in Customer',
        items,
        totalAmount,
        status: 'Pending',
        createdBy: req.user.username
    };

    const created = await new SalesOrder(applyScope(payload, req)).save();

    if (isNewStyle) {
        await pushNotification({
            type: 'MATERIAL_REQUEST',
            title: `New Sales Order ${created.soNumber}`,
            message: `${req.user.username} created SO ${created.soNumber} for ${customerName} - PKR ${grandTotalPKR}. Status: ${status}.`,
            right: 'sales',
            sourceModule: 'sales',
            refType: 'sales-order',
            refId: created.soNumber,
            raisedBy: req.user.username,
            company: created.company
        });
    }

    await writeAudit(req, 'CREATE', 'sales-order', created._id, {
        order: created.soNumber || created.id,
        customer: created.customerName,
        items: created.items.length,
        total: created.grandTotalPKR || created.totalAmount
    });

    res.status(201).json(created);
}));

/**
 * PUT /:id/dispatch   (sales right)
 *
 * Atomic dispatch: stock check + deduction + revenue invoice + status flip.
 */
router.put('/orders/:id/dispatch', requireRight('sales'), asyncHandler(async (req, res) => {
    const orderId = decodeURIComponent(req.params.id).trim();
    const filter = isValidObjectId(orderId) ? { _id: orderId } : (BUSINESS_KEY.test(orderId) ? { id: orderId } : null);
    if (!filter) {
        return res.status(400).json({ message: 'Malformed sales order id.' });
    }

    const committed = await atomicOrRespond(req, res, async (session) => {
        const order = await SalesOrder.findOne(filter).session(session);
        if (!order) throw httpError(404, `Sales order "${orderId}" was not found.`);
        if (order.status !== 'Pending') {
            throw httpError(409, `"${order.id}" is currently "${order.status}" - only a Pending order can be dispatched.`);
        }

        // 1. Stock check - every line item needs sufficient Main Store stock.
        const stockDeductions = [];  // { inventoryItem, qty }
        for (const item of order.items) {
            const stockItem = await Inventory.findOne({
                code: item.code,
                ...scopeFilter(req)
            }).session(session);
            if (!stockItem) {
                throw httpError(400,
                    `Item "${item.code}" (${item.name}) is not stocked in the Main Store - cannot dispatch.`);
            }
            if (Number(stockItem.qty || 0) < Number(item.qty)) {
                throw httpError(400,
                    `Insufficient stock for "${item.code}" (${item.name}): ${stockItem.qty} available, ${item.qty} ordered.`);
            }
            stockDeductions.push({ stockItem, qty: Number(item.qty) });
        }

        // 2. Deduct sold quantities from Inventory (same transaction).
        for (const { stockItem, qty } of stockDeductions) {
            stockItem.qty = Number(stockItem.qty || 0) - qty;
            await stockItem.save({ session });
        }

        // 3. Revenue invoice -> Finance (source: 'sales', feeds BI revenue).
        const invoice = new Invoice({
            id: genRef('INV'),
            client: order.customerName,
            amount: order.totalAmount,
            desc: `Sales invoice for order ${order.id} (${order.items.length} line item(s), customer ${order.customerId})`,
            status: 'Pending',
            source: 'sales',
            sourceId: order.id
        });
        invoice.company = order.company;
        await invoice.save({ session });

        // 4. Order state - flipped in the same transaction as the money + stock.
        order.status = 'Dispatched';
        order.invoiceId = invoice.id;
        await order.save({ session });

        // 5. Accounts alert.
        await pushNotification({
            type: 'SALES_INVOICE',
            title: `Sales invoice - ${invoice.id}`,
            message: `Order ${order.id} for ${order.customerName} dispatched by ${req.user.username}. Revenue invoice ${invoice.id} of PKR ${invoice.amount} awaits settlement. Stock deducted for ${order.items.length} line item(s).`,
            right: 'accounts',
            sourceModule: 'sales',
            refType: 'invoice',
            refId: invoice.id,
            raisedBy: req.user.username,
            company: order.company
        }, session);

        return { order: order.toObject(), invoice: invoice.toObject(), stockDeducted: stockDeductions.length };
    }, 'SALES');

    if (!committed) return;

    await writeAudit(req, 'DISPATCH', 'sales-order', committed.order._id, {
        order: committed.order.id,
        customer: committed.order.customerName,
        invoice: committed.invoice.id,
        amount: committed.invoice.amount,
        itemsDeducted: committed.stockDeducted
    });

    // Send dispatch confirmation email to customer
    try {
        const customer = await Customer.findOne({ id: order.customerId, ...scopeFilter(req) }).lean();
        if (customer && customer.contact) {
            await sendEmailAlert(
                customer.contact,
                `Order ${order.id} Dispatched`,
                `<h2>Order Dispatched</h2>
                 <p>Dear ${order.customerName},</p>
                 <p>Your order <strong>${order.id}</strong> has been dispatched.</p>
                 <p><strong>Items:</strong> ${order.items.map(i => `${i.name} (${i.qty})`).join(', ')}</p>
                 <p><strong>Total:</strong> PKR ${order.totalAmount}</p>
                 <p>Invoice ${committed.invoice.id} has been raised.</p>
                 <p>Thank you for your business!</p>`
            );
        }
    } catch (emailErr) {
        console.warn('[NOTIFY] Failed to send dispatch email:', emailErr.message);
    }

    res.json(committed);
})); 

// ===========================================================================
// SALES & DISPATCH COMMAND CENTER (Starch Division)
// ===========================================================================

function hasAnyEditRightSales(user, keys) {
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const rights = Array.isArray(user.editRights) ? user.editRights : (Array.isArray(user.rights) ? user.rights : []);
    return keys.some(k => rights.includes(k));
}

// Helpers to resolve SO
async function findSO(id, req) {
    const filter = mongoose.isValidObjectId(id) ? { _id: id } : { $or: [{ soNumber: id }, { id: id }] };
    return SalesOrder.findOne({ ...filter, ...scopeFilter(req) });
}

// Approve SO
router.put('/orders/:id/approve', asyncHandler(async (req, res) => {
    if (!hasAnyEditRightSales(req.user, ['sales_head', 'so_approve', 'sales'])) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const so = await findSO(req.params.id, req);
    if (!so) return res.status(404).json({ message: 'SO not found.' });
    if (so.status === 'Credit_Hold') {
        // allow override by sales_head/so_approve only
        if (!hasAnyEditRightSales(req.user, ['sales_head', 'so_approve'])) {
            return res.status(403).json({ message: 'Credit hold override requires sales_head.' });
        }
    }
    if (!['Pending_Sales_Head', 'Credit_Hold'].includes(so.status)) {
        return res.status(409).json({ message: `SO is ${so.status}` });
    }
    so.status = 'Approved_Ready_For_Loading';
    so.approvedBy = req.user.username;
    so.approvedAt = new Date();
    await so.save();
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `SO Approved - ${so.soNumber}`,
        message: `${req.user.username} approved SO ${so.soNumber} for ${so.customerName}. Ready for warehouse loading.`,
        right: 'sales',
        sourceModule: 'sales',
        refType: 'sales-order',
        refId: so.soNumber,
        raisedBy: req.user.username,
        company: so.company
    });
    res.json(so.toObject());
}));

// Override credit hold explicitly
router.put('/orders/:id/override-credit-hold', asyncHandler(async (req, res) => {
    if (!hasAnyEditRightSales(req.user, ['sales_head', 'so_approve'])) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const so = await findSO(req.params.id, req);
    if (!so) return res.status(404).json({ message: 'SO not found.' });
    if (so.status !== 'Credit_Hold') return res.status(409).json({ message: 'SO is not on credit hold.' });
    so.status = 'Approved_Ready_For_Loading';
    so.approvedBy = req.user.username;
    so.approvedAt = new Date();
    await so.save();
    res.json(so.toObject());
}));

// Cancel SO
router.put('/orders/:id/cancel', asyncHandler(async (req, res) => {
    if (!hasAnyEditRightSales(req.user, ['sales_head', 'so_approve', 'sales'])) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const so = await findSO(req.params.id, req);
    if (!so) return res.status(404).json({ message: 'SO not found.' });
    if (so.status === 'Dispatched_Gate_Out') return res.status(409).json({ message: 'Cannot cancel dispatched SO.' });
    so.status = 'Cancelled';
    await so.save();
    res.json(so.toObject());
}));

// Dispatch Challans
router.get('/dispatch-challans', asyncHandler(async (req, res) => {
    const q = scopeFilter(req);
    if (req.query.status) q.status = String(req.query.status);
    if (req.query.soNumber) q.soNumber = String(req.query.soNumber);
    const data = await DispatchChallan.find(q).sort({ createdAt: -1 }).lean();
    res.json({ data });
}));

router.post('/dispatch-challans', asyncHandler(async (req, res) => {
    if (!hasAnyEditRightSales(req.user, ['dispatch_plan', 'sales', 'sales_head'])) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const body = req.body || {};
    const so = await SalesOrder.findOne({ $or: [{ soNumber: body.soNumber }, { id: body.soNumber }] });
    if (!so) return res.status(404).json({ message: 'SO not found.' });
    if (so.status !== 'Approved_Ready_For_Loading') {
        return res.status(409).json({ message: 'SO must be approved before dispatch planning.' });
    }
    const dc = await new DispatchChallan(applyScope({
        soNumber: so.soNumber || so.id,
        customerName: so.customerName,
        vehicleNumber: String(body.vehicleNumber || '').trim(),
        driverName: String(body.driverName || '').trim(),
        driverCnic: String(body.driverCnic || '').trim(),
        biltyNumber: String(body.biltyNumber || '').trim(),
        status: 'Loading_Pending'
    }, req)).save();
    so.status = 'Loaded_At_Warehouse'; // will be corrected? keep approved until loaded; but mark loading pending
    // Actually keep SO approved; challan tracks loading. Revert SO status to approved
    so.status = 'Approved_Ready_For_Loading';
    await so.save();
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Dispatch planned - ${dc.challanNumber}`,
        message: `${req.user.username} assigned vehicle ${dc.vehicleNumber} to SO ${so.soNumber}. Loading pending by Warehouse.`,
        right: 'warehouse',
        sourceModule: 'sales',
        refType: 'dispatch-challan',
        refId: dc.challanNumber,
        raisedBy: req.user.username,
        company: dc.company
    });
    res.status(201).json(dc.toObject());
}));

// Warehouse confirms loaded -> deduct FG stock
router.put('/dispatch-challans/:id/loaded', asyncHandler(async (req, res) => {
    // allow warehouse or sales
    if (!hasAnyEditRightSales(req.user, ['warehouse', 'dispatch_plan', 'sales', 'sales_head']) && !(req.user.rights||[]).includes('warehouse')) {
        // check warehouse right separately
        if (!((req.user.rights||[]).includes('warehouse') || (req.user.editRights||[]).includes('warehouse'))) {
            return res.status(403).json({ message: 'Forbidden' });
        }
    }
    const committed = await atomicOrRespond(req, res, async (session) => {
        const dc = await DispatchChallan.findOne({ $or: [{ challanNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] }).session(session);
        if (!dc) throw httpError(404, 'Challan not found.');
        if (dc.status !== 'Loading_Pending') throw httpError(409, `Challan is ${dc.status}.`);
        const so = await SalesOrder.findOne({ $or: [{ soNumber: dc.soNumber }, { id: dc.soNumber }] }).session(session);
        if (!so) throw httpError(404, 'SO not found.');

        // deduct finished goods stock
        for (const it of so.items) {
            const fg = await FinishedGoodsStock.findOne({ productCode: it.productCode }).session(session);
            if (!fg) throw httpError(404, `Finished goods ${it.productCode} not found.`);
            if (Number(fg.availableQty) < Number(it.qty)) throw httpError(409, `Insufficient stock for ${it.productCode}.`);
            fg.availableQty = Number(fg.availableQty) - Number(it.qty);
            fg.lastUpdated = new Date();
            await fg.save({ session });
        }

        dc.status = 'Loaded_Ready_For_Gate';
        dc.loadedBy = req.user.username;
        await dc.save({ session });

        so.status = 'Loaded_At_Warehouse';
        await so.save({ session });

        return { dc: dc.toObject(), so: so.toObject() };
    }, 'DISPATCH-LOAD');
    if (!committed) return;
    await pushNotification({
        type: 'MATERIAL_ISSUED',
        title: `Truck loaded - ${committed.dc.challanNumber}`,
        message: `${req.user.username} confirmed loading for challan ${committed.dc.challanNumber} (SO ${committed.dc.soNumber}). Ready for gate out.`,
        right: 'gate',
        sourceModule: 'sales',
        refType: 'dispatch-challan',
        refId: committed.dc.challanNumber,
        raisedBy: req.user.username,
        company: committed.dc.company
    });
    res.json(committed);
}));

// Gatekeeper authorizes gate out
router.put('/dispatch-challans/:id/gate-out', asyncHandler(async (req, res) => {
    if (!((req.user.rights||[]).includes('gate') || (req.user.editRights||[]).includes('gate'))) {
        return res.status(403).json({ message: 'Forbidden' });
    }
    const committed = await atomicOrRespond(req, res, async (session) => {
        const dc = await DispatchChallan.findOne({ $or: [{ challanNumber: req.params.id }, { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null }] }).session(session);
        if (!dc) throw httpError(404, 'Challan not found.');
        if (dc.status !== 'Loaded_Ready_For_Gate') throw httpError(409, `Challan is ${dc.status}.`);
        const so = await SalesOrder.findOne({ $or: [{ soNumber: dc.soNumber }, { id: dc.soNumber }] }).session(session);
        if (!so) throw httpError(404, 'SO not found.');

        dc.status = 'Dispatched_Completed';
        dc.gateOutBy = req.user.username;
        dc.gateOutTime = new Date();
        await dc.save({ session });

        so.status = 'Dispatched_Gate_Out';
        await so.save({ session });

        // Bridge 4: update customer receivable + finance invoice
        const customer = await Customer.findOne({ $or: [{ customerCode: so.customerId }, { id: so.customerId }] }).session(session);
        if (customer) {
            customer.currentReceivablePKR = (Number(customer.currentReceivablePKR) || 0) + (Number(so.grandTotalPKR) || 0);
            await customer.save({ session });
        }

        const invoice = new Invoice({
            id: genRef('INV'),
            client: so.customerName,
            amount: so.grandTotalPKR || so.totalAmount,
            desc: `Sales invoice for SO ${so.soNumber} (dispatched)`,
            status: 'Pending',
            source: 'sales',
            sourceId: so.soNumber
        });
        invoice.company = so.company;
        await invoice.save({ session });

        await pushNotification({
            type: 'SALES_INVOICE',
            title: `Dispatched - ${dc.challanNumber}`,
            message: `Gate out completed for challan ${dc.challanNumber} (SO ${so.soNumber}) by ${req.user.username}. Receivable updated.`,
            right: 'accounts',
            sourceModule: 'sales',
            refType: 'invoice',
            refId: invoice.id,
            raisedBy: req.user.username,
            company: so.company
        }, session);

        return { dc: dc.toObject(), so: so.toObject(), invoice: invoice.toObject() };
    }, 'DISPATCH-GATEOUT');
    if (!committed) return;

    // Automated Alert Engine: sales outward gate pass dispatched -> WhatsApp/Email dispatch.
    // (Fired OUTSIDE the transaction - alerts must never roll back a dispatch.)
    try {
        await dispatchMillAlert({
            triggerEvent: 'Gate_Out_Dispatched',
            recipientRole: 'ceo',
            recipientName: 'CEO / Super Admin',
            messageBody: `Sales Outward Gate Pass DISPATCHED - vehicle ${committed.dc.vehicleNumber || 'n/a'} (Bilty ${committed.dc.biltyNumber || 'n/a'}, SO ${committed.so.soNumber}, customer ${committed.so.customerName || 'n/a'}) dispatched by ${req.user.username}. Invoice ${committed.invoice.id} raised.`,
            referenceDoc: committed.dc.challanNumber,
            meta: { vehicleNumber: committed.dc.vehicleNumber, biltyNumber: committed.dc.biltyNumber, soNumber: committed.so.soNumber, customerName: committed.so.customerName, invoiceId: committed.invoice.id }
        });
    } catch (alertError) {
        console.warn('[ALERT] Gate dispatch alert failed:', alertError.message);
    }

    res.json(committed);
}));

function pktTodaySales() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}
// Summary KPI
router.get('/sales-summary', asyncHandler(async (req, res) => {
    const today = pktTodaySales();
    // PKT date not critical
    const orders = await SalesOrder.find(scopeFilter(req)).lean();
    const todayOrders = orders.filter(o => (o.date || '').slice(0,10) === today);
    const todayPKR = todayOrders.reduce((s,o) => s + (Number(o.grandTotalPKR || o.totalAmount) || 0), 0);
    const pendingDispatches = orders.filter(o => ['Approved_Ready_For_Loading','Loaded_At_Warehouse'].includes(o.status)).length;
    const customers = await Customer.find(scopeFilter(req)).lean();
    const totalReceivables = customers.reduce((s,c) => s + (Number(c.currentReceivablePKR) || 0), 0);
    const fg = await FinishedGoodsStock.find({}).lean();
    const readyFG = fg.reduce((s,f) => s + (Number(f.availableQty) || 0), 0);
    res.json({
        todayOrdersPKR: todayPKR,
        pendingDispatches,
        totalReceivables,
        readyFinishedGoods: readyFG
    });
}));

// Customers list already at /customers; orders at /orders; dispatch challans at /dispatch-challans

module.exports = router;
