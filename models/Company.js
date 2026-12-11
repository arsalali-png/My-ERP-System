/**
 * Company (tenant). Stored as a document but rendered by the front-end as a
 * plain string - app.js normalises { name } into "name".
 */
const mongoose = require('mongoose');

const companySchema = new mongoose.Schema({
    name: { type: String, required: [true, 'Company name is required'], unique: true, trim: true },
    createdBy: { type: String, default: 'system' }
}, { timestamps: true });

const Company = mongoose.models.Company || mongoose.model('Company', companySchema);

module.exports = Company;