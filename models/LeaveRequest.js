/**
 * LEAVE REQUEST lifecycle (portal-account based): Pending -> Approved | Rejected.
 *
 * Any logged-in user files their own request from the universal "My Attendance
 * & Shift" widget; HR & Admin decide it from the Plant Attendance Master Sheet.
 *
 * THE DECISION TRANSACTION (PUT /api/v1/attendance/leaves/:id/decision) owns
 * the money rules in ONE place:
 *   - approve + the requester's linked HrEmployee paid-leave pool covers the
 *     days -> leave is PAID, the pool balance is decremented, and every date
 *     in [fromDate, toDate] is stamped 'On-Leave' in the Attendance register.
 *   - approve + balance cannot cover -> approved UNPAID (`unpaid: true`);
 *     the days are still stamped 'On-Leave' but the payroll engine deducts
 *     them from net pay - an absent employee can never keep full pay.
 *   - reject -> balance untouched, no attendance rows are touched.
 */
const mongoose = require('mongoose');

const LEAVE_TYPES = ['Casual Leave', 'Sick Leave', 'Annual Leave', 'Emergency'];

/** Which paid-leave pool each type draws from ('Emergency' has none - paid). */
const LEAVE_BALANCE_KEY = {
    'Annual Leave': 'annual',
    'Sick Leave': 'sick',
    'Casual Leave': 'casual',
    'Emergency': null
};

const leaveRequestSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'A leave request needs a user account']
    },
    username: {
        type: String,
        required: [true, 'A leave request needs a username'],
        trim: true,
        lowercase: true
    },
    department: { type: String, default: 'General', trim: true },
    leaveType: {
        type: String,
        enum: LEAVE_TYPES,
        required: [true, 'Leave type is required']
    },
    // 'YYYY-MM-DD', inclusive on both ends; `totalDays` is computed server-side.
    fromDate: {
        type: String,
        required: [true, 'Leave needs a start date'],
        trim: true,
        match: [/^\d{4}-\d{2}-\d{2}$/, 'From date must look like 2026-11-17']
    },
    toDate: {
        type: String,
        required: [true, 'Leave needs an end date'],
        trim: true,
        match: [/^\d{4}-\d{2}-\d{2}$/, 'To date must look like 2026-11-17']
    },
    totalDays: { type: Number, required: true, min: 1 },
    reason: { type: String, default: '', trim: true, maxLength: 500 },
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending',
        index: true
    },
    // HR/Admin username that approved or rejected the request.
    reviewedBy: { type: String, default: '', trim: true },
    reviewedAt: { type: Date, default: null },
    // True when approved beyond the linked employee's paid balance - the
    // payroll engine then deducts these days (kept so the payslip explains
    // WHY pay was cut).
    unpaid: { type: Boolean, default: false },
    balanceAtDecision: { type: Number, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

leaveRequestSchema.index({ userId: 1, fromDate: 1 });
leaveRequestSchema.index({ username: 1, fromDate: 1 });

leaveRequestSchema.statics.LEAVE_TYPES = LEAVE_TYPES;
leaveRequestSchema.statics.LEAVE_BALANCE_KEY = LEAVE_BALANCE_KEY;

const LeaveRequest = mongoose.models.LeaveRequest || mongoose.model('LeaveRequest', leaveRequestSchema);

module.exports = LeaveRequest;
