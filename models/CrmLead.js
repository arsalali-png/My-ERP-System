/**
 * CRM lead (Accounts module).
 * `stage` is intentionally a free String: the front-end drives it from a
 * <select>, and a hard-coded enum here would reject legitimate new stages.
 */
const mongoose = require('mongoose');

const crmLeadSchema = new mongoose.Schema({
    name: { type: String, required: [true, 'Lead name is required'], trim: true },
    email: { type: String, default: '', trim: true, lowercase: true },
    stage: { type: String, default: 'New', trim: true },
    // Deal value feeds the auto-invoice when CRM -> Finance on closed-won.
    value: { type: Number, default: 0, min: 0 },
    // Interconnected outputs - filled by PUT /api/v1/crm/leads/:id/close-won.
    invoiceId: { type: String, default: null },   // auto sales invoice (Finance)
    gatePassId: { type: String, default: null },  // auto outward pass (Gate dispatch)
    closedBy: { type: String, default: null },
    closedAt: { type: Date, default: null },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

const CrmLead = mongoose.models.CrmLead || mongoose.model('CrmLead', crmLeadSchema);

module.exports = CrmLead;