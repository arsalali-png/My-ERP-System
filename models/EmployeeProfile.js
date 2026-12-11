const mongoose = require('mongoose');

const employeeProfileSchema = new mongoose.Schema({
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    username: { type: String, default: '', trim: true, lowercase: true, index: true },
    empCode: { type: String, unique: true, trim: true, index: true },
    fullName: { type: String, required: true, trim: true },
    fatherName: { type: String, default: '', trim: true },
    cnic: { type: String, default: '', trim: true },
    cnicExpiryDate: { type: Date, default: null },
    phone: { type: String, default: '', trim: true },
    emergencyContact: { type: String, default: '', trim: true },
    department: { type: String, default: '', trim: true, index: true },
    designation: { type: String, default: '', trim: true },
    employmentType: { type: String, enum: ['Permanent', 'Contract', 'Daily Wage'], default: 'Permanent' },
    joiningDate: { type: Date, default: null },
    bankName: { type: String, default: '', trim: true },
    ibanOrAccount: { type: String, default: '', trim: true },
    assignedShift: {
        type: String,
        enum: ['Shift A: Morning (08:00-16:00)', 'Shift B: Evening (16:00-00:00)', 'Shift C: Night (00:00-08:00)'],
        default: 'Shift A: Morning (08:00-16:00)'
    },
    basicSalary: { type: Number, default: 0, min: 0 },
    houseRentAllowance: { type: Number, default: 0, min: 0 },
    medicalAllowance: { type: Number, default: 0, min: 0 },
    conveyanceAllowance: { type: Number, default: 0, min: 0 },
    nightShiftAllowance: { type: Number, default: 3000, min: 0 },
    overtimeHourlyRate: { type: Number, default: 0, min: 0 },
    leaveBalances: {
        casual: { type: Number, default: 12, min: 0 },
        sick: { type: Number, default: 10, min: 0 },
        annual: { type: Number, default: 14, min: 0 }
    },
    status: { type: String, enum: ['Active', 'Warning_Issued', 'Exited'], default: 'Active', index: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

employeeProfileSchema.pre('save', async function autoEmpCode() {
    if (this.empCode) return;
    const Model = mongoose.models.EmployeeProfile || mongoose.model('EmployeeProfile');
    const count = await Model.countDocuments();
    this.empCode = `EMP-2026-${String(count + 1).padStart(3, '0')}`;
});

const EmployeeProfile = mongoose.models.EmployeeProfile || mongoose.model('EmployeeProfile', employeeProfileSchema);
module.exports = EmployeeProfile;