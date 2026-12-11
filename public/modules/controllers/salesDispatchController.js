import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';

const BASE = API_CONFIG.BASE_URL + '/sales';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['orders','dispatch','customers','logs']) {
        const el = document.getElementById('sdPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('sdTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'orders') renderOrders();
    if (sub === 'dispatch') renderChallans();
    if (sub === 'customers') renderCustomers();
    if (sub === 'logs') renderLogs();
    loadKPI();
}

export async function renderSalesDispatch() { switchTab('orders'); }

export async function render() { switchTab('orders'); }

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/sales-summary', 'GET');
        if ($('kpiTodayOrders')) $('kpiTodayOrders').textContent = kpi.todayOrdersPKR || 0;
        if ($('kpiPendingDisp')) $('kpiPendingDisp').textContent = kpi.pendingDispatches || 0;
        if ($('kpiReceivables')) $('kpiReceivables').textContent = kpi.totalReceivables || 0;
        if ($('kpiReadyFG2')) $('kpiReadyFG2').textContent = kpi.readyFinishedGoods || 0;
    } catch (e) { console.warn(e); }
}

async function renderOrders() {
    try {
        const payload = await apiCall(BASE + '/orders', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('sdOrderTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(o => {
            const so = o.soNumber || o.id;
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${so}</td><td>${o.customerName}</td><td>${o.grandTotalPKR || o.totalAmount}</td><td>${o.status}</td><td>
                ${o.status === 'Pending_Sales_Head' || o.status === 'Credit_Hold' ? `<button onclick="salesDispCtl.approveSO('${so}')">Approve</button>` : ''}
                ${o.status === 'Approved_Ready_For_Loading' ? `<button onclick="salesDispCtl.fillSO('${so}')">Plan Dispatch</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderChallans() {
    try {
        const payload = await apiCall(BASE + '/dispatch-challans', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('sdChallanTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${c.challanNumber}</td><td>${c.soNumber}</td><td>${c.vehicleNumber}</td><td>${c.status}</td><td>
                ${c.status === 'Loading_Pending' ? `<button onclick="salesDispCtl.markLoaded('${c.challanNumber}')">Confirm Loaded</button>` : ''}
                ${c.status === 'Loaded_Ready_For_Gate' ? `<button onclick="salesDispCtl.gateOut('${c.challanNumber}')">Authorize Gate Out</button>` : ''}
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderCustomers() {
    try {
        const payload = await apiCall(BASE + '/customers', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('sdCustTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${c.customerCode || c.id}</td><td>${c.companyName || c.name}</td><td>${c.city}</td><td>${c.creditLimitPKR || 0}</td><td>${c.currentReceivablePKR || 0}</td><td>${c.status || ''}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderLogs() {
    try {
        const payload = await apiCall(BASE + '/dispatch-challans', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('sdLogTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(c => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${c.challanNumber}</td><td>${c.soNumber}</td><td>${c.customerName}</td><td>${c.vehicleNumber}</td><td>${c.gateOutTime ? new Date(c.gateOutTime).toLocaleString() : ''}</td><td>${c.status}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function createSO(e) {
    e.preventDefault();
    const payload = {
        customerId: $('sdCustCode').value.trim(),
        customerName: $('sdCustName').value.trim() || $('sdCustCode').value.trim(),
        items: [{ productCode: $('sdProdCode').value.trim(), productName: $('sdProdCode').value.trim(), qty: Number($('sdQty').value), unitPrice: Number($('sdPrice').value) }],
        deliveryAddress: $('sdAddr').value.trim()
    };
    try {
        await apiCall(BASE + '/orders', 'POST', payload);
        await renderOrders();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function createChallan(e) {
    e.preventDefault();
    const payload = {
        soNumber: $('sdSoNumber').value.trim(),
        vehicleNumber: $('sdVehicle').value.trim(),
        driverName: $('sdDriver').value.trim(),
        biltyNumber: $('sdBilty').value.trim()
    };
    try {
        await apiCall(BASE + '/dispatch-challans', 'POST', payload);
        await renderChallans();
    } catch (err) { alert(err.message); }
}

export async function createCustomer(e) {
    e.preventDefault();
    const payload = {
        companyName: $('sdCompName').value.trim(),
        contactPerson: $('sdContact').value.trim(),
        phone: $('sdPhone').value.trim(),
        city: $('sdCity').value.trim(),
        creditLimitPKR: Number($('sdCredit').value) || 0,
        paymentTerms: $('sdTerms').value
    };
    try {
        await apiCall(BASE + '/customers', 'POST', payload);
        await renderCustomers();
    } catch (err) { alert(err.message); }
}

export async function approveSO(id) {
    try {
        await apiCall(BASE + '/orders/' + encodeURIComponent(id) + '/approve', 'PUT', {});
        await renderOrders();
    } catch (err) { alert(err.message); }
}

export function fillSO(id) {
    const el = $('sdSoNumber');
    if (el) el.value = id;
    switchTab('dispatch');
}

export async function markLoaded(id) {
    try {
        await apiCall(BASE + '/dispatch-challans/' + encodeURIComponent(id) + '/loaded', 'PUT', {});
        await renderChallans();
        await renderLogs();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function gateOut(id) {
    try {
        await apiCall(BASE + '/dispatch-challans/' + encodeURIComponent(id) + '/gate-out', 'PUT', {});
        await renderChallans();
        await renderLogs();
        await loadKPI();
    } catch (err) { alert(err.message); }
}