import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/finance';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['payables','receivables','vouchers','payroll','costing']) {
        const el = document.getElementById('fPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('fTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'payables') renderPayables();
    if (sub === 'receivables') renderReceivables();
    if (sub === 'vouchers') renderVouchers();
    if (sub === 'payroll') renderPayroll();
    loadKPI();
}

export async function renderFinanceCenter() { switchTab('payables'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/finance-summary', 'GET');
        if ($('kpiBankBal')) $('kpiBankBal').textContent = kpi.bankAndCashBalance || 0;
        if ($('kpiPayables')) $('kpiPayables').textContent = kpi.totalSupplierPayables || 0;
        if ($('kpiReceiv')) $('kpiReceiv').textContent = kpi.totalCustomerReceivables || 0;
        if ($('kpiMtd')) $('kpiMtd').textContent = kpi.mtdNetCashflow || 0;
    } catch (e) { console.warn(e); }
}

async function renderPayables() {
    try {
        const payload = await apiCall(BASE + '/pending-payables', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('fPayablesTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(r => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${r.id}</td><td>${r.client}</td><td>${r.amount}</td><td>${r.status}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderReceivables() {
    try {
        const payload = await apiCall(BASE + '/sales-summary', 'GET'); // not customers; fetch customers via sales
    } catch (e) {}
    try {
        const custPayload = await apiCall(API_CONFIG.BASE_URL + '/sales/customers', 'GET');
        const rows = extractCollectionPayload(custPayload);
        const tbody = $('fReceivablesTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${c.customerCode || c.id}</td><td>${c.companyName || c.name}</td><td>${c.currentReceivablePKR || 0}</td><td>${c.status || ''}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
    renderExportRealization();
}

async function renderExportRealization() {
    const tbody = $('fExportRealizationTable');
    if (!tbody) return;
    try {
        const payload = await apiCall(API_CONFIG.BASE_URL + '/export/shipments', 'GET');
        const rows = extractCollectionPayload(payload).filter(s => s.status === 'Customs_GD_Cleared_Gate_Out' || s.status === 'Realized_In_Bank');
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:14px;">No export realizations.</td></tr>';
        rows.forEach(s => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${s.piNumber || ''}</td><td>${s.buyerName || ''}</td><td>${s.currency || ''}</td><td>${s.totalAmountFX || 0}</td><td>PKR ${s.totalAmountPKR || 0}</td><td>${s.status || ''}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderVouchers() {
    try {
        const payload = await apiCall(BASE + '/vouchers', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('fVoucherTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(v => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${v.voucherNumber}</td><td>${v.voucherType}</td><td>${v.partyName}</td><td>${v.amountPKR}</td><td>${v.status}</td><td>
                ${v.status === 'Pending_CFO_Approval' ? `<button onclick="finCtl.approveVoucher('${v.voucherNumber}')">Approve</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderPayroll() {
    try {
        const payload = await apiCall(BASE + '/payroll-queue', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('fPayrollTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(p => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${p.id || p.payrollId}</td><td>${p.period}</td><td>${p.netPayableSalary || p.totalNet}</td><td>${p.status}</td><td>
                <button onclick="finCtl.disbursePayroll('${p.id || p.payrollId}', ${p.netPayableSalary || p.totalNet})">Disburse</button>
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function createVoucher(e) {
    e.preventDefault();
    const payload = {
        voucherType: $('fVType').value,
        partyType: $('fPartyType').value,
        partyId: $('fPartyId').value.trim(),
        partyName: $('fPartyName').value.trim(),
        debitAccount: $('fDebit').value.trim(),
        creditAccount: $('fCredit').value.trim(),
        amountPKR: Number($('fAmount').value)
    };
    try {
        await apiCall(BASE + '/vouchers', 'POST', payload);
        await renderVouchers();
    } catch (err) { alert(err.message); }
}

export async function approveVoucher(id) {
    try {
        await apiCall(BASE + '/vouchers/' + encodeURIComponent(id) + '/approve', 'PUT', {});
        await renderVouchers();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function disbursePayroll(id, net) {
    try {
        await apiCall(BASE + '/payroll-disburse', 'POST', { payrollId: id, netAmount: net });
        await renderPayroll();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function loadCosting(e) {
    e.preventDefault();
    try {
        const res = await apiCall(BASE + '/batch-costing?batchNumber=' + encodeURIComponent($('fBatchNo').value.trim()), 'GET');
        const el = $('fCostingResult');
        if (el) el.innerHTML = `<pre>${JSON.stringify(res, null, 2)}</pre>`;
    } catch (err) { alert(err.message); }
}