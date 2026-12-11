const mongoose = require('mongoose');

function pktNow() {
    const now = new Date();
    return now;
}

function pktToday() {
    const now = new Date();
    const pkt = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    return pkt.toISOString().slice(0, 10);
}

const millNoticeSchema = new mongoose.Schema({
    noticeId: { type: String, unique: true, trim: true },
    title: { type: String, required: true, trim: true },
    category: { type: String, enum: ['Urgent_Circular', 'HR_Policy', 'Safety_Alert', 'Production_Target', 'General_Announcement'], default: 'General_Announcement' },
    targetAudience: { type: String, default: 'ALL_MILL', trim: true },
    content: { type: String, default: '', trim: true },
    isPinned: { type: Boolean, default: false },
    postedBy: { type: String, default: '', trim: true },
    postedByRole: { type: String, default: '', trim: true },
    postedAtPKT: { type: Date, default: Date.now },
    acknowledgedBy: { type: [String], default: [] },
    expiresOn: { type: String, default: '', trim: true },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

millNoticeSchema.pre('save', async function autoNum() {
    if (!this.noticeId) {
        const Model = mongoose.models.MillNotice || mongoose.model('MillNotice');
        const count = await Model.countDocuments();
        this.noticeId = `NTC-2026-${String(count + 1).padStart(3, '0')}`;
    }
});

const MillNotice = mongoose.models.MillNotice || mongoose.model('MillNotice', millNoticeSchema);

MillNotice.SEED_NOTICES = [
    { title: 'Mandatory Moisture & Aflatoxin Strict Check on New Season Corn', category: 'Safety_Alert', targetAudience: 'ALL_MILL', content: 'All incoming corn must pass moisture and aflatoxin checks before unloading.', isPinned: true },
    { title: 'Shift C Night Allowance & Biometric Punch Policy', category: 'HR_Policy', targetAudience: 'ALL_MILL', content: 'Night shift allowance effective immediately. Biometric punch mandatory.', isPinned: false }
];

module.exports = MillNotice;