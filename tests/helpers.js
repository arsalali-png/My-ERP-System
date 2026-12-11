/**
 * Shared test harness.
 *
 * Each test file boots its OWN in-memory MongoDB, so files can never see each
 * other's data. The server is a single-node REPLICA SET rather than a standalone
 * mongod, because the gate-accept flow relies on multi-document transactions and
 * those are only supported on a replica set.
 *
 * Environment variables are set BEFORE `require('../server')` because
 * config/index.js reads them at import time.
 */
const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const TEST_SECRET = 'jest-test-secret';

/**
 * MongoDB binary used by the test suite.
 *
 * Left at the mongodb-memory-server default so no extra download is forced.
 *
 * KNOWN ISSUE: the current default resolves to MongoDB 8.2.x, whose handshake
 * validation rejects the node driver when it runs inside Jest's VM sandbox
 * ("Missing required sub-document 'driver' in the client metadata document").
 * If you see that error, pin the long-term-support line instead:
 *
 *     MONGOMS_VERSION=7.0.14 npm test        (macOS / Linux)
 *     $env:MONGOMS_VERSION='7.0.14'; npm test  (Windows PowerShell)
 *
 * That downloads ~600 MB once and then works in both Jest and plain Node.
 */
const MONGODB_TEST_VERSION = process.env.MONGOMS_VERSION || undefined;

let mongod;
let app;

/**
 * Boots an isolated database + app. Call from beforeAll().
 */
async function startTestServer() {
    if (MONGODB_TEST_VERSION) process.env.MONGOMS_VERSION = MONGODB_TEST_VERSION;

    mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });

    process.env.MONGODB_URI = mongod.getUri();
    process.env.JWT_SECRET = TEST_SECRET;
    process.env.SEED_DEMO_USERS = 'false';   // fixtures are explicit in every test
    process.env.NODE_ENV = 'test';
    process.env.JWT_EXPIRES_IN = '1h';

    // eslint-disable-next-line global-require
    app = require('../server');

    // The Jest VM sandbox can hand the driver a hand-shake metadata document
    // the server refuses ("Missing required sub-document 'driver'"). Supplying
    // explicit driverInfo for the test connection restores the missing
    // sub-document. In production (plain Node) this is never needed.
    await mongoose.connect(process.env.MONGODB_URI, {
        driverInfo: { name: 'arsal-erp-test', version: '1.0.0' }
    });

    // Wait for every index (unique keys, the inventory text index) to finish
    // building, otherwise a test can query before its index exists.
    await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));

    return app;
}

/** Tears everything down. Call from afterAll(). */
async function stopTestServer() {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    if (mongoose.connection.readyState === 1) await mongoose.connection.close();
    if (mongod) await mongod.stop();
}

/** Removes every document while keeping the connection alive. */
async function clearDatabase() {
    const { collections } = mongoose.connection;
    await Promise.all(Object.values(collections).map((collection) => collection.deleteMany({})));
}

/**
 * Creates a user directly through the model, so the pre('save') bcrypt hook
 * runs exactly as it does in production.
 *
 * `rights` is a derived mirror on the User schema (always recomputed by the
 * pre('validate') hook as the union of view + edit), so callers' permission
 * keys are mapped onto the granular arrays: "<module>_view" keys go to
 * viewRights, bare module keys become editRights, and the mirror is restored.
 */
async function createUser({ username, password = 'secret123', company = 'Acme Ltd', dept = 'General', role = 'USER', rights = [] }) {
    // eslint-disable-next-line global-require
    const { User } = require('../models/User');
    const viewRights = rights.filter((key) => key.endsWith('_view'));
    const editRights = rights.filter((key) => !key.endsWith('_view'));
    return new User({ username, password, company, dept, role, viewRights, editRights }).save();
}

/**
 * A ready-to-use supertest agent carrying a valid bearer token for the given
 * rights. SUPERADMIN gets every right implicitly, matching the server rules.
 *
 * Returns an object exposing get/post/put/delete that inject the header, so
 * tests read naturally: `agent.put('/api/v1/x').send({...})`.
 */
function agentFor(user) {
    const token = jwt.sign(
        { sub: user._id.toString(), username: user.username, role: user.role, rights: user.rights || [], company: user.company, dept: user.dept },
        TEST_SECRET,
        { expiresIn: '1h' }
    );

    const withAuth = (method) => (...args) => request(app)[method](...args).set('Authorization', `Bearer ${token}`);

    return {
        token,
        get: withAuth('get'),
        post: withAuth('post'),
        put: withAuth('put'),
        patch: withAuth('patch'),
        delete: withAuth('delete')
    };
}

/** Superadmin user + agent (SUPERADMIN passes every requireRight check). */
async function superadminAgent() {
    const user = await createUser({ username: 'root', password: 'rootpass', role: 'SUPERADMIN', rights: [] });
    return agentFor(user);
}

/** A user holding exactly the given rights. */
async function agentWithRights(username, rights, extra = {}) {
    const user = await createUser({ username, rights, ...extra });
    return agentFor(user);
}

/** Creates an inbound gate pass ready to be accepted. */
async function seedGateEntry(overrides = {}) {
    // eslint-disable-next-line global-require
    const GateEntry = require('../models/GateEntry');
    return new GateEntry(Object.assign({
        id: 'GIN-0001',
        supplier: 'Test Supplier',
        itemName: 'Cement',
        assignedCode: '5001',
        destination: 'Main Store',
        qty: 20,
        price: 1100,
        status: 'Pending Store Acceptance'
    }, overrides)).save();
}

/** Creates a stock item. */
async function seedInventoryItem(overrides = {}) {
    // eslint-disable-next-line global-require
    const Inventory = require('../models/Inventory');
    return new Inventory(Object.assign({
        code: '5001', sku: 'Cement', category: 'Raw Material', rack: 'Rack A-1', qty: 10, minQty: 5, price: 1000
    }, overrides)).save();
}

module.exports = {
    TEST_SECRET,
    startTestServer,
    stopTestServer,
    clearDatabase,
    createUser,
    agentFor,
    superadminAgent,
    agentWithRights,
    seedGateEntry,
    seedInventoryItem
};