/**
 * Role-based access control.
 *
 * The matrix every module must enforce: which roles/rights may read, which may
 * write, and the separation-of-duties rule on the gate accept endpoint.
 */
const request = require('supertest');
const jwt = require('jsonwebtoken');

const {
    TEST_SECRET, startTestServer, stopTestServer, clearDatabase, createUser,
    superadminAgent, agentWithRights, seedGateEntry, seedInventoryItem
} = require('./helpers');

let app;

beforeAll(async () => { app = await startTestServer(); });
afterAll(stopTestServer);
beforeEach(clearDatabase);

// Convenience builders for each persona used across this file.
const superadmin = () => superadminAgent();
const storeAndGate = () => agentWithRights('storegate', ['gate', 'inventory']);
const gateOnly = () => agentWithRights('gateonly', ['gate']);
const storeOnly = () => agentWithRights('storeonly', ['inventory']);
const finance = () => agentWithRights('fin', ['accounts']);
const hr = () => agentWithRights('hrp', ['hr']);
const crm = () => agentWithRights('crmr', ['crm']);
const weak = () => agentWithRights('weak', ['crm']);

describe('Unauthenticated access', () => {
    test.each([
        ['GET', '/api/v1/inventory'],
        ['GET', '/api/v1/companies'],
        ['GET', '/api/v1/users'],
        ['GET', '/api/v1/gate-entries'],
        ['GET', '/api/v1/requisitions'],
        ['GET', '/api/v1/invoices'],
        ['GET', '/api/v1/hr/employees'],
        ['GET', '/api/v1/audit']
    ])('%s %s is rejected with 401', async (method, path) => {
        expect((await request(app)[method.toLowerCase()](path)).status).toBe(401);
    });

    test('a write without a token is rejected with 401', async () => {
        const res = await request(app).post('/api/v1/inventory').send({ code: 'X1', sku: 'X', category: 'Tools' });
        expect(res.status).toBe(401);
    });
});

describe('Super Admin only operations', () => {
    test('only a SUPERADMIN may create companies and departments', async () => {
        const admin = await superadmin();
        const other = await storeAndGate();

        expect((await other.req.post('/api/v1/companies').send({ name: 'Sneaky Inc' })).status).toBe(403);
        expect((await other.req.post('/api/v1/departments').send({ name: 'Sneaky Dept' })).status).toBe(403);

        expect((await admin.req.post('/api/v1/companies').send({ name: 'Acme Ltd' })).status).toBe(201);
        expect((await admin.req.post('/api/v1/departments').send({ name: 'Warehouse' })).status).toBe(201);
    });

    test('only a SUPERADMIN may read or manage user accounts', async () => {
        const admin = await superadmin();
        const other = await storeAndGate();

        expect((await other.req.get('/api/v1/users')).status).toBe(403);
        expect((await other.req.post('/api/v1/users').send({ username: 'x', password: 'y' })).status).toBe(403);
        expect((await other.req.delete('/api/v1/users/anyone')).status).toBe(403);

        expect((await admin.req.get('/api/v1/users')).status).toBe(200);
        expect((await admin.req.delete('/api/v1/users/ghost')).status).toBe(404);
    });

    test('only a SUPERADMIN may read the audit log', async () => {
        const admin = await superadmin();
        const other = await finance();

        expect((await other.req.get('/api/v1/audit')).status).toBe(403);
        expect((await admin.req.get('/api/v1/audit')).status).toBe(200);
    });

    test('the audit log is append-only', async () => {
        const admin = await superadmin();
        expect((await admin.req.delete('/api/v1/audit')).status).toBe(404);
        expect((await admin.req.put('/api/v1/audit').send({ action: 'X' })).status).toBe(404);
    });
});

describe('Store Management rights (inventory)', () => {
    test('only holders of the inventory right may write stock', async () => {
        const allowed = await storeAndGate();
        const denied = await gateOnly();

        expect((await denied.req.post('/api/v1/inventory').send({ code: 'A1', sku: 'Bolt', category: 'Spare Parts' })).status).toBe(403);
        expect((await allowed.req.post('/api/v1/inventory').send({ code: 'A1', sku: 'Bolt', category: 'Spare Parts' })).status).toBe(201);
    });

    test('gate-only cannot adjust or delete stock', async () => {
        const item = await seedInventoryItem();
        const gate = await gateOnly();

        expect((await gate.req.put(`/api/v1/inventory/${item.code}`).send({ qty: 5 })).status).toBe(403);
        expect((await gate.req.delete(`/api/v1/inventory/${item.code}`)).status).toBe(403);
    });

    test('any authenticated user may READ stock', async () => {
        await seedInventoryItem();
        expect((await (await weak()).req.get('/api/v1/inventory')).status).toBe(200);
    });
});

describe('Gatekeeper rights', () => {
    test('only holders of the gate right may raise passes', async () => {
        const allowed = await storeAndGate();
        const denied = await storeOnly();

        const payload = { id: 'GIN-77', supplier: 'S', itemName: 'Cement', destination: 'Main Store', qty: 5 };

        expect((await denied.req.post('/api/v1/gate/inward').send(payload)).status).toBe(403);
        expect((await allowed.req.post('/api/v1/gate/inward').send(payload)).status).toBe(201);
    });

    test('gate-only cannot accept a pass - accepting requires BOTH rights', async () => {
        const pass = await seedGateEntry();
        const gate = await gateOnly();

        const res = await gate.req.put(`/api/v1/gate/inward/${pass.id}/accept`).send({ assignedCode: '5001' });
        expect(res.status).toBe(403);
    });

    test('inventory-only cannot accept a pass either', async () => {
        const pass = await seedGateEntry();
        const store = await storeOnly();

        const res = await store.req.put(`/api/v1/gate/inward/${pass.id}/accept`).send({ assignedCode: '5001' });
        expect(res.status).toBe(403);
    });

    test('holding both rights allows the accept', async () => {
        const pass = await seedGateEntry();
        const both = await storeAndGate();

        const res = await both.req.put(`/api/v1/gate/inward/${pass.id}/accept`).send({ assignedCode: '5001' });
        expect(res.status).toBe(200);
    });

    test('the generic PUT cannot be used to bypass the transactional accept', async () => {
        const pass = await seedGateEntry();
        const both = await storeAndGate();

        const res = await both.req.put(`/api/v1/gate/inward/${pass.id}`).send({ status: 'Accepted' });
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/accept/i);
    });
});

describe('Requisition issuance', () => {
    test('any authenticated user may raise a requisition', async () => {
        const user = await weak();
        const res = await user.req.post('/api/v1/requisition').send({ id: 'REQ-1', itemCode: '5001', itemName: 'Cement', qty: 2 });
        expect(res.status).toBe(201);
    });

    test('a requisition is filed under the signed-in user, not a supplied one', async () => {
        const user = await weak();
        const res = await user.req.post('/api/v1/requisition').send({ id: 'REQ-2', user: 'someone-else', qty: 2 });
        expect(res.body.user).toBe('weak');
    });

    test('only Store Management may issue stock', async () => {
        const weakUser = await weak();
        const store = await storeAndGate();

        expect((await weakUser.req.put('/api/v1/requisition/REQ-1').send({ status: 'Issued' })).status).toBe(403);
        expect((await store.req.put('/api/v1/requisition/REQ-1').send({ status: 'Issued' })).status).toBe(200);
    });

    test('a department may confirm receipt of its own material', async () => {
        const user = await weak();
        const res = await user.req.put('/api/v1/requisition/REQ-1').send({ departmentAccepted: true, status: 'Completed & Verified' });
        expect(res.status).toBe(200);
    });

    test('a department receipt may not smuggle in a quantity change', async () => {
        const user = await weak();
        const res = await user.req.put('/api/v1/requisition/REQ-1').send({ departmentAccepted: true, qty: 999 });
        expect(res.status).toBe(403);
    });
});

describe('Module-specific rights', () => {
    test('invoices require the accounts right to read and write', async () => {
        const fin = await finance();
        const other = await weak();

        expect((await other.req.get('/api/v1/invoices')).status).toBe(403);
        expect((await other.req.post('/api/v1/invoices').send({ client: 'X', amount: 10 })).status).toBe(403);
        expect((await fin.req.post('/api/v1/invoices').send({ client: 'X', amount: 10 })).status).toBe(201);
        expect((await fin.req.get('/api/v1/invoices')).status).toBe(200);
    });

    test('payroll requires the hr right to read and write', async () => {
        const hrAgent = await hr();
        const other = await weak();

        expect((await other.req.get('/api/v1/hr/employees')).status).toBe(403);
        expect((await other.req.post('/api/v1/hr/employees').send({ name: 'A', base: 100 })).status).toBe(403);
        expect((await hrAgent.req.post('/api/v1/hr/employees').send({ name: 'A', base: 100 })).status).toBe(201);
        expect((await hrAgent.req.get('/api/v1/hr/employees')).status).toBe(200);
    });

    test('CRM reads are open but writes need the crm right', async () => {
        const other = await weak();
        const crmAgent = await crm();

        expect((await other.req.get('/api/v1/crm/leads')).status).toBe(200);
        expect((await other.req.post('/api/v1/crm/leads').send({ name: 'A' })).status).toBe(403);
        expect((await crmAgent.req.post('/api/v1/crm/leads').send({ name: 'A' })).status).toBe(201);
    });

    test('a SUPERADMIN passes every rights check even with no rights array', async () => {
        const admin = await superadmin();
        expect((await admin.req.post('/api/v1/invoices').send({ client: 'X', amount: 1 })).status).toBe(201);
        expect((await admin.req.post('/api/v1/hr/employees').send({ name: 'X', base: 1 })).status).toBe(201);
        expect((await admin.req.post('/api/v1/crm/leads').send({ name: 'X' })).status).toBe(201);
    });
});

describe('Forged and tampered tokens', () => {
    test('a self-signed SUPERADMIN token is rejected', async () => {
        const forged = jwt.sign(
            { sub: 'x', username: 'hacker', role: 'SUPERADMIN', rights: ['gate', 'inventory', 'accounts', 'hr', 'crm'] },
            'not-the-real-secret',
            { expiresIn: '1h' }
        );
        const res = await request(app).get('/api/v1/inventory').set('Authorization', `Bearer ${forged}`);
        expect(res.status).toBe(401);
    });

    test('a validly signed token cannot be edited to add rights', async () => {
        const user = await createUser({ username: 'promoter', password: 'secret123', rights: ['crm'] });
        const token = jwt.sign({ sub: user._id.toString(), username: user.username, role: 'USER', rights: ['crm'] }, TEST_SECRET, { expiresIn: '1h' });

        const [header, payload, signature] = token.split('.');
        const decoded = JSON.parse(Buffer.from(payload, 'base64').toString());
        decoded.rights = ['crm', 'inventory', 'accounts', 'hr'];
        const tampered = [header, Buffer.from(JSON.stringify(decoded)).toString('base64url'), signature].join('.');

        expect((await request(app).post('/api/v1/inventory').set('Authorization', `Bearer ${tampered}`).send({ code: 'A', sku: 'B', category: 'C' })).status).toBe(401);
    });
});