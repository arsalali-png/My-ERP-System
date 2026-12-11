/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/accountsController.js
 * --------------------------------------------------------------------------
 * Owns the "Finance & Accounts" module (view #6 in index.html):
 *
 *   - Manual invoice creation               POST /api/v1/invoices
 *   - Settling an invoice                   PUT  /api/v1/invoices/:id
 *   - The invoices table + the "pending
 *     payment alerts" to-do list, whose
 *     rows are auto-invoices created inside
 *     OTHER departments' transactions
 *     (store acceptances, payroll, CRM wins).
 *
 * Every mutation emits INVOICES_CHANGED so the app shell refreshes this view
 * and the notification bell - that also covers invoices pushed into the store
 * by gateController / crmController / hrController.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, recordUrl, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { emit, EVENTS } from '../events.js';

/** POST /api/v1/invoices (raised by hand in the Accounts module). */
export async function addInvoice(e) {
    e.preventDefault();
    let invoiceObj = {
        id: 'INV-' + Math.floor(1000 + Math.random() * 9000),
        client: document.getElementById('invClient').value,
        amount: document.getElementById('invAmount').value,
        desc: document.getElementById('invDesc').value,
        status: 'Pending',
        source: 'manual'
    };

    try {
        const created = await apiCall(API_ENDPOINTS.invoices, 'POST', invoiceObj);
        store.push('invoices', created && typeof created === 'object' ? created : invoiceObj);

        emit(EVENTS.INVOICES_CHANGED, { id: invoiceObj.id });
    } catch (error) {
        notifyApiFailure(`Saving invoice [${invoiceObj.id}]`, error);
    }
}

/** Badge colour per invoice provenance - Finance must see WHY money is owed. */
function invoiceSourceBadge(invoice) {
    const source = invoice.source || 'manual';
    const map = {
        'gate-inward':  { label: 'Store Inward',  cls: 'badge-orange' },
        'crm-deal':     { label: 'CRM Sales',     cls: 'badge-blue' },
        'payroll':      { label: 'HR Payroll',    cls: 'badge-purple' },
        'procurement':  { label: 'Procurement',   cls: 'badge-indigo' },
        'qc':           { label: 'QC Passed',     cls: 'badge-teal' },
        'manual':       { label: 'Manual',        cls: 'badge-tag' }
    };
    const meta = map[source] || map.manual;
    return `<span class="badge-tag ${meta.cls}" title="Automatically generated: ${source}">${meta.label}</span>`;
}

export function renderAccounts() {
    let tbody = document.getElementById('accountsTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';
    store.get('invoices').forEach(i => {
        const paid = i.status === 'Paid';
        tbody.innerHTML += `<tr>
            <td><strong>${i.id}</strong></td>
            <td>${i.client}</td>
            <td>${i.desc}</td>
            <td>PKR ${i.amount}</td>
            <td>${invoiceSourceBadge(i)}</td>
            <td><span class="badge-tag ${paid ? 'badge-green' : 'badge-red'}">${i.status}</span></td>
            <td style="text-align:center;">${!paid ? `<button onclick="markInvoicePaid('${i.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;"><i class="fa-solid fa-money-bill-wave"></i> Mark Paid</button>` : '<i class="fa-solid fa-circle-check" style="color:#16a34a;"></i>'}</td>
        </tr>`;
    });
    renderFinanceAlerts();
}

/**
 * PUT /api/v1/invoices/:id - settle an invoice (pending supplier payment,
 * salary voucher or CRM receivable). Only the accounts right-holder gets here
 * (the view itself is already accounts-gated).
 */
export async function markInvoicePaid(invoiceId) {
    let invoice = store.findWhere('invoices', i => i.id === invoiceId);
    if (!invoice) return;

    try {
        const updated = await apiCall(
            recordUrl(API_ENDPOINTS.invoices, 'invoices', invoice),
            'PUT',
            Object.assign({}, invoice, { status: 'Paid' })
        );
        if (updated && updated.id) store.replaceWhere('invoices', i => i === invoice, updated);
        else store.patchWhere('invoices', i => i === invoice, { status: 'Paid' });

        emit(EVENTS.INVOICES_CHANGED, { id: invoiceId, status: 'Paid' });
    } catch (error) {
        notifyApiFailure(`Marking invoice [${invoiceId}] as paid`, error);
    }
}

/**
 * PENDING PAYMENT ALERTS - the Finance dashboard's live to-do list.
 * Rows are the automatic invoices other departments created inside their own
 * transactions (Store acceptances, HR payroll, CRM close-won). The data is the
 * same cache; filtering it here costs nothing and keeps the alert instant.
 */
function renderFinanceAlerts() {
    const tbody = document.getElementById('financeAlertTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const pending = store.get('invoices').filter(i =>
        i.source && i.source !== 'manual' && i.status !== 'Paid' && i.status !== 'Cancelled'
    );

    if (!pending.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#64748b; padding:14px;">
            <i class="fa-solid fa-mug-hot"></i> No pending auto-generated payments. Store, HR and CRM flows are fully settled.
        </td></tr>`;
        return;
    }

    const originMap = {
        'gate-inward': 'Store accepted a delivery',
        'payroll': 'HR processed payroll',
        'crm-deal': 'CRM closed a deal',
        'procurement': 'Procurement received a Purchase Order',
        'qc': 'QC passed a gate delivery into the store'
    };

    pending.forEach(i => {
        tbody.innerHTML += `<tr style="background:#fffbeb;">
            <td><strong>${i.id}</strong></td>
            <td><i class="fa-solid fa-bell" style="color:#d97706;"></i> ${originMap[i.source] || i.source}</td>
            <td>${i.client}</td>
            <td>PKR ${i.amount}</td>
            <td>${i.sourceId ? `<span class="badge-tag badge-orange">${i.sourceId}</span>` : '-'}</td>
            <td style="text-align:center;"><button onclick="markInvoicePaid('${i.id}')" class="btn-primary" style="padding:4px 10px; font-size:11px;">Pay Now</button></td>
        </tr>`;
    });
}
