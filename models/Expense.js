/**
 * Expense record - money going OUT of the business.
 *
 *   title      - short description (e.g. "Office Rent - November")
 *   amount     - PKR amount spent
 *   category   - Utility | Rent | Marketing | Payroll | Other
 *   date       - when the expense was incurred (YYYY-MM-DD)
 *   recordedBy - username of the staff member who entered it
 *   company    - tenant scoping
 */
const mongoose = require('mongoose');

const expenseSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true, trim: true },   // e.g. EXP-...
    title: { type: String, required: true, trim: true },
    amount: { type: Number, required: true, min: [0, 'Amount cannot be negative'] },
    category: {
        type: String,
        enum: ['Utility', 'Rent', 'Marketing', 'Payroll', 'Other'],
        required: true,
        default: 'Other'
    },
    date: { type: String, required: true, trim: true },   // 'YYYY-MM-DD'
    recordedBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

expenseSchema.index({ date: 1 });
expenseSchema.index({ category: 1 });

const Expense = mongoose.models.Expense || mongoose.model('Expense', expenseSchema);

module.exports = Expense;
