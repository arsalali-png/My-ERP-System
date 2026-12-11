/**
 * CRUD behaviour for every collection: happy paths, validation, the REST
 * aliases the front-end uses, and multi-tenant scoping.
 */
const request = require('supertest');

const {
    startTestServer, stopTestServer, clearDatabase, agentWithRights, seedInventoryItem
} = require('./helpers');

let app;

beforeAll(async () => { app = await startTestServer(); });
afterAll(stopTestServer);
beforeEach(clearDatabase);

const store = () => agentWithRights('storegate', ['gate', 'inventory'], { company: 'Acme Ltd' });
const admin = () => agentWithRights('root', [], { role: 'SUPERADMIN' });

describe('Companies and departments', () => {
    test('creates, lists and rejects duplicates and blanks', async () => {
        const a = await admin();

        expect((await a.req.post('/api/v1/companies').send({ name: 'Acme Ltd' })).status).toBe(201);
        expect((await a.req.post('/api/v1/companies').send({ name: 'Acme Ltd' })).status).toBe(409);
        expect((await a.req.post('/api/v1/companies').send({ name: '   ' })).status).toBe(400);

        const list = await a.req.get('/api/v1/companies');
        expect(list.status).toBe(200);
        expect(Array.isArray(list.body.data)).toBe(true);
        expect(list.body.data[0]).toHaveProperty('name', 'Acme Ltd');
    });

    test('departments follow the same rules', async () => {
        const a = await admin();
        expect((await a.req.post('/api/v1/departments').send({ name: 'Warehouse' })).status).toBe(201);
        expect((await a.req.post('/api/v1/departments').send({ name: 'Warehouse' })).status).toBe(409);
    });
});

describe('Users', () => {
    test('creates a user whose password is hashed and usable for sign-in', async () => {
        const a = await admin();

        const created = await a.req.post('/api/v1/users').send({
            username: 'newworker', password: 'hunter2', company: 'Acme Ltd', dept: 'IT', role: 'USER', rights: ['gate']
        });
        expect(created.status).toBe(201);
        expect(created.body.password).toBeUndefined();

        const login = await request(app).post('/api/v1/auth/login').send({ username: 'newworker', password: 'hunter2' });
        expect(login.status).toBe(200);
    });

    test('accepts the legacy `pass` field the front-end still sends', async () => {
        const a = await admin();
        const res = await a.req.post('/api/v1/users').send({ username: 'legacy', pass: 'legacy-pass', rights: [] });
        expect(res.status).toBe(201);
        expect((await request(app).post('/api/v1/auth/login').send({ username: 'legacy', password: 'legacy-pass' })).status).toBe(200);
    });

    test('rejects duplicates, blanks and unknown roles', async () => {
        const a = await admin();
        await a.req.post('/api/v1/users').send({ username: 'taken', password: 'x' });

        expect((await a.req.post('/api/v1/users').send({ username: 'taken', password: 'x' })).status).toBe(409);
        expect((await a.req.post('/api/v1/users').send({ username: 'nopass' })).status).toBe(400);
        // role is coerced to USER unless it is exactly SUPERADMIN
        const coerced = await a.req.post('/api/v1/users').send({ username: 'coerced', password: 'x', role: 'ROOT' });
        expect(coerced.body.role).toBe('USER');
    });

    test('never lists password hashes', async () => {
        const a = await admin();
        await a.req.post('/api/v1/users').send({ username: 'listed', password: 'secret123' });
        const res = await a.req.get('/api/v1/users');
        expect(JSON.stringify(res.body)).not.toContain('$2b$');
    });

    test('deletes by username', async () => {
        const a = await admin();
        await a.req.post('/api/v1/users').send({ username: 'temp', password: 'x' });
        expect((await a.req.delete('/api/v1/users/temp')).status).toBe(200);
        expect((await a.req.delete('/api/v1/users/temp')).status).toBe(404);
    });
});

describe('Inventory', () => {
    test('create, read, update and delete by item code', async () => {
        const s = await store();

        const created = await s.req.post('/api/v1/inventory').send({
            code: 'A-100', sku: 'Hex Bolt', category: 'Spare Parts', rack: 'Rack B-1', qty: 500, minQty: 50, price: 12.5
        });
        expect(created.status).toBe(201);

        expect((await s.req.get('/api/v1/inventory')).body.data).toHaveLength(1);

        const updated = await s.req.put('/api/v1/inventory/A-100').send({ qty: 480, sku: 'Hex Bolt M8' });
        expect(updated.status).toBe(200);
        expect(updated.body).toMatchObject({ qty: 480, sku: 'Hex Bolt M8' });

        expect((await s.req.delete('/api/v1/inventory/A-100')).status).toBe(200);
        expect((await s.req.get('/api/v1/inventory')).body.data).toHaveLength(0);
    });

    test('rejects a duplicate code, negative quantity and a missing name', async () => {
        const s = await store();
        await s.req.post('/api/v1/inventory').send({ code: 'A-100', sku: 'Bolt', category: 'Spare Parts' });

        expect((await s.req.post('/api/v1/inventory').send({ code: 'A-100', sku: 'Other', category: 'Spare Parts' })).status).toBe(409);
        expect((await s.req.post('/api/v1/inventory').send({ code: 'A-200', sku: 'Bolt', category: 'Spare Parts', qty: -5 })).status).toBe(400);
        expect((await s.req.post('/api/v1/inventory').send({ code: 'A-300', category: 'Spare Parts' })).status).toBe(400);
    });

    test('the item code cannot be rewritten by a PUT (it is the address)', async () => {
        const s = await store();
        await s.req.post('/api/v1/inventory').send({ code: 'A-100', sku: 'Bolt', category: 'Spare Parts' });

        const res = await s.req.put('/api/v1/inventory/A-100').send({ code: 'HIJACK', qty: 5 });
        expect(res.body.code).toBe('A-100');
        expect(res.body.qty).toBe(5);
    });

    test('ignores attempts to inject _id or __v', async () => {
        const s = await store();
        await s.req.post('/api/v1/inventory').send({ code: 'A-100', sku: 'Bolt', category: 'Spare Parts' });

        const res = await s.req.put('/api/v1/inventory/A-100').send({ qty: 7, _id: 'deadbeef', __v: 99 });
        expect(res.body.qty).toBe(7);
        expect(res.body.__v).not.toBe(99);
    });

    test('supports a free-text search', async () => {
        const s = await store();
        await s.req.post('/api/v1/inventory').send({ code: 'A-100', sku: 'Hex Bolt', category: 'Spare Parts' });
        await s.req.post('/api/v1/inventory').send({ code: 'B-200', sku: 'Cement', category: 'Raw Material' });

        const res = await s.req.get('/api/v1/inventory').query({ q: 'Hex' });
        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        expect(res.body.data[0].sku).toBe('Hex Bolt');
    });
});

describe('Gate passes', () => {
    test('raises an inward pass and lists it under both paths', async () => {
        const s = await store();
        const created = await s.req.post('/api/v1/gate/inward').send({
            id: 'GIN-1', supplier: 'Acme Supplies', itemName: 'Cement', destination: 'Main Store', qty: 100, price: 1100
        });
        expect(created.status).toBe(201);

        expect((await s.req.get('/api/v1/gate/inward')).body.data).toHaveLength(1);
        expect((await s.req.get('/api/v1/gate-entries')).body.data).toHaveLength(1);   // front-end alias
    });

    test('generates a pass id when the client does not send one', async () => {
        const s = await store();
        const res = await s.req.post('/api/v1/gate/inward').send({ supplier: 'S', qty: 1 });
        expect(res.body.id).toMatch(/^GIN-/);
    });

    test('refuses a duplicate pass id', async () => {
        const s = await store();
        await s.req.post('/api/v1/gate/inward').send({ id: 'GIN-1', qty: 1 });
        expect((await s.req.post('/api/v1/gate/inward').send({ id: 'GIN-1', qty: 1 })).status).toBe(409);
    });

    test('a department acknowledgment does not need store rights', async () => {
        const s = await store();
        await s.req.post('/api/v1/gate/inward').send({ id: 'GIN-2', itemName: 'Cement', destination: 'Lab', qty: 5 });

        const res = await s.req.put('/api/v1/gate-entries/GIN-2').send({ status: 'Accepted by Lab' });
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('Accepted by Lab');
    });

    test('outward passes are listed under both paths', async () => {
        const s = await store();
        await s.req.post('/api/v1/gate/outward').send({ id: 'GOUT-1', receiverName: 'R', qty: 3, isReturnable: true });

        expect((await s.req.get('/api/v1/gate/outward')).body.data).toHaveLength(1);
        expect((await s.req.get('/api/v1/gate-outward')).body.data).toHaveLength(1);

        const returned = await s.req.put('/api/v1/gate-outward/GOUT-1').send({ status: 'Returned & Verified', returnedTimestamp: 'now' });
        expect(returned.body.status).toBe('Returned & Verified');
    });
});

describe('Requisitions, invoices, CRM and HR', () => {
    test('requisitions are created, issued and confirmed', async () => {
        const s = await store();
        await s.req.post('/api/v1/requisition').send({ id: 'REQ-1', itemCode: 'A-100', itemName: 'Bolt', qty: 5 });
        expect((await s.req.get('/api/v1/requisitions')).body.data).toHaveLength(1);   // front-end alias

        const issued = await s.req.put('/api/v1/requisition/REQ-1').send({ status: 'Issued' });
        expect(issued.body.status).toBe('Issued');
        expect(issued.body.issuedBy).toBe('storegate');
    });

    test('invoices enforce a non-negative amount and a valid status', async () => {
        const fin = await agentWithRights('fin', ['accounts']);
        expect((await fin.req.post('/api/v1/invoices').send({ client: 'A', amount: -1 })).status).toBe(400);
        expect((await fin.req.post('/api/v1/invoices').send({ client: 'A', amount: 10, status: 'Bogus' })).status).toBe(400);
        expect((await fin.req.post('/api/v1/invoices').send({ client: 'A', amount: 10, status: 'Pending' })).status).toBe(201);
    });

    test('CRM leads reject a malformed id on update', async () => {
        const crm = await agentWithRights('crmr', ['crm']);
        const lead = await crm.req.post('/api/v1/crm/leads').send({ name: 'Sana', email: 's@x.com' });
        expect((await crm.req.put(`/api/v1/crm/leads/${lead.body._id}`).send({ stage: 'Won' })).status).toBe(200);
        expect((await crm.req.put('/api/v1/crm/leads/not-an-id').send({ stage: 'Won' })).status).toBe(400);
    });

    test('HR rejects a negative salary', async () => {
        const hrAgent = await agentWithRights('hrp', ['hr']);
        expect((await hrAgent.req.post('/api/v1/hr/employees').send({ name: 'A', base: -1 })).status).toBe(400);
        expect((await hrAgent.req.post('/api/v1/hr/employees').send({ name: 'A', base: 1000, tax: 100, net: 900 })).status).toBe(201);
    });
});

describe('Multi-tenant scoping', () => {
    test('a SUPERADMIN sees every company, a normal user only its own', async () => {
        const acme = await agentWithRights('acme', ['inventory'], { company: 'Acme Ltd' });
        const other = await agentWithRights('other', ['inventory'], { company: 'Other Co' });
        const root = await admin();

        await acme.req.post('/api/v1/inventory').send({ code: 'AC-1', sku: 'Acme Widget', category: 'Spare Parts' });
        await other.req.post('/api/v1/inventory').send({ code: 'OT-1', sku: 'Other Widget', category: 'Spare Parts' });

        expect((await acme.req.get('/api/v1/inventory')).body.data.map((i) => i.code)).toEqual(['AC-1']);
        expect((await other.req.get('/api/v1/inventory')).body.data.map((i) => i.code)).toEqual(['OT-1']);
        expect((await root.req.get('/api/v1/inventory')).body.data).toHaveLength(2);
    });

    test('a record created by a normal user is stamped with their company', async () => {
        const acme = await agentWithRights('acme', ['inventory'], { company: 'Acme Ltd' });
        const created = await acme.req.post('/api/v1/inventory').send({ code: 'AC-1', sku: 'Widget', category: 'Spare Parts' });
        expect(created.body.company).toBe('Acme Ltd');
    });

    test('unassigned legacy records stay visible to everyone', async () => {
        await seedInventoryItem({ code: 'LEGACY', sku: 'Legacy', company: null });
        const acme = await agentWithRights('acme', ['inventory'], { company: 'Acme Ltd' });
        expect((await acme.req.get('/api/v1/inventory')).body.data).toHaveLength(1);
    });

    test('only a SUPERADMIN may move a record to another company', async () => {
        const acme = await agentWithRights('acme', ['inventory'], { company: 'Acme Ltd' });
        const root = await admin();

        await acme.req.post('/api/v1/inventory').send({ code: 'AC-1', sku: 'Widget', category: 'Spare Parts' });

        await acme.req.put('/api/v1/inventory/AC-1').send({ company: 'Other Co' });
        expect((await acme.req.get('/api/v1/inventory')).body.data[0].company).toBe('Acme Ltd');

        await root.req.put('/api/v1/inventory/AC-1').send({ company: 'Other Co' });
        expect((await root.req.get('/api/v1/inventory')).body.data[0].company).toBe('Other Co');
    });
});

describe('System behaviour', () => {
    test('every route the front-end calls exists (no 404s)', async () => {
        const root = await admin();
        const endpoints = [
            '/api/v1/companies', '/api/v1/departments', '/api/v1/users', '/api/v1/inventory',
            '/api/v1/gate-entries', '/api/v1/gate-outward', '/api/v1/requisitions',
            '/api/v1/invoices', '/api/v1/crm/leads', '/api/v1/hr/employees'
        ];
        for (const endpoint of endpoints) {
            // eslint-disable-next-line no-await-in-loop
            const res = await root.req.get(endpoint);
            expect(res.status).not.toBe(404);
        }
    });

    test('health reports the database connection', async () => {
        const res = await request(app).get('/api/v1/health');
        expect(res.status).toBe(200);
        expect(res.body.database).toBe('connected');
    });

    test('an unknown API path returns a JSON 404', async () => {
        const res = await request(app).get('/api/v1/does-not-exist');
        expect(res.status).toBe(404);
        expect(res.body.message).toMatch(/No API route/);
    });
});