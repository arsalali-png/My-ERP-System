/**
 * EMPLOYEE ATTENDANCE - ONE document per PORTAL USER per calendar day
 * (unique compound index {userId, date}).
 *
 * Every logged-in Matco Foods account (Gate, Lab, Store, Warehouse,
 * Procurement, Sample Man, Admin) can punch their own check-in / check-out
 * from the universal "My Attendance & Shift" widget; HR & Admin can override
 * any employee-day from the Plant Attendance Master Sheet (workers without
 * portal access or missed punches).
 *
 * BUSINESS RULES (enforced server-side, routes/attendanceRoutes.js):
 *   - Check-In later than 15 minutes after the shift's start -> 'Late'.
 *   - workingHours = (checkOut - checkIn) in hours, auto-computed on check-out
 *     (night shifts that cross midnight wrap +24h).
 *   - overtimeHours = max(0, workingHours - 8).
 *   - workingHours < 4 downgrades Present/Late to 'Half-Day'.
 *   - Approved leave days are stamped 'On-Leave' by the HR approval
 *     transaction (routes/attendanceRoutes.js /leaves/:id/decision).
 *
 * `date` is 'YYYY-MM-DD' (string) - comparison sorts correctly and mirrors
 * what the UI sends, so no timezone can shift a day boundary. checkIn/Out are
 * real Date objects so hour maths never depends on string parsing.
 */
const mongoose = require('mongoose');

/** The three plant shifts - the display string IS the value (single source). */
const SHIFT_OPTIONS = ['Morning (08:00-16:00)', 'Evening (16:00-00:00)', 'Night (00:00-08:00)'];

/** Shift start 'HH:MM' per shift, used by the >15-minutes-late rule. */
const SHIFT_STARTS = {
    'Morning (08:00-16:00)': '08:00',
    'Evening (16:00-00:00)': '16:00',
    'Night (00:00-08:00)': '00:00'
};

const STATUS_OPTIONS = ['Present', 'Late', 'Half-Day', 'Absent', 'On-Leave'];

const attendanceSchema = new mongoose.Schema({
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    empCode: { type: String, default: '', trim: true, index: true },
    username: {
        type: String,
        required: [true, 'Attendance needs a username'],
        trim: true,
        lowercase: true
    },
    department: { type: String, default: 'General', trim: true },
    date: {
        type: String,
        required: [true, 'Attendance needs a date'],
        trim: true,
        match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must look like 2026-11-17']
    },
    shift: {
        type: String,
        enum: SHIFT_OPTIONS,
        default: SHIFT_OPTIONS[0]
    },
    checkInTime: { type: Date, default: null },
    checkOutTime: { type: Date, default: null },
    // Auto-calculated on check-out: hours worked this day (2 decimal places).
    workingHours: { type: Number, default: 0, min: 0, max: 24 },
    // Auto-calculated on check-out: max(0, workingHours - 8).
    overtimeHours: { type: Number, default: 0, min: 0, max: 16 },
    status: {
        type: String,
        enum: STATUS_OPTIONS,
        required: [true, 'Attendance status is required'],
        index: true
    },
    // 'Self' for portal punches, or the HR/Admin username that manually
    // marked/edited this employee-day.
    markedBy: { type: String, default: 'Self', trim: true, maxLength: 60 },
    remarks: { type: String, default: '', trim: true, maxLength: 200 },
    company: { type: String, default: null, index: true }
}, { timestamps: true });

// The whole point of the collection: a second punch on the same user/day
// overwrites that day's record, never opens a second ledger for it.
attendanceSchema.index({ username: 1, date: 1 }, { unique: true });
attendanceSchema.index({ date: 1, department: 1 });

attendanceSchema.statics.SHIFT_OPTIONS = SHIFT_OPTIONS;
attendanceSchema.statics.STATUS_OPTIONS = STATUS_OPTIONS;
attendanceSchema.statics.SHIFT_STARTS = SHIFT_STARTS;
attendanceSchema.statics.LATE_GRACE_MINUTES = 15;

const Attendance = mongoose.models.Attendance || mongoose.model('Attendance', attendanceSchema);

/**
 * MIGRATION GUARD - a legacy build of this schema carried a unique index on
 * {employeeId, date}. The live schema keys every record by {userId, date} and
 * no longer defines `employeeId`, so all new documents store employeeId:null
 * and two punches on the same day collide on that stale index (E11000 ->
 * "That record already exists" even for a user's FIRST punch of the day).
 * The obsolete index is dropped once, safely, when the model connects.
 */
async function dropLegacyEmployeeIdIndex() {
    try {
        const indexes = await Attendance.collection.indexes();
        for (const name of ['employeeId_1_date_1', 'userId_1_date_1']) {
            const stale = indexes.find((i) => i.name === name);
            if (stale) {
                await Attendance.collection.dropIndex(name);
                console.log(`[MIGRATION] Dropped stale unique index "${name}" on attendances.`);
            }
        }
    } catch (error) {
        if (error.codeName !== 'IndexNotFound' && error.code !== 26) {
            console.warn('[MIGRATION] Could not inspect attendances indexes:', error.message);
        }
    }
}
// Run as soon as the Mongo connection is up (this model file is imported by
// the routes before db/connect completes, so hook the connection event; if
// the connection is already ready, run immediately).
const attendanceConn = Attendance.db;
if (attendanceConn && attendanceConn.readyState === 1) {
    dropLegacyEmployeeIdIndex();
} else if (attendanceConn) {
    attendanceConn.once('connected', dropLegacyEmployeeIdIndex);
}

module.exports = Attendance;
