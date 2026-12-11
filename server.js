/* ==========================================================================
 * ARSAL ERP SYSTEM - BACKEND API SERVER
 * --------------------------------------------------------------------------
 * Entry point. Wires configuration, middleware and routes together, connects
 * to MongoDB, and manages the process lifecycle. All business logic lives in
 * the modules below:
 *
 *   config/       runtime settings from the environment
 *   db/           MongoDB connection lifecycle
 *   models/       Mongoose schemas (one file per collection)
 *   middleware/   authentication, RBAC, auditing, tenant scoping, errors
 *   routes/       Express routers (one file per module)
 *   utils/        shared helpers and the first-run seeding script
 *
 * DEPENDENCIES
 * ------------------------------------------------------------------------
 *   npm install express mongoose bcryptjs jsonwebtoken cors dotenv
 *
 *   express      HTTP framework and routing
 *   mongoose     MongoDB ODM (schema, models, connection)
 *   bcryptjs     pure-JS bcrypt for password hashing / comparison
 *   jsonwebtoken JWT signing and verification
 *   cors         CORS policy for the browser front-end
 *   dotenv       loads .env (secrets must never be hard-coded in real life)
 *
 * RUNNING IT
 * ------------------------------------------------------------------------
 *   1. Make sure MongoDB is running locally (default port 27017)
 *   2. Copy .env.example to .env and set JWT_SECRET to a long random string
 *   3. npm install
 *   4. npm start
 *
 * ROUTE MAP
 * ------------------------------------------------------------------------
 *   POST   /api/v1/auth/login                     public (throttled)
 *   GET    /api/v1/auth/me                        any authenticated
 *   GET    /api/v1/health                         public
 *
 *   GET    /api/v1/companies                      any authenticated
 *   POST   /api/v1/companies                      SUPERADMIN
 *   GET    /api/v1/departments                    any authenticated
 *   POST   /api/v1/departments                    SUPERADMIN
 *   GET    /api/v1/users                          SUPERADMIN
 *   POST   /api/v1/users                          SUPERADMIN
 *   DELETE /api/v1/users/:username                SUPERADMIN
 *
 *   GET    /api/v1/inventory                      any authenticated (tenant scoped)
 *   POST   /api/v1/inventory                      right: inventory
 *   PUT    /api/v1/inventory/:code                right: inventory
 *   DELETE /api/v1/inventory/:code                right: inventory
 *
 *   GET    /api/v1/gate/inward     (alias /gate-entries)   any authenticated
 *   POST   /api/v1/gate/inward                      right: gate
 *   PUT    /api/v1/gate/inward/:id                  right: gate (+ inventory to accept)
 *   GET    /api/v1/gate/outward    (alias /gate-outward)  any authenticated
 *   POST   /api/v1/gate/outward                     right: gate
 *   PUT    /api/v1/gate/outward/:id                 right: gate
 *
 *   GET    /api/v1/requisition    (alias /requisitions)  any authenticated
 *   POST   /api/v1/requisition                       any authenticated
 *   PUT    /api/v1/requisition/:id                   right: inventory or dept ack
 *
 *   GET    /api/v1/finance/invoices (alias /invoices)  right: accounts
 *   POST   /api/v1/finance/invoices                   right: accounts
 *   GET    /api/v1/crm/leads                          any authenticated
 *   POST   /api/v1/crm/leads                           right: crm
 *   PUT    /api/v1/crm/leads/:id/close-won             right: crm
 *          (atomic: sales invoice -> Finance + outward pass -> Gate + alerts)
 *   GET    /api/v1/hr/employees                        right: hr
 *   POST   /api/v1/hr/employees                        right: hr
 *   PUT    /api/v1/hr/employees/:id                    right: hr (shifts, balances)
 *   POST   /api/v1/hr/payroll/process                  right: hr
 *          (atomic: run + attendance/unpaid-leave deductions + voucher -> Finance + alert)
 *   GET    /api/v1/hr/payroll                     right: hr OR accounts
 *   GET    /api/v1/hr/attendance                       right: hr (daily ledger)
 *   POST   /api/v1/hr/attendance                       right: hr (upsert one employee-day)
 *   GET    /api/v1/hr/leaves                           right: hr
 *   POST   /api/v1/hr/leaves                           right: hr (file request)
 *   PUT    /api/v1/hr/leaves/:id/decision              right: hr
 *          (atomic: status flip + paid-balance decrement; beyond balance = unpaid)
 *
 *   GET    /api/v1/notifications                       any authenticated (RBAC scoped,
 *          PUT .../:id/read, PUT .../read-all          dept/right fan-out feed)
 *   GET    /api/v1/logs                                any authenticated (tenant scoped)
 *          (department operational logs written by the requisition-issue
 *           transaction - Maintenance / Production / Lab history)
 *
 *   POST   /api/v1/audit                              any authenticated
 *   GET    /api/v1/audit                              SUPERADMIN
 *
 *   GET    /api/v1/production/boms             - right: production
 *   POST   /api/v1/production/boms           - right: production
 *   GET    /api/v1/production/orders         - right: production
 *   POST   /api/v1/production/orders         - right: production
 *   PUT    /api/v1/production/orders/:id/complete - right: production
 *          (atomic: deduct raw materials + produce finished goods -> Inventory)
 *
 *   GET    /api/v1/analytics/store-summary             any authenticated (tenant scoped)
 *   GET    /api/v1/analytics/reports?filter=<dept>     any authenticated (tenant scoped)
 * ==========================================================================*/

const express = require('express');
const path = require('path');
const cors = require('cors');

const CONFIG = require('./config');
const { connectDatabase, disconnectDatabase, databaseState } = require('./db/connect');
const { notFoundHandler, errorHandler, registerProcessGuards } = require('./middleware/errorHandler');
const { rejectNoSqlInjection } = require('./middleware/validate');
const { seedAll } = require('./utils/seed');
const { ensureStorageUnits } = require('./utils/warehouseStorage');

const authRoutes = require('./routes/authRoutes');
const companyRoutes = require('./routes/companyRoutes');
const departmentRoutes = require('./routes/departmentRoutes');
const userRoutes = require('./routes/userRoutes');
const inventoryRoutes = require('./routes/inventoryRoutes');
const procurementRoutes = require('./routes/procurement');
const qcRoutes = require('./routes/qc');
const salesRoutes = require('./routes/sales');
const productionRoutes = require('./routes/production');
const { inwardRouter, outwardRouter } = require('./routes/gateRoutes');
const requisitionRoutes = require('./routes/requisitionRoutes');
const invoiceRoutes = require('./routes/invoiceRoutes');
const crmRoutes = require('./routes/crmRoutes');
const hrRoutes = require('./routes/hrRoutes');
// Employee Attendance, Shift & Leave Management (universal widget + HR
// command center; the payroll engine reads the same collections).
const attendanceRoutes = require('./routes/attendanceRoutes');
const { readRouter: payrollReadRouter, router: payrollWriteRouter } = require('./routes/payrollRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const logRoutes = require('./routes/logRoutes');
const auditRoutes = require('./routes/auditRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');
const financeRoutes = require('./routes/finance');
const labRoutes = require('./routes/labRoutes');
const cornRoutes = require('./routes/cornRoutes');
const maintenanceRoutes = require('./routes/maintenance');
const fleetRoutes = require('./routes/fleet');
const ehsRoutes = require('./routes/ehs');
const commRoutes = require('./routes/commRoutes');
const alertScannerRoutes = require('./routes/alertScannerRoutes');
const employeeProfileRoutes = require('./routes/employeeProfileRoutes');
const employeeLoanRoutes = require('./routes/employeeLoanRoutes');
const disciplinaryRoutes = require('./routes/disciplinaryRoutes');
const executiveRoutes = require('./routes/executiveRoutes');
const securityRoutes = require('./routes/securityRoutes');
const exportRoutes = require('./routes/exportRoutes');
const rndRoutes = require('./routes/rndRoutes');

const app = express();

// Behind nginx / a load balancer this makes req.ip (used for rate limiting) real.
app.set('trust proxy', 1);

// --------------------------------------------------------------------------
// GLOBAL MIDDLEWARE
// --------------------------------------------------------------------------
// ES-module scripts (<script type="module">) are ALWAYS fetched in CORS mode,
// so the browser sends an Origin header even when the page and the script are
// served from the same origin. Classic <script src> never does, which is why
// the old monolith was unaffected. An Origin that matches the request's own
// Host is therefore treated as trusted here (CORS_ORIGIN only governs
// cross-host API clients); otherwise serving the frontend from the API itself
// would 403 every ES module.
function corsOriginPolicy(req, callback) {
    const origin = req.headers.origin;

    let sameOrigin = false;
    if (origin && req.headers.host) {
        try {
            sameOrigin = new URL(origin).host === req.headers.host;
        } catch (_) {
            // Malformed Origin header: not same-origin, let the allowlist judge.
        }
    }

    if (!origin || sameOrigin || CONFIG.CORS_ORIGINS.includes(origin)) {
        return callback(null, { origin: true, credentials: true });
    }

    const error = new Error('Origin not allowed by CORS policy: ' + origin);
    error.status = 403;   // a rejected browser origin is a client error, not a server fault
    return callback(error);
}

app.use(cors(corsOriginPolicy));

app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));

// Baseline security headers (no extra dependency needed).
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.removeHeader('X-Powered-By');
    next();
});

// Refuses MongoDB operators ({"$ne": null}) and prototype-pollution keys in any
// request body/query/params, before a controller or a Mongoose query sees them.
app.use('/api', rejectNoSqlInjection);

// Compact request log - method, path, status, duration. Never logs bodies, so
// passwords cannot leak into the log file.
app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
        console.log(`${req.method} ${req.originalUrl} ${res.statusCode} (${Date.now() - startedAt}ms)`);
    });
    next();
});

// --------------------------------------------------------------------------
// ROUTES
// --------------------------------------------------------------------------
app.get('/api/v1/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'arsal-erp-api',
        database: databaseState(),
        time: new Date().toISOString()
    });
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/companies', companyRoutes);
app.use('/api/v1/departments', departmentRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/inventory', inventoryRoutes);
app.use('/api/v1/procurement', procurementRoutes);
app.use('/api/v1/qc', qcRoutes);
app.use('/api/v1/sales', salesRoutes);
app.use('/api/v1/production', productionRoutes);

// Gate and requisition routers are mounted at both the REST-style path and the
// path app.js uses in API_ENDPOINTS, so the front-end needs no changes.
app.use('/api/v1/gate/inward', inwardRouter);
app.use('/api/v1/gate-entries', inwardRouter);
app.use('/api/v1/gate/outward', outwardRouter);
app.use('/api/v1/gate-outward', outwardRouter);
app.use('/api/v1/requisition', requisitionRoutes);
app.use('/api/v1/requisitions', requisitionRoutes);

app.use('/api/v1/finance/invoices', invoiceRoutes);
app.use('/api/v1/invoices', invoiceRoutes);
app.use('/api/v1/crm/leads', crmRoutes);
app.use('/api/v1/hr/employees', hrRoutes);
// HR -> Finance automated payroll: reads at /hr/payroll, processing at /hr/payroll/process.
app.use('/api/v1/hr/payroll', payrollReadRouter);
app.use('/api/v1/hr/payroll/process', payrollWriteRouter);
// HR daily attendance + leave management (the payroll engine reads both).
app.use('/api/v1/attendance', attendanceRoutes);
// Cross-department notification feed (bell icon) and department operational logs.
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/logs', logRoutes);
app.use('/api/v1/audit', auditRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/finance', financeRoutes);
// Lab department portal + internal requisition workflow (granular RBAC demo).
app.use('/api/v1/lab', labRoutes);
// Corn procurement, 2-stage QC & weighbridge workflow (Starch Division).
app.use('/api/v1/corn', cornRoutes);
app.use('/api/v1/maintenance', maintenanceRoutes);
app.use('/api/v1/fleet', fleetRoutes);
app.use('/api/v1/ehs', ehsRoutes);
app.use('/api/v1/comm', commRoutes);
app.use('/api/v1/scanner', alertScannerRoutes);
app.use('/api/v1/employee-profiles', employeeProfileRoutes);
app.use('/api/v1/employee-loans', employeeLoanRoutes);
app.use('/api/v1/disciplinary', disciplinaryRoutes);
app.use('/api/v1/executive', executiveRoutes);
app.use('/api/v1/security', securityRoutes);
app.use('/api/v1/export', exportRoutes);
app.use('/api/v1/rnd', rndRoutes);

// --------------------------------------------------------------------------
// STATIC FRONT-END
// --------------------------------------------------------------------------
// index.html / app.js / styles.css live in public/ and are served from the same
// origin as the API, so the browser needs no CORS pre-flight for its own calls
// and API_CONFIG.BASE_URL can stay the relative '/api/v1'.
const PUBLIC_DIR = path.join(__dirname, 'public');

app.use(express.static(PUBLIC_DIR, {
    index: 'index.html',
    etag: true,
    // Short cache in production so a redeploy is picked up quickly.
    maxAge: CONFIG.IS_PRODUCTION ? '1h' : 0,
    setHeaders(res, filePath) {
        // Never cache the shell: a stale index.html pins users to old assets.
        if (path.basename(filePath) === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        }
    }
}));

// Catch-all for ANY unmatched path, then the terminal error handler.
// Global (not /api-only) so an API-only server never answers with Express's
// default HTML 404 page. Both MUST be registered last so every route runs first.
app.use(notFoundHandler);
app.use(errorHandler);

// --------------------------------------------------------------------------
// LIFECYCLE
// --------------------------------------------------------------------------
async function startServer() {
    registerProcessGuards();

    try {
        await connectDatabase();
    } catch (error) {
        process.exit(1);   // connectDatabase already printed the reason
    }

    await seedAll();
    await ensureStorageUnits();

    const HOST = process.env.HOST || '0.0.0.0';
    const server = app.listen(CONFIG.PORT, HOST, () => {
        console.log(`[API] Arsal ERP API listening on http://${HOST}:${CONFIG.PORT}`);
        console.log(`[API] Health: http://localhost:${CONFIG.PORT}/api/v1/health`);
        console.log(`[API] Environment: ${CONFIG.IS_PRODUCTION ? 'production' : 'development'}`);
    });

    // Refuse to keep a socket open forever if a client never finishes sending.
    server.requestTimeout = 30000;   // whole request (headers + body) must arrive
    server.headersTimeout = 35000;
    server.keepAliveTimeout = 65000;

    // Drain in-flight requests, then close the database, instead of dropping
    // requests the moment the process is asked to stop.
    let shuttingDown = false;
    const shutdown = (signal) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n[API] ${signal} received - shutting down gracefully...`);
        server.close(async () => {
            await disconnectDatabase();
            console.log('[API] Shutdown complete.');
            process.exit(0);
        });
        // Force-exit if sockets refuse to drain.
        setTimeout(() => process.exit(1), 10000).unref();
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// Only boot when executed directly. When this file is `require`d (by a test
// runner, for example) the app is exported without opening a port or touching
// the database, so integration tests can drive it in isolation.
if (require.main === module) {
    startServer();
}

module.exports = app;   // enables supertest-based integration tests later

// Exposed for integration tests only - NOT part of the HTTP contract.
module.exports.CONFIG = CONFIG;
module.exports.seedAll = seedAll;
module.exports.startServer = startServer;
module.exports.middleware = require('./middleware/auth');