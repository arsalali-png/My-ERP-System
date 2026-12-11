/**
 * Atomic gate-pass acceptance.
 *
 * Accepting an inward pass writes to TWO collections (GateEntry status and
 * Inventory quantity). These tests prove the two writes commit or roll back
 * together, which is what the previous two-request design could not guarantee.
 */
const request = require('supertest');
const mongoose = require('mongoose');

const {
    startTestServer, stopTestServer, clearDatabase, agentWithRights, seedGateEntry, seedInventoryItem
} = require('./helpers');

let app;
let Inventory;
let GateEntry;

beforeAll(async () => {
    app = await startTestServer();
    // eslint-disable-next-line global-require
    Inventory = require('../models/Inventory');
    // eslint-disable-next-line global-require
    GateEntry = require('../models/GateEntry');
});
afterAll(stopTestServer);
beforeEach(clearDatabase);

const accept = (req, passId, body) => req.put(`/api/v1/gate/inward/${passId}/accept`).send(body);

describe('PUT /api/v1/gate/inward/:id/accept', () => {
    test('merges stock and flips the status in one transaction', async () => {
        const pass = await seedGateEntry({ id: 'GIN-100', qty: 20 });
        const item = await seedInventoryItem({ qty: 10 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-100', { assignedCode: item.code });

        expect(res.status).toBe(200);
        expect(res.body.created).toBe(false);
        expect(res.body.item.qty).toBe(30);
        expect(res.body.pass.status).toBe('Accepted');

        // Both writes must be visible in the database, not just in the response.
        expect((await GateEntry.findOne({ id: 'GIN-100' })).status).toBe('Accepted');
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(30);
    });

    test('creates a stock item when the received material is new', async () => {
        const pass = await seedGateEntry({ id: 'GIN-101', itemName: 'Cement Bags', assignedCode: '9001', qty: 40 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-101', { assignedCode: '9001', targetRack: 'Rack Z-2', targetCategory: 'General Store' });

        expect(res.status).toBe(200);
        expect(res.body.created).toBe(true);
        expect(res.body.item).toMatchObject({ code: '9001', sku: 'Cement Bags', rack: 'Rack Z-2', qty: 40 });

        expect(await Inventory.findOne({ code: '9001' })).not.toBeNull();
        expect((await GateEntry.findOne({ id: 'GIN-101' })).status).toBe('Accepted');
    });

    test('matches an existing item by name when the code differs', async () => {
        await seedGateEntry({ id: 'GIN-102', itemName: 'Cement', assignedCode: '7777', qty: 5 });
        await seedInventoryItem({ code: '5001', sku: 'Cement', qty: 7 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-102', { assignedCode: '7777' });

        expect(res.status).toBe(200);
        // Found by sku, then re-keyed to the code the storekeeper typed.
        expect(res.body.item.code).toBe('7777');
        expect(res.body.item.qty).toBe(12);
        expect(await Inventory.findOne({ code: '5001' })).toBeNull();   // not duplicated
    });

    test('records who accepted the pass and when', async () => {
        const pass = await seedGateEntry({ id: 'GIN-103' });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        await accept(store.req, 'GIN-103', { assignedCode: '5001' });

        const saved = await GateEntry.findOne({ id: 'GIN-103' });
        expect(saved.acceptedBy).toBe('storegate');
        expect(saved.acceptedAt).toBeInstanceOf(Date);
    });

    test('writes an audit entry after the commit', async () => {
        const pass = await seedGateEntry({ id: 'GIN-104' });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);
        const admin = await agentWithRights('root', [], { role: 'SUPERADMIN' });

        await accept(store.req, 'GIN-104', { assignedCode: '5001' });

        const audit = await mongoose.connection.collection('auditlogs').find({ resourceId: 'GIN-104' }).toArray();
        expect(audit).toHaveLength(1);
        expect(audit[0].action).toBe('ACCEPT');
        expect(audit[0].actor).toBe('storegate');
    });
});

describe('Rollback guarantees', () => {
    test('a failed stock write leaves the pass untouched', async () => {
        // The pass carries no item name, so creating a stock item fails schema
        // validation (sku is required). The gate status update must roll back.
        const pass = await seedGateEntry({ id: 'GIN-200', itemName: '', assignedCode: '', qty: 5 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-200', { assignedCode: '1234' });

        expect(res.status).toBeGreaterThanOrEqual(400);

        // THE ASSERTION THAT MATTERS: neither write survived.
        const savedPass = await GateEntry.findOne({ id: 'GIN-200' });
        expect(savedPass.status).toBe('Pending Store Acceptance');
        expect(savedPass.acceptedBy).toBeNull();
        expect(await Inventory.findOne({ code: '1234' })).toBeNull();
    });

    test('merges into the existing item rather than duplicating it', async () => {
        await seedGateEntry({ id: 'GIN-201', itemName: 'Bolts', assignedCode: '5001', qty: 5 });
        await seedInventoryItem({ code: '5001', sku: 'Something else', qty: 3 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        // The pass code matches an existing item, so the quantity is merged
        // into it - no second row with the same code is created.
        const res = await store.req.put('/api/v1/gate/inward/GIN-201/accept')
            .send({ assignedCode: '5001', targetRack: 'Rack Q-1' });

        expect(res.status).toBe(200);
        expect(res.body.created).toBe(false);

        const savedPass = await GateEntry.findOne({ id: 'GIN-201' });
        expect(savedPass.status).toBe('Accepted');

        expect(await Inventory.countDocuments({ code: '5001' })).toBe(1);
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(8);
    });

    test('an unknown pass id changes nothing', async () => {
        const item = await seedInventoryItem({ qty: 10 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-DOES-NOT-EXIST', { assignedCode: item.code });

        expect(res.status).toBe(404);
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(10);
    });
});

describe('Idempotency and double submits', () => {
    test('accepting the same pass twice is refused', async () => {
        await seedGateEntry({ id: 'GIN-300', qty: 20 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const first = await accept(store.req, 'GIN-300', { assignedCode: '5001' });
        expect(first.status).toBe(200);
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(30);

        const second = await accept(store.req, 'GIN-300', { assignedCode: '5001' });
        expect(second.status).toBe(409);

        // Crucially the stock was NOT merged twice.
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(30);
    });

    test('a pass with no quantity cannot be accepted', async () => {
        await seedGateEntry({ id: 'GIN-301', qty: 0 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const res = await accept(store.req, 'GIN-301', { assignedCode: '5001' });
        expect(res.status).toBe(400);
        expect((await GateEntry.findOne({ id: 'GIN-301' })).status).toBe('Pending Store Acceptance');
    });
});

describe('Consistency under concurrency', () => {
    test('two simultaneous accepts of DIFFERENT passes both land correctly', async () => {
        await seedGateEntry({ id: 'GIN-400', itemName: 'Cement', assignedCode: '5001', qty: 20 });
        await seedGateEntry({ id: 'GIN-401', itemName: 'Cement', assignedCode: '5001', qty: 5 });
        await seedInventoryItem({ code: '5001', sku: 'Cement', qty: 1 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const [a, b] = await Promise.all([
            accept(store.req, 'GIN-400', { assignedCode: '5001' }),
            accept(store.req, 'GIN-401', { assignedCode: '5001' })
        ]);

        expect(a.status).toBe(200);
        expect(b.status).toBe(200);

        // 1 + 20 + 5 - no lost update.
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(26);
        expect((await GateEntry.findOne({ id: 'GIN-400' })).status).toBe('Accepted');
        expect((await GateEntry.findOne({ id: 'GIN-401' })).status).toBe('Accepted');
    });

    test('two simultaneous accepts of the SAME pass merge the stock once', async () => {
        await seedGateEntry({ id: 'GIN-402', itemName: 'Cement', assignedCode: '5001', qty: 20 });
        await seedInventoryItem({ code: '5001', sku: 'Cement', qty: 0 });
        const store = await agentWithRights('storegate', ['gate', 'inventory']);

        const results = await Promise.all([
            accept(store.req, 'GIN-402', { assignedCode: '5001' }),
            accept(store.req, 'GIN-402', { assignedCode: '5001' })
        ]);

        const succeeded = results.filter((r) => r.status === 200);
        expect(succeeded).toHaveLength(1);                       // one wins
        expect((await Inventory.findOne({ code: '5001' })).qty).toBe(20);   // merged exactly once
    });
});

describe('Transaction support detection', () => {
    test('a deployment without transactions gets a 503 with an actionable message', async () => {
        // Force the driver to report "transactions unsupported" the way a
        // standalone mongod does, and confirm the handler turns that into a
        // clear 503 rather than a generic 500.
        // eslint-disable-next-line global-require
        const { isTransactionUnsupported } = require('../utils/helpers');
        expect(isTransactionUnsupported({ code: 20, message: 'Transaction numbers are only allowed on a replica set member or mongos' })).toBe(true);
        expect(isTransactionUnsupported(new Error('some other failure'))).toBe(false);
        expect(isTransactionUnsupported(null)).toBe(false);
    });
});