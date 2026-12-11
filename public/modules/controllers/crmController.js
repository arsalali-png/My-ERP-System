/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/crmController.js
 * --------------------------------------------------------------------------
 * Owns the "CRM & Sales Pipeline" module (view #7 in index.html):
 *
 *   - Lead creation            POST /api/v1/invoices ... /crm/leads
 *   - Deal conversion          PUT  /api/v1/crm/leads/:id/close-won
 *
 * CRM -> FINANCE -> GATE INTEGRATION: closing a deal as WON is ONE server
 * transaction that creates the sales invoice, raises the outward delivery
 * gate pass and pushes the alerts, then returns all three records. The client
 * commits them into the store and emits CRM_CHANGED / INVOICES_CHANGED - the
 * app shell refreshes the CRM view, the Accounts view and the bell.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { getCurrentUser, hasRight } from '../auth.js';
import { emit, EVENTS } from '../events.js';

/** POST /api/v1/crm/leads */
export async function addCRMLead(e) {
    e.preventDefault();
    let leadObj = {
        name: document.getElementById('leadName').value,
        email: document.getElementById('leadEmail').value,
        stage: document.getElementById('leadStage').value,
        value: Number(document.getElementById('leadValue').value) || 0   // feeds the auto sales invoice
    };

    try {
        const created = await apiCall(API_ENDPOINTS.crm, 'POST', leadObj);
        store.push('crm', created && typeof created === 'object' ? created : leadObj);

        emit(EVENTS.CRM_CHANGED, { name: leadObj.name });
    } catch (error) {
        notifyApiFailure(`Adding CRM lead "${leadObj.name}"`, error);
    }
}

export function renderCRM() {
    let tbody = document.getElementById('crmTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';
    store.get('crm').filter(Boolean).forEach(l => {
        const stageBadge = l.stage === 'Closed Won' ? 'badge-green' : (l.stage === 'In Progress' ? 'badge-orange' : 'badge-blue');
        const isClosed = l.stage === 'Closed Won' || Boolean(l.invoiceId);

        // The closed-won pipeline button - the ONLY manual entry point into the
        // CRM -> Finance -> Gate integration (everything it does is atomic on
        // the server: PUT /api/v1/crm/leads/:id/close-won).
        const leadLink = (l._id || l.id) && !isClosed && hasRight('crm')
            ? `<button onclick="closeCRMDeal('${l._id || l.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;" title="Generate sales invoice + delivery gate pass">
                   <i class="fa-solid fa-trophy"></i> Close Won
               </button>` : '';

        tbody.innerHTML += `<tr>
            <td><strong>${l.name}</strong></td>
            <td>${l.email}</td>
            <td><span class="badge-tag ${stageBadge}">${l.stage}</span></td>
            <td>${l.value ? 'PKR ' + l.value : '-'}</td>
            <td>${l.invoiceId ? `<a class="badge-link" href="#" onclick="switchTab('accounts'); return false;"><i class="fa-solid fa-file-invoice-dollar"></i> ${l.invoiceId}</a>` : '<span style="color:#94a3b8;">-</span>'}</td>
            <td>${l.gatePassId ? `<a class="badge-link" href="#" onclick="switchTab('gate'); return false;"><i class="fa-solid fa-truck-arrow-left"></i> ${l.gatePassId}</a>` : '<span style="color:#94a3b8;">-</span>'}</td>
            <td style="text-align:center;">${leadLink || (l.closedAt ? `<small style="color:#16a34a;"><i class="fa-solid fa-check-double"></i> Closed</small>` : '')}</td>
        </tr>`;
    });
}

/*
 * CRM -> FINANCE -> GATE. One call; the server transaction creates the sales
 * invoice, raises the outward delivery pass and pushes the alerts, then
 * returns all three records.
 */
export async function closeCRMDeal(leadObjectId) {
    let lead = store.findWhere('crm', l => String(l._id || l.id) === String(leadObjectId));
    if (!lead) return;

    if (!confirm(`Close "${lead.name}" as WON?\n\nThis will automatically generate:\n  1. Sales invoice${lead.value ? ` of PKR ${lead.value}` : ''} in Finance & Accounts\n  2. Outward gate pass for product delivery\n`)) return;

    try {
        const outcome = await apiCall(
            `${API_ENDPOINTS.crm}/${encodeURIComponent(leadObjectId)}/close-won`,
            'PUT',
            {}
        );

        if (outcome && outcome.lead) {
            store.patchWhere('crm', l => l === lead, outcome.lead);
        }
        if (outcome && outcome.invoice) {
            const alreadyThere = store.findWhere('invoices', i => i.id === outcome.invoice.id);
            if (!alreadyThere) store.push('invoices', outcome.invoice);
        }

        // CRM view refresh + Finance/bell refresh (invoice was created).
        emit(EVENTS.CRM_CHANGED, { name: lead.name });
        if (outcome && outcome.invoice) emit(EVENTS.INVOICES_CHANGED, { id: outcome.invoice.id });
        else emit(EVENTS.NOTIFICATIONS_REFRESH);

        alert(`Deal "${lead.name}" closed WON!\n\nSales invoice ${outcome.invoice ? outcome.invoice.id : ''} and delivery pass ${outcome.pass ? outcome.pass.id : ''} were created - Finance and Gate have been notified.`);
    } catch (error) {
        notifyApiFailure(`Closing the deal "${lead.name}"`, error);
    }
}
