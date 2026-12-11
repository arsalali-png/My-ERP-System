/**
 * Department. Same shape as Company: a named list entry rendered as a string.
 */
const mongoose = require('mongoose');

const departmentSchema = new mongoose.Schema({
    name: { type: String, required: [true, 'Department name is required'], unique: true, trim: true },
    createdBy: { type: String, default: 'system' }
}, { timestamps: true });

const Department = mongoose.models.Department || mongoose.model('Department', departmentSchema);

module.exports = Department;