const mongoose = require('mongoose');

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const customerSchema = new mongoose.Schema({
    customerCode: { type: String, unique: true, trim: true },
    companyName: { type: String, required: true, trim: true },
    contactPerson: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    ntnNumber: { type: String, default: '', trim: true },
    strnNumber: { type: String, default: '', trim: true },
    creditLimitPKR: { type: Number, default: 0, min: 0 },
    currentReceivablePKR: { type: Number, default: 0, min: 0 },
    paymentTerms: {
        type: String,
        enum: ['Advance Cash', '15-Days Credit', '30-Days Credit'],
        default: 'Advance Cash'
    },
    status: {
        type: String,
        enum: ['Active', 'Credit_Hold', 'Blacklisted'],
        default: 'Active'
    },
    // legacy compatibility
    id: { type: String, trim: true },
    name: { type: String, trim: true },
    contact: { type: String, default: '', trim: true },
    address: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

customerSchema.pre('save', async function autoCode() {
    if (!this.customerCode) {
        const Model = mongoose.models.Customer || mongoose.model('Customer');
        const count = await Model.countDocuments();
        this.customerCode = `CUST-${String(count + 1).padStart(3, '0')}`;
    }
    if (!this.id) this.id = this.customerCode;
    if (!this.name) this.name = this.companyName;
    if (!this.contact) this.contact = this.phone;
    if (!this.address) this.address = this.city;
});

const Customer = mongoose.models.Customer || mongoose.model('Customer', customerSchema);

Customer.SEED_CUSTOMERS = [
    { companyName: 'National Foods Ltd', contactPerson: 'Procurement Head', phone: '021-111-222', city: 'Karachi', creditLimitPKR: 5000000, paymentTerms: '30-Days Credit', status: 'Active' },
    { companyName: 'English Biscuit Manufacturers', contactPerson: 'Supply Chain Manager', phone: '021-333-444', city: 'Karachi', creditLimitPKR: 3000000, paymentTerms: '15-Days Credit', status: 'Active' }
];

module.exports = Customer;