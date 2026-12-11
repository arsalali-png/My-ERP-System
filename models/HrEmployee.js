/**
 * HR employee record.
 * `role` here is the employee's job title (e.g. "Technician"), NOT the ERP
 * access role, which lives on the User document.
 * base/tax/net are computed by the client and stored as posted.
 */
const mongoose = require('mongoose');

const hrEmployeeSchema = new mongoose.Schema({
    name: { type: String, required: [true, 'Employee name is required'], trim: true },
    role: { type: String, default: '', trim: true },
    // Portal account link (lowercase username). The payroll engine and the
    // attendance system join the roster employee to their Attendance /
    // LeaveRequest rows through this username.
    username: { type: String, default: '', trim: true, lowercase: true, index: true },
    // Employee code - links the roster to the EmployeeProfile / EmployeeLoan
    // records (used by the automated payroll loan-installment deduction).
    empCode: { type: String, default: '', trim: true, index: true },
    // Department alias (the department key used across modules).
    dept: { type: String, default: '', trim: true },
    // Human-readable name + job title (designations differ from access roles).
    fullName: { type: String, default: '', trim: true },
    designation: { type: String, default: '', trim: true },
    base: { type: Number, required: true, min: [0, 'Salary cannot be negative'] },
    tax: { type: Number, default: 0, min: 0 },
    net: { type: Number, default: 0, min: 0 },
    houseRentAllowance: { type: Number, default: 0, min: 0 },
    medicalAllowance: { type: Number, default: 0, min: 0 },
    conveyanceAllowance: { type: Number, default: 0, min: 0 },
    // Working shift - drives who is expected on which attendance rota.
    shift: {
        type: String,
        enum: ['General', 'Morning', 'Evening', 'Night'],
        default: 'General'
    },
    // Paid-leave pool, decremented by the leave-approval transaction when a
    // request fits the balance. Requests that exceed it are approved UNPAID
    // (and then cost real money in the payroll run) instead of being blocked,
    // so an absent employee never silently keeps full pay.
    leaveBalances: {
        annual: { type: Number, default: 14, min: 0 },
        sick: { type: Number, default: 10, min: 0 },
        casual: { type: Number, default: 6, min: 0 }
    },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const HrEmployee = mongoose.models.HrEmployee || mongoose.model('HrEmployee', hrEmployeeSchema);

module.exports = HrEmployee;
