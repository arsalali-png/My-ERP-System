/**
 * Shared MongoDB multi-document transaction runner.
 *
 * Every interconnected write (stock merge + invoice, payroll + voucher,
 * close-won + invoice + gate pass, stock deduction + requisition + log) goes
 * through runAtomic() so the codebase has ONE place that owns:
 *   - session lifecycle (started, committed, ended exactly once)
 *   - the "replica set required" 503 branch (standalone mongod refuses
 *     transactions, and silently degrading to two independent writes would be
 *     the worst possible answer)
 *   - the ValidationError / conflict rendering used by all route modules.
 *
 * fn(session) may throw httpError(4xx)anywhere inside; nothing it wrote will
 * survive because withTransaction() aborts the unit of work.
 */
const mongoose = require('mongoose');
const { isTransactionUnsupported } = require('./helpers');

/**
 * Runs fn(session) inside session.withTransaction().
 * Resolves  { ok: true, result } on commit.
 * Resolves  { ok: false, error } on abort (never throws) so the caller keeps
 * full control over its response shape while still reusing the shared mapping.
 */
async function runAtomic(fn) {
    const session = await mongoose.startSession();
    try {
        let result = null;
        await session.withTransaction(async () => {
            result = await fn(session);
        });
        return { ok: true, result };
    } catch (error) {
        return { ok: false, error };
    } finally {
        await session.endSession();
    }
}

/**
 * Express-level wrapper: run the transaction, map failures to the standard
 * error responses used across the API (503 unsupported, 400 validation,
 * 409 otherwise), and only then hand the committed result to respond(res).
 * Audit writes belong AFTER this resolves - see gateRoutes.js.
 */
async function atomicOrRespond(req, res, fn, label) {
    const { ok, result, error } = await runAtomic(fn);

    if (ok) return result;

    const e = error || {};
    if (isTransactionUnsupported(e)) {
        console.error(`[DB] Transaction rejected by the server (${label}).`);
        res.status(503).json({
            message: 'This operation requires MongoDB running as a replica set (transactions are not supported on a standalone server). Start mongod with --replSet and run rs.initiate().'
        });
        return undefined;
    }
    if (e && e.status) {
        res.status(e.status).json({ message: e.message });
        return undefined;
    }
    if (e && e.name === 'ValidationError') {
        res.status(400).json({ message: e.message });
        return undefined;
    }

    // Duplicate key from an id race (two users creating the 1000th invoice, for
    // example). The transaction has been aborted, so nothing half-written exists.
    console.error(`[${label}] Transaction aborted:`, e && e.message);
    const isDup = (e && (e.code === 11000 || (e.error && e.error.code === 11000)));
    res.status(isDup ? 409 : 409).json({
        message: isDup
            ? `A record this operation generates already exists - nothing was saved. Retry.`
            : `Cannot complete this connected operation - nothing was saved. Please try again.`
    });
    return undefined;
}

module.exports = { runAtomic, atomicOrRespond };
