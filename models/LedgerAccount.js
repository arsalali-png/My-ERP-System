const mongoose = require('mongoose');

const ledgerAccountSchema = new mongoose.Schema({
    accountCode: { type: String, required: true, unique: true, trim: true },
    accountName: { type: String, required: true, trim: true },
    accountType: { type: String, enum: ['Asset', 'Liability', 'Income', 'Expense'], required: true },
    balancePKR: { type: Number, default: 0 }
}, { timestamps: true });

const LedgerAccount = mongoose.models.LedgerAccount || mongoose.model('LedgerAccount', ledgerAccountSchema);

LedgerAccount.SEED_ACCOUNTS = [
    { accountCode: '1001', accountName: 'Meezan Bank Main A/C', accountType: 'Asset', balancePKR: 50000000 },
    { accountCode: '1002', accountName: 'Factory Petty Cash', accountType: 'Asset', balancePKR: 1500000 },
    { accountCode: '1100', accountName: 'Accounts Receivable (Customers)', accountType: 'Asset', balancePKR: 0 },
    { accountCode: '2001', accountName: 'Accounts Payable (Suppliers/Aarhtis)', accountType: 'Liability', balancePKR: 0 },
    { accountCode: '5001', accountName: 'Corn & Boiler Fuel Purchases', accountType: 'Expense', balancePKR: 0 },
    { accountCode: '5002', accountName: 'Salaries & Wages Expense', accountType: 'Expense', balancePKR: 0 },
    { accountCode: '4001', accountName: 'Starch & Glucose Sales Revenue', accountType: 'Income', balancePKR: 0 }
];

module.exports = LedgerAccount;