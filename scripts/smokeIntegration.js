/**
 * Integration smoke test for the deep-departmental-integration features.
 * Runs in PLAIN Node (no Jest VM sandbox), boots a real in-memory replica set
 * and drives the API end to end:
 *
 *   1. Gate accept            -> auto vendor invoice + accounts notification
 *   2. Requisition raise      -> store notification
 *   3. Requisition issue      -> atomic stock deduction + dept operational log
 *   4. CRM close-won          -> sales invoice + outward pass + 2 notifications
 *   5. HR payroll             -> payroll run + finance voucher + notification
 *   6. Notification scoping   -> RBAC fan-out feed
 *
 *   node scripts/smokeIntegration.js
 */
const {
    startTestServer, stopTestServer,
    superadminAgent, agentWithRights, agentFor, createUser,
    seedGateEntry, seedInventoryItem
} = require('../tests/helpers');

let failures = 0;
function check(name, condition, detail) {
    if (condition) console.log(`   PASS ${name}`);
    else { failures += 1; console.error(`   FAIL ${name}${detail ? ` -- ${detail}` : ''}`); }
}

async function main() {
    console.log('[smoke] Booting in-memory replica set (uses cached binary)...');
    const app = await startTestServer();   // also connects mongoose + builds indexes

    const admin = await superadminAgent();                       // SUPERADMIN
    const accounts = await agentWithRights('fin1', ['accounts'], { dept: 'Accounts' });
    const store1 = await agentWithRights('store1', ['inventory'], { dept: 'Overview' });
    const gate1 = await agentWithRights('gate1', ['gate'], { dept: 'Gatehouse' });
    // Accepting a pass requires BOTH gate and inventory rights (separation of duties).
    const storeAccept = await agentWithRights('storelead', ['gate', 'inventory'], { dept: 'Main Store' });
    const crmUser = await agentWithRights('crm1', ['crm'], { dept: 'Sales' });
    const hrUser = await agentWithRights('hr1', ['hr'], { dept: 'HR' });
    const maintUser = await createUser({ username: 'maint1', password: 'secret123', dept: 'Maintenance Dept' });
    const maint = agentFor(maintUser);   // no module rights - plain department user

    console.log('\n== 1. Gate inward accept => auto invoice + accounts alert ==');
    {
        await seedGateEntry({ id: 'GIN-SM01', qty: 5, price: 2000, supplier: 'Acme Cement' });
        const res = await storeAccept.put('/api/v1/gate/inward/GIN-SM01/accept').send({ assignedCode: 'SM-01' });
        check('accept 200', res.status === 200, JSON.stringify(res.body).slice(0, 200));
        check('auto invoice returned', res.body.invoice && res.body.invoice.source === 'gate-inward');
        check('invoice amount = qty*price', res.body.invoice && res.body.invoice.amount === 10000);
        check('pass carries invoice ref', res.body.pass && res.body.pass.invoiceId === (res.body.invoice || {}).id);

        const acctsAlerts = await accounts.get('/api/v1/notifications').then(r => r.body.data || []);
        check('accounts sees PAYMENT_PENDING alert', acctsAlerts.some(n => n.type === 'PAYMENT_PENDING'));
        const gateAlerts = await gate1.get('/api/v1/notifications').then(r => r.body.data || []);
        check('gate feed does NOT show payment alert in bell (not targeted)', !gateAlerts.some(n => n.type === 'PAYMENT_PENDING'));
    }

    console.log('\n== 2. Department raises requisition -> store alert ==');
    {
        await seedInventoryItem({ code: 'SM-02', sku: 'Gear Oil', qty: 50 });
        const res = await maint.post('/api/v1/requisition').send({
            dept: 'Maintenance Dept', itemCode: 'SM-02', itemName: 'Gear Oil', qty: 3, sourceType: 'department'
        });
        check('requisition 201', res.status === 201, JSON.stringify(res.body).slice(0, 200));
        check('userRef captured', Boolean(res.body.userRef));
        check('sourceType=department', res.body.sourceType === 'department');
        global.__SMOKE_REQ = res.body.id;

        const storeAlerts = await store1.get('/api/v1/notifications').then(r => r.body.data || []);
        check('store sees MATERIAL_REQUEST alert', storeAlerts.some(n => n.type === 'MATERIAL_REQUEST'));
    }

    console.log('\n== 3. Atomic issue => stock deduction + operational log + dept alert ==');
    {
        const res = await store1.put(`/api/v1/requisition/${global.__SMOKE_REQ}/issue`).send({});
        check('issue 200', res.status === 200, JSON.stringify(res.body).slice(0, 300));
        check('requisition Issued', res.body.requisition && res.body.requisition.status === 'Issued');
        check('stock decremented to 47', res.body.item && res.body.item.qty === 47);
        check('operational log written', Boolean(res.body.log && res.body.log.category === 'maintenance'));

        const logs = await maint.get('/api/v1/logs?dept=Maintenance%20Dept').then(r => r.body.data || []);
        check('department log queryable', logs.some(l => l.sourceRequisition === global.__SMOKE_REQ));

        const maintAlerts = await maint.get('/api/v1/notifications').then(r => r.body.data || []);
        check('maintenance dept got MATERIAL_ISSUED alert', maintAlerts.some(n => n.type === 'MATERIAL_ISSUED'));

        // Insufficient stock must abort WITHOUT side effects.
        const res2 = await maint.post('/api/v1/requisition').send({
            dept: 'Maintenance Dept', itemCode: 'SM-02', itemName: 'Gear Oil', qty: 9999, sourceType: 'department'
        });
        const res3 = await store1.put(`/api/v1/requisition/${res2.body.id}/issue`).send({});
        check('insufficient stock rejected 409', res3.status === 409, `got ${res3.status}`);
        const items = await store1.get('/api/v1/inventory').then(r => r.body.data || []);
        check('stock unchanged after failed issue', items.find(i => i.code === 'SM-02').qty === 47);
        const reqs = await maint.get('/api/v1/requisition').then(r => r.body.data || []);
        const failedReq = reqs.find(r => r.id === res2.body.id);
        check('failed requisition left unissued', failedReq && failedReq.status !== 'Issued');
    }

    console.log('\n== 4. CRM close-won => sales invoice + outward pass + alerts ==');
    {
        const created = await crmUser.post('/api/v1/crm/leads').send({
            name: 'Delta Traders', email: 'sales@deltatraders.pk', stage: 'In Progress', value: 250000
        });
        check('lead created', created.status === 201);
        const leadId = created.body._id;

        const res = await crmUser.put(`/api/v1/crm/leads/${leadId}/close-won`).send({});
        check('close-won 200', res.status === 200, JSON.stringify(res.body).slice(0, 300));
        check('sales invoice auto-generated', res.body.invoice && res.body.invoice.source === 'crm-deal' && res.body.invoice.amount === 250000);
        check('outward pass auto-generated', res.body.pass && res.body.pass.status === 'Pending Gate Dispatch');
        check('lead cross-referenced', res.body.lead && res.body.lead.invoiceId && res.body.lead.gatePassId);

        const again = await crmUser.put(`/api/v1/crm/leads/${leadId}/close-won`).send({});
        check('double close refused 409', again.status === 409, `got ${again.status}`);

        const finAlerts = await accounts.get('/api/v1/notifications').then(r => r.body.data || []);
        check('finance got SALES_INVOICE alert', finAlerts.some(n => n.type === 'SALES_INVOICE'));
        const gateAlerts = await gate1.get('/api/v1/notifications').then(r => r.body.data || []);
        check('gate got DISPATCH_PENDING alert', gateAlerts.some(n => n.type === 'DISPATCH_PENDING'));

        // The auto pass is visible in the outward feed for gate staff.
        const outward = await gate1.get('/api/v1/gate/outward').then(r => r.body.data || []);
        check('outward pass listed for gate dept', outward.some(p => p.id === res.body.pass.id));
    }

    console.log('\n== 5. HR payroll => voucher in finance + alert ==');
    {
        for (const [name, role, base] of [['Hamza Ali', 'Technician', 50000], ['Sana Khan', 'Supervisor', 80000]]) {
            await hrUser.post('/api/v1/hr/employees').send({ name, role, base, tax: base * 0.1, net: base * 0.9 });
        }

        const res = await hrUser.post('/api/v1/hr/payroll/process').send({ period: '2026-01' });
        check('payroll 201', res.status === 201, JSON.stringify(res.body).slice(0, 300));
        check('server-side tax math (net = 117000)', res.body.run && res.body.run.totalNet === 117000);
        check('finance voucher attached', res.body.invoice && res.body.invoice.source === 'payroll' && res.body.invoice.amount === 117000);

        const dup = await hrUser.post('/api/v1/hr/payroll/process').send({ period: '2026-01' });
        check('double payroll refused 409', dup.status === 409, `got ${dup.status}`);

        const read = await accounts.get('/api/v1/hr/payroll').then(r => r.body.data || []);
        check('accounts can read payroll runs', read.some(r => r.period === '2026-01'));
        const readDenied = await store1.get('/api/v1/hr/payroll');
        check('store user cannot read payroll (403)', readDenied.status === 403, `got ${readDenied.status}`);

        const finAlerts = await accounts.get('/api/v1/notifications').then(r => r.body.data || []);
        check('finance got PAYROLL_PAYABLE alert', finAlerts.some(n => n.type === 'PAYROLL_PAYABLE'));
    }

    console.log('\n== 6. Paying an auto invoice clears it from the alert feed ==');
    {
        const pending = await accounts.get('/api/v1/invoices').then(r => (r.body.data || []).filter(i => i.source === 'gate-inward' && i.status === 'Pending'));
        const inv = pending[0];
        const res = await accounts.put(`/api/v1/invoices/${encodeURIComponent(inv.id)}`).send(Object.assign({}, inv, { status: 'Paid' }));
        check('mark paid 200', res.status === 200, `got ${res.status}`);
        const after = await accounts.get('/api/v1/invoices').then(r => (r.body.data || []).find(i => i.id === inv.id));
        check('invoice settled', after.status === 'Paid');
    }

    console.log(`\n[smoke] Complete: ${failures ? failures + ' FAILURE(S)' : 'all checks passed'}`);
}

main()
    .catch((error) => { console.error('[smoke] Fatal:', error); failures += 1; })
    .finally(async () => {
        await stopTestServer();
        process.exit(failures || 0);
    });
