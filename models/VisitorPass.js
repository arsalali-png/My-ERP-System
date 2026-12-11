/**
 * Visitor Pass - CNIC-based walk-in / scheduled visitor gate pass.
 * Security & Gate Pass Management (Patch 1). checkOutTimePKT null while inside.
 */
const mongoose = require('mongoose');

function pktToday() { return new Date(new Date().getTime() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); }

// Canonical Pakistan CNIC: ddddd-ddddddd-d
function normalizeCnic(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 13) return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
    return String(raw || '').trim();
}

const visitorPassSchema = new mongoose.Schema({
    passNumber: { type: String, unique: true, trim: true, index: true },
    datePKT: { type: String, default: pktToday, trim: true },
    visitorName: { type: String, required: true, trim: true },
    cnic: { type: String, required: true, trim: true, index: true },
    phone: { type: String, default: '', trim: true },
    companyOrOrganization: { type: String, default: '', trim: true },
    purposeOfVisit: {
        type: String,
        enum: ['Vendor / Mandi Meeting', 'Customer Audit', 'Government / EPA Inspection', 'Technical Consultation', 'Personal / Interview'],
        default: 'Vendor / Mandi Meeting'
    },
    hostDepartment: {
        type: String,
        enum: ['Procurement', 'Lab & QC', 'Production', 'HR', 'Finance', 'Sales', 'Maintenance', 'EHS', 'Executive'],
        default: 'Procurement'
    },
    hostPersonName: { type: String, default: '', trim: true },
    vehiclePlateNo: { type: String, default: '', trim: true },
    badgeNumber: { type: String, default: '', trim: true },
    itemsCarriedIn: { type: String, default: '', trim: true },
    checkInTimePKT: { type: Date, default: Date.now },
    checkOutTimePKT: { type: Date, default: null },
    status: { type: String, enum: ['Inside_Premises', 'Checked_Out', 'Overstay_Alert'], default: 'Inside_Premises', index: true },
    checkedInBy: { type: String, default: '', trim: true },
    checkedOutBy: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

visitorPassSchema.pre('save', async function autoVisitor() {
    const Model = mongoose.models.VisitorPass || mongoose.model('VisitorPass');
    const count = await Model.countDocuments();
    if (!this.passNumber) this.passNumber = `VST-2026-${String(count + 1).padStart(3, '0')}`;
    if (this.cnic) this.cnic = normalizeCnic(this.cnic);
    if (!this.datePKT) this.datePKT = pktToday();
    if (!this.badgeNumber) this.badgeNumber = `B-${String(count + 1).padStart(2, '0')}`;
});

const VisitorPass = mongoose.models.VisitorPass || mongoose.model('VisitorPass', visitorPassSchema);
VisitorPass.normalizeCnic = normalizeCnic;
module.exports = VisitorPass;
