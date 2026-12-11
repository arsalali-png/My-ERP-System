/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/salesController.js
 * --------------------------------------------------------------------------
 * Owns the "Sales & Orders" module (view #10 in index.html):
 *
 *   - Customer directory             GET/POST /api/v1/sales/customers
 *   - Sales order creation           POST /api/v1/sales/orders
 *   - Order dispatch (stock deduct)  PUT  /api/v1/sales/orders/:id/dispatch
 *   - Order ledger                   GET /api/v1/sales/orders
 *
 * Dispatch is the money moment: inside ONE server transaction the order is
 * flipped to 'Dispatched', sold quantities are deducted from Inventory, and a
 * revenue invoice (source: 'sales') is booked into Finance - which feeds the
 * BI Dashboard. On success the controller emits SALES_CHANGED, INVENTORY_CHANGED
 * and INVOICES_CHANGED so the Store, BI dashboard and Finance views refresh.
 *
 * Access: SUPERADMIN or the 'sales' right.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireRight, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';
import { generateSalesInvoicePDF } from '../../js/utils/reportGenerator.js';

const MAX_LINES = 100;

/** Draft cart being built before an order is submitted. Each entry:
 *  { code, name, qty, unitPrice, lineTotal } */
let salesCart = [];

/** Reset the draft cart. */
export function resetSalesCart() {
    salesCart = [];
    renderSalesCart();
    updateSalesCartTotal();
}

/** Add one blank line to the draft cart. */
export function addSalesOrderLine() {
    if (salesCart.length >= MAX_LINES) {
        alert(`A sales order can hold at most ${MAX_LINES} line items.`);
        return;
    }
    salesCart.push({ code: '', name: '', qty: 1, unitPrice: 0, lineTotal: 0 });
    renderSalesCart();
    updateSalesCartTotal();
}

/** Remove one line from the draft cart. */
export function removeSalesOrderLine(index) {
    salesCart.splice(index, 1);
    renderSalesCart();
    updateSalesCartTotal();
}

/** Recalculate one line's total and the cart grand total. */
function updateSalesLine(index) {
    const row = salesCart[index];
    if (!row) return;
    const qty = Number(row.qty) || 0;
    const price = Number(row.unitPrice) || 0;
    row.qty = Math.max(Math.round(qty * 100) / 100, 0);
    row.unitPrice = Math.max(Math.round(price * 100) / 100, 0);
    row.lineTotal = Math.round((row.qty * row.unitPrice) * 100) / 100;
    renderSalesLine(index);
    updateSalesCartTotal();
}

function updateSalesCartTotal() {
    const total = Math.round(salesCart.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100;
    const el = document.getElementById('salesCartTotal');
    if (el) el.textContent = total.toLocaleString(undefined, { minimumFractionDigits: 2 });
    return total;
}

/** Render the draft cart lines (inline editor). */
function renderSalesCart() {
    const tbody = document.getElementById('salesCartBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!salesCart.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:12px;">
            No lines yet. Add an item below to build the order.
        </td></tr>`;
        return;
    }

    salesCart.forEach((line, index) => {
        tbody.innerHTML += `
            <tr>
                <td>
                    <input type="text" id="soCode-${index}" value="${line.code}" placeholder="Item code"
                        onchange="salesLineField(${index}, 'code', this.value)" style="width:110px; padding:4px;">
                </td>
                <td>
                    <input type="text" id="soName-${index}" value="${line.name}" placeholder="Item name"
                        onchange="salesLineField(${index}, 'name', this.value)" style="width:150px; padding:4px;">
                </td>
                <td>
                    <input type="number" id="soQty-${index}" value="${line.qty}" min="0" step="any"
                        onchange="salesLineField(${index}, 'qty', this.value); updateSalesLine(${index})"
                        style="width:80px; padding:4px;">
                </td>
                <td>
                    <input type="number" id="soPrice-${index}" value="${line.unitPrice}" min="0" step="any"
                        onchange="salesLineField(${index}, 'unitPrice', this.value); updateSalesLine(${index})"
                        placeholder="0.00" style="width:100px; padding:4px;">
                </td>
                <td style="font-weight:600;" id="soLineTotal-${index}">${line.lineTotal.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                <td style="text-align:center;">
                    <button onclick="removeSalesOrderLine(${index})" class="badge-tag badge-red" style="cursor:pointer; border:none; padding:2px 6px; font-size:10px;"><i class="fa-solid fa-trash-can"></i></button>
                </td>
            </tr>`;
    });
}

function renderSalesLine(index) {
    const cell = document.getElementById(`soLineTotal-${index}`);
    if (cell) cell.textContent = salesCart[index].lineTotal.toLocaleString(undefined, { minimumFractionDigits: 2 });
}

/** Single field change handler for the inline cart editor. */
export function salesLineField(index, field, value) {
    if (!salesCart[index]) return;
    salesCart[index][field] = field === 'qty' || field === 'unitPrice'
        ? Number(value) || 0
        : String(value).trim();
}

// ═══════════════════════════════════════════════════════════════════════════════
// CUSTOMER DIRECTORY
// ═══════════════════════════════════════════════════════════════════════════════

export async function addCustomer(e) {
    e.preventDefault();
    if (!requireRight('sales', 'Creating customers', 'Only sales staff can create customer records.')) return;

    const name = document.getElementById('custName').value.trim();
    const contact = document.getElementById('custContact').value.trim();
    const address = document.getElementById('custAddress').value.trim();
    if (!name) { alert('Customer name is required.'); return; }

    try {
        const created = await apiCall(API_ENDPOINTS.customers, 'POST', { name, contact, address });
        store.push('customers', created);
        renderCustomers();
        document.getElementById('custForm').reset();
        emit(EVENTS.SALES_CHANGED, { name: created.name });
    } catch (error) {
        notifyApiFailure(`Creating customer "${name}"`, error);
    }
}

export function renderCustomers() {
    const tbody = document.getElementById('customerTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const customers = store.get('customers').filter(Boolean);
    if (!customers.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding:12px;">
            No customers yet. Add one below - every sales order needs a customer.
        </td></tr>`;
        return;
    }

    customers.forEach(c => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${c.id}</strong></td>
                <td>${c.name}</td>
                <td>${c.contact || '—'}</td>
                <td style="max-width:220px;">${c.address || '—'}</td>
                <td style="text-align:center;">
                    <span class="badge-tag badge-blue" style="font-size:10px;">${c.company || 'ALL'}</span>
                </td>
            </tr>`;
    });
}

/** Fill the order-form customer <select> from the directory. */
export function populateCustomerSelect() {
    const sel = document.getElementById('soCustomer');
    if (!sel) return;
    const current = sel.value;
    sel.innerHTML = '<option value="">-- Select customer --</option>';
    store.get('customers').filter(Boolean).forEach(c => {
        sel.innerHTML += `<option value="${c.id}" ${String(c.id) === current ? 'selected' : ''}>
            ${c.name} (${c.id})
        </option>`;
    });
}

// ═══════════════════════════════════════════════════════════════════════════════
// SALES ORDER CREATION
// ═══════════════════════════════════════════════════════════════════════════════

export async function createSalesOrder(e) {
    e.preventDefault();
    if (!requireRight('sales', 'Creating sales orders', 'Only sales staff can create orders.')) return;

    const customerId = document.getElementById('soCustomer').value;
    const customerName = document.getElementById('soCustomerName').value.trim();
    if (!customerId) { alert('Select a customer.'); return; }
    if (!customerName) { alert('Enter the customer name for this order.'); return; }
    if (!salesCart.length) { alert('Add at least one line item before submitting.'); return; }

    // Validate every line has a code or name.
    for (const line of salesCart) {
        if (!line.code && !line.name) {
            alert('Every line needs an item code or name.');
            return;
        }
    }

    const payload = {
        customerId,
        customerName,
        items: salesCart.map(l => ({
            code: l.code,
            name: l.name,
            qty: l.qty,
            unitPrice: l.unitPrice
        }))
    };

    try {
        const created = await apiCall(API_ENDPOINTS.salesOrders, 'POST', payload);
        store.push('salesOrders', created);
        renderOrders();
        resetSalesCart();
        document.getElementById('soCustomerName').value = '';
        emit(EVENTS.SALES_CHANGED, { id: created.id, customer: created.customerName, total: created.totalAmount });
    } catch (error) {
        notifyApiFailure(`Creating sales order for "${customerName}"`, error);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SALES ORDER LEDGER + DISPATCH
// ═══════════════════════════════════════════════════════════════════════════════

export function renderOrders() {
    const tbody = document.getElementById('salesOrderTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const orders = store.get('salesOrders').filter(Boolean);
    if (!orders.length) {
        tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; color:#94a3b8; padding:12px;">
            No sales orders yet. Create one above - dispatching it deducts stock and books revenue.
        </td></tr>`;
        return;
    }

    const statusStyle = { Pending: 'badge-amber', Approved: 'badge-green', Dispatched: 'badge-sky' };
    orders.forEach(o => {
        const canDispatch = o.status === 'Pending';
        const isDispatched = o.status === 'Dispatched';
        tbody.innerHTML += `
            <tr>
                <td><strong>${o.id}</strong></td>
                <td>${o.customerName}<br><small style="color:#64748b;">${o.customerId}</small></td>
                <td style="font-size:11px;">${o.items.length} line(s)</td>
                <td>PKR ${Number(o.totalAmount || 0).toLocaleString()}</td>
                <td><span class="badge-tag ${statusStyle[o.status] || 'badge-tag'}" style="text-transform:capitalize;">${o.status}</span></td>
                <td style="font-size:11px; color:#475569;">${o.createdBy || '—'}</td>
                <td style="text-align:center;">
                    <div style="display:flex; gap:4px; justify-content:center; flex-wrap:wrap;">
                        ${canDispatch
                            ? `<button onclick="dispatchOrder('${o.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;"><i class="fa-solid fa-truck"></i> Dispatch</button>`
                            : `<span class="badge-tag badge-orange" style="font-size:10px;">${o.invoiceId || 'dispatched'}</span>`
                        }
                        ${isDispatched ? `<button onclick="downloadSalesInvoicePDF('${o.id}')" class="btn-secondary" style="padding:4px 10px; font-size:11px; background:#7c3aed;"><i class="fa-solid fa-file-pdf"></i> PDF</button>` : ''}
                    </div>
                </td>
            </tr>`;
    });
}

export async function dispatchOrder(orderId) {
    if (!requireRight('sales', 'Dispatching orders', 'Only sales staff can dispatch orders.')) return;

    const order = store.findWhere('salesOrders', o => String(o.id || o._id) === String(orderId));
    if (!order) { alert('Order not found.'); return; }
    if (order.status !== 'Pending') {
        alert(`Order ${order.id} is already ${order.status.toLowerCase()}.`);
        return;
    }

    if (!confirm(`Dispatch order ${order.id} for ${order.customerName}?\n\nThis will:\n  • Deduct ${order.items.length} line item(s) from Main Store stock\n  • Book a revenue invoice of PKR ${order.totalAmount} into Finance\n  • Flip the order to 'Dispatched'\n\nThis cannot be undone.`)) return;

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.salesOrders}/${encodeURIComponent(orderId)}/dispatch`, 'PUT');

        if (outcome && outcome.order) {
            store.replaceWhere('salesOrders', o => String(o.id || o._id) === String(orderId), outcome.order);
            renderOrders();
        }

        // Dispatch touched stock + Finance - refresh every dependent view.
        emit(EVENTS.SALES_CHANGED, { id: orderId, status: 'Dispatched', invoice: outcome.invoice ? outcome.invoice.id : null });
        emit(EVENTS.INVENTORY_CHANGED, { scope: 'sales-dispatch', orderId });
        emit(EVENTS.INVOICES_CHANGED, { source: 'sales', invoice: outcome.invoice ? outcome.invoice.id : null });

        alert(`Order ${order.id} dispatched.\n  Stock deducted for ${order.items.length} line item(s).\n  Revenue invoice ${outcome.invoice ? outcome.invoice.id : 'n/a'} booked in Finance.`);
        window.showToast?.('Order Dispatched', `Order ${order.id} for ${order.customerName} has been dispatched. Invoice ${outcome.invoice ? outcome.invoice.id : 'n/a'} created.`, 'success');
    } catch (error) {
        notifyApiFailure(`Dispatching order "${order.id}"`, error);
    }
}

/** Download a dispatched sales order as a professional PDF invoice. */
export async function downloadSalesInvoicePDF(orderId) {
    if (!requireRight('sales', 'Downloading invoice PDF', 'Only sales staff can download invoices.')) return;

    const order = store.findWhere('salesOrders', o => String(o.id || o._id) === String(orderId));
    if (!order) { alert('Order not found.'); return; }
    if (order.status !== 'Dispatched') {
        alert(`Order ${order.id} has not been dispatched yet - no invoice PDF available.`);
        return;
    }

    try {
        generateSalesInvoicePDF({ order });
    } catch (error) {
        notifyApiFailure(`Generating invoice PDF for "${order.id}"`, error);
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE ENTRY + SUB-TAB SWITCHING
// ═══════════════════════════════════════════════════════════════════════════════

/** Switch between the Sales view's sub-sections and render the active one. */
export function switchSalesTab(sub) {
    for (const id of ['salesPanelCustomers', 'salesPanelOrders', 'salesPanelCreate']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    for (const id of ['salesTabCustomers', 'salesTabOrders', 'salesTabCreate']) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('active', id === `salesTab_${sub}`);
    }
    const target = document.getElementById(`salesPanel_${sub}`);
    if (target) target.style.display = 'block';

    if (sub === 'customers') renderCustomers();
    else if (sub === 'orders') renderOrders();
    else if (sub === 'create') {
        populateCustomerSelect();
        renderSalesCart();
        updateSalesCartTotal();
    }
}

/** Full module render (called at boot / sync). */
export function renderSales() {
    renderCustomers();
    renderOrders();
}
