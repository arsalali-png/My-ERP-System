const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const soItemSchema = new mongoose.Schema({
    productCode: { type: String, trim: true },
    productName: { type: String, trim: true },
    qty: { type: Number, default: 0, min: 0 },
    unitPrice: { type: Number, default: 0, min: 0 },
    lineTotal: { type: Number, default: 0, min: 0 },
    // legacy compat
    code: { type: String, trim: true },
    name: { type: String, trim: true }
}, { _id: false });

const salesOrderSchema = new mongoose.Schema({
    soNumber: { type: String, unique: true, trim: true },
    date: { type: String, trim: true },
    customerId: { type: String, required: true, trim: true },
    customerName: { type: String, required: true, trim: true },
    items: [soItemSchema],
    subTotal: { type: Number, default: 0, min: 0 },
    gstAmount: { type: Number, default: 0, min: 0 },
    grandTotalPKR: { type: Number, default: 0, min: 0 },
    deliveryAddress: { type: String, default: '', trim: true },
    status: {
        type: String,
        enum: ['Pending_Sales_Head', 'Credit_Hold', 'Approved_Ready_For_Loading', 'Loaded_At_Warehouse', 'Dispatched_Gate_Out', 'Cancelled'],
        default: 'Pending_Sales_Head'
    },
    createdBy: { type: String, default: '', trim: true },
    approvedBy: { type: String, default: '', trim: true },
    approvedAt: { type: Date },
    // legacy compat
    id: { type: String, trim: true },
    totalAmount: { type: Number, default: 0, min: 0 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

salesOrderSchema.pre('save', async function autoFields() {
    if (!this.date) this.date = pktToday();
    if (!this.soNumber) {
        const Model = mongoose.models.SalesOrder || mongoose.model('SalesOrder');
        const count = await Model.countDocuments();
        this.soNumber = `SO-2026-${String(count + 1).padStart(3, '0')}`;
    }
    if (!this.id) this.id = this.soNumber;
    // normalize items
    let sub = 0;
    (this.items || []).forEach(it => {
        if (!it.productCode && it.code) it.productCode = it.code;
        if (!it.productName && it.name) it.productName = it.name;
        if (!it.code) it.code = it.productCode;
        if (!it.name) it.name = it.productName;
        const line = Math.round((Number(it.qty) || 0) * (Number(it.unitPrice) || 0) * 100) / 100;
        if (it.lineTotal == null) it.lineTotal = line;
        sub += Number(it.lineTotal) || 0;
    });
    if (!this.subTotal) this.subTotal = Math.round(sub * 100) / 100;
    if (this.grandTotalPKR == null || this.grandTotalPKR === 0) {
        this.grandTotalPKR = Math.round((this.subTotal + (Number(this.gstAmount) || 0)) * 100) / 100;
    }
    if (!this.totalAmount) this.totalAmount = this.grandTotalPKR;
});

const SalesOrder = mongoose.models.SalesOrder || mongoose.model('SalesOrder', salesOrderSchema);
module.exports = SalesOrder;