/**
 * 3-Way Match Verification Engine & Automated Supplier Payment Vouchers.
 *
 * Finance can only disburse a corn token's payment when THREE legs match:
 *   1. PO/Rate      - an agreed supplier rate exists (Procurement/Admin)
 *   2. Lab QC       - Sample 1 passed AND no unresolved Sample 2 hold
 *   3. Weighbridge  - tare closed, Final Payable Weight = Gross - Tare - deduction
 *
 * "Approve & Disburse Payment" must POST the expense ledger entry, flip the CV-
 * voucher to Paid, settle the token and bump the supplier balance in ONE
 * atomic transaction - a half-posted ledger must never be possible.
 */
const {
    startTestServer, stopTestServer, clearDatabase, agentWithRights
} = require('./helpers');

let app;
let CornToken;
let RateAgreement;
let Expense;
let Invoice;

beforeAll(async () => {
    app = await startTestServer();
    // eslint-disable-next-line global-require
    CornToken = require('../models/CornToken');
    // eslint-disable-next-line global-require
    RateAgreement = require('../models/RateAgreement');
    // eslint-disable-next-line global-require
    Expense = require('../models/Expense');
    // eslint-disable-next-line global-require
    Invoice = require('../models/Invoice');
});
afterAll(stopTestServer);
beforeEach(clearDatabase);

const QUEUE = '/api/v1/finance/corn-payments';
const approve = (agent, tokenNumber) =>
    agent.post(`${QUEUE}/${encodeURIComponent(tokenNumber)}/approve`).send({});

/** A tare-closed, gate-out token ready for settlement (all legs satisfiable). */
async function seedToken(overrides = {}) {
    return new CornToken(Object.assign({
        tokenNumber: 'TKN-2001',
        vehicleNumber: 'TLB-1234',
        supplierName: 'Fresh Corn Traders',
        status: 'Ready_For_Tare_Weight',
        sample1Lab: { moisture: 13, mold: 1, heated: false, broken: 2, testedBy: 'rehan', testedAt: new Date(), result: 'Passed' },
        sample2Hold: { isHeld: false, resolution: '' },
        weights: {
            grossWeight: 50000, tareWeight: 6000, netWeight: 44000,
            moisturePct: 13, moistureDeductionWeight: 0, finalPayableWeight: 44000
        },
        voucherId: 'CV-2001',
        paymentStatus: 'Pending'
    }, overrides)).save();
}

/** Agreed rate for a supplier: 1200 PKR per Maund (40 kg) by default. */
async function seedRate(supplierName = 'Fresh Corn Traders', extra = {}) {
    return RateAgreement.create(Object.assign({ supplierName, unit: 'Maund', ratePerUnit: 1200, setBy: 'adeel' }, extra));
}

describe('GET /api/v1/finance/corn-payments (Pending Supplier Payments queue)', () => {
    test('shows three green checkmarks and the computed payable for a fully matched token', async () => {
        await seedToken();
        await seedRate();
        const fin = await agentWithRights('fin1', ['accounts']);

        const res = await fin.get(QUEUE);

        expect(res.status).toBe(200);
        expect(res.body.data).toHaveLength(1);
        const row = res.body.data[0];
        expect(row.checks).toMatchObject({ poRate: true, labQc: true, weighbridge: true, allMatched: true, failed: [] });

        // Total Payable = (44000 kg / 40 kg per Maund) x 1200 PKR = 1,320,000.
        expect(row.payment).toMatchObject({ quantity: 1100, unit: 'Maund', ratePerUnit: 1200, amount: 1320000 });
    });

    test('blocks the PO/Rate leg when no rate agreement exists', async () => {
        await seedToken({ tokenNumber: 'TKN-2002', voucherId: 'CV-2002', supplierName: 'No Rate Trader' });
        const fin = await agentWithRights('fin2', ['accounts']);

        const res = await fin.get(QUEUE);
        const row = res.body.data[0];

        expect(row.checks.poRate).toBe(false);
        expect(row.checks.allMatched).toBe(false);
        expect(row.checks.failed).toContain('PO/Rate');
        expect(row.payment).toBeNull();
    });

    test('blocks the Lab QC leg when Sample 1 was rejected', async () => {
        await seedToken({
            sample1Lab: { moisture: 19, mold: 9, heated: true, broken: 11, testedBy: 'rehan', testedAt: new Date(), result: 'Rejected' }
        });
        await seedRate();
        const fin = await agentWithRights('fin3', ['accounts']);

        const res = await fin.get(QUEUE);
        expect(res.body.data[0].checks.labQc).toBe(false);
        expect(res.body.data[0].checks.failed).toContain('Lab QC');
    });

    test('blocks the Lab QC leg while a Sample 2 hold is unresolved', async () => {
        await seedToken({ sample2Hold: { isHeld: true, holdReason: 'black kernels spotted', resolution: '' } });
        await seedRate();
        const fin = await agentWithRights('fin4', ['accounts']);

        const res = await fin.get(QUEUE);
        expect(res.body.data[0].checks.labQc).toBe(false);
        expect(res.body.data[0].checks.failed).toContain('Lab QC');
    });

    test('blocks the Weighbridge leg until the Final Payable Weight is computed', async () => {
        // A tare-closed token still owes the weighbridge engine its moisture
        // deduction pass: net is known, Final Payable is not -> Weighbridge red.
        await seedToken({
            weights: { grossWeight: 50000, tareWeight: 6000, netWeight: 44000, moisturePct: null, moistureDeductionWeight: null, finalPayableWeight: null }
        });
        await seedRate();
        const fin = await agentWithRights('fin5', ['accounts']);

        const res = await fin.get(QUEUE);
        const row = res.body.data[0];
        expect(row.checks.weighbridge).toBe(false);
        expect(row.checks.failed).toContain('Weighbridge');
        expect(row.payment).toBeNull();
    });

    test('excludes tokens that were never tare-closed from the queue', async () => {
        await seedToken({ tokenNumber: 'TKN-2002', status: 'Sample1_Pending_Lab', weights: {} });
        const fin = await agentWithRights('fin6', ['accounts']);

        const res = await fin.get(QUEUE);
        expect(res.body.data).toHaveLength(0);
    });
});

describe('POST /api/v1/finance/corn-payments/:tokenNumber/approve', () => {
    test('disburses: expense ledger entry + voucher Paid + token Paid + supplier balance, all at once', async () => {
        await seedToken();
        await seedRate();
        // The CV- voucher itself is created by the tare-weight step in production.
        await new Invoice({ id: 'CV-2001', client: 'Fresh Corn Traders', amount: 0, desc: 'Corn payment voucher', status: 'Pending', source: 'corn-token', sourceId: 'TKN-2001' }).save();
        const fin = await agentWithRights('finPay', ['accounts']);

        const res = await approve(fin, 'TKN-2001');

        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
            tokenNumber: 'TKN-2001',
            paymentStatus: 'Paid',
            paidAmount: 1320000,
            expenseId: expect.stringMatching(/^EXP-\d+$/),
            voucherId: 'CV-2001'
        });

        // Every leg of the atomic posting must be visible in the database.
        const expense = await Expense.findOne({ id: res.body.expenseId });
        expect(expense).not.toBeNull();
        expect(expense.amount).toBe(1320000);

        const voucher = await Invoice.findOne({ id: 'CV-2001' });
        expect(voucher.status).toBe('Paid');
        expect(voucher.amount).toBe(1320000);

        const token = await CornToken.findOne({ tokenNumber: 'TKN-2001' });
        expect(token.paymentStatus).toBe('Paid');
        expect(token.paidAmount).toBe(1320000);
        expect(token.paidBy).toBe('finPay');
        expect(token.expenseId).toBe(res.body.expenseId);

        const agreement = await RateAgreement.findOne({ supplierName: 'Fresh Corn Traders' });
        expect(agreement.totalPaidAmount).toBe(1320000);
        expect(agreement.paymentCount).toBe(1);
    });

    test('refuses a second disbursement of the same token', async () => {
        await seedToken();
        await seedRate();
        const fin = await agentWithRights('finDup', ['accounts']);

        expect((await approve(fin, 'TKN-2001')).status).toBe(200);
        const second = await approve(fin, 'TKN-2001');
        expect(second.status).toBe(409);

        // The supplier balance must not have been double-counted.
        const agreement = await RateAgreement.findOne({ supplierName: 'Fresh Corn Traders' });
        expect(agreement.paymentCount).toBe(1);
        expect((await Expense.countDocuments())).toBe(1);
    });

    test('refuses to pay a token whose 3-way match has a red leg', async () => {
        await seedToken({ sample1Lab: { moisture: 20, mold: 3, heated: false, broken: 4, testedBy: 'rehan', testedAt: new Date(), result: 'Rejected' } });
        await seedRate();
        const fin = await agentWithRights('finQc', ['accounts']);

        const res = await approve(fin, 'TKN-2001');
        expect(res.status).toBe(409);
        expect(res.body.message).toContain('Lab QC');
        expect(await Expense.countDocuments()).toBe(0);
    });

    test('refuses to pay a token with no supplier rate agreement at all', async () => {
        await seedToken();
        const fin = await agentWithRights('finNoRate', ['accounts']);

        const res = await approve(fin, 'TKN-2001');
        expect(res.status).toBe(409);
        expect(res.body.message).toContain('PO/Rate');
        expect(await Expense.countDocuments()).toBe(0);
    });

    test('queue drops the token after disbursement and the supplier due falls to zero', async () => {
        await seedToken();
        await seedRate();
        const fin = await agentWithRights('finFlow', ['accounts']);

        expect((await approve(fin, 'TKN-2001')).status).toBe(200);

        const queue = await fin.get(QUEUE);
        expect(queue.body.data).toHaveLength(0);
        expect(queue.body.balances['Fresh Corn Traders']).toMatchObject({
            due: 0,
            totalPaid: 1320000,
            payments: 1,
            setBy: 'adeel'
        });
    });
});
