/* Export & International Trade controller (Export Patch 1). */
import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import { requireRight, getCurrentUser } from '../auth.js';

export async function renderExport() { await renderExportTab(); }

export async function renderExportTab() {
    await Promise.all([renderSummary(), renderShipments(), renderBuyers()]);
}

export async function renderSummary() {
    try {
        const s = await apiCall(API_ENDPOINTS.exportSummary, 'GET');
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('kpiExportActive', s.activeOrders || 0);
        set('kpiContainersInTransit', s.containersInTransit || 0);
        set('kpiPendingRealization', s.pendingRealization || 0);
        set('kpiApprovedPI', s.approvedPI || 0);
        set('kpiPendingPI', s.pendingPI || 0);
        set('kpiActiveOrdersFX', s.activeOrdersFX || 0);
    } catch (e) { console.warn(e); }
}

export async function renderShipments() {
    const tbody = document.getElementById('expShipmentsBody');
    if (!tbody) return;
    const user = getCurrentUser();
    const rights = (user && user.rights) || [];
    const canApprovePI = user && (user.role === 'SUPERADMIN' || rights.includes('export_head') || rights.includes('pi_approve'));
    try {
        const res = await apiCall(API_ENDPOINTS.exportShipments, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="9" style="text-align:center;color:#94a3b8;padding:14px;">No export orders.</td></tr>';
        rows.forEach(s => {
            const tr = document.createElement('tr');
            const totalFX = (s.currency || 'USD') + ' ' + (s.totalAmountFX || 0);
            const pkr = 'PKR ' + (s.totalAmountPKR || 0);
            let actions = '';
            if (s.status === 'PI_Pending_Approval' && canApprovePI) actions += '<button class="badge-tag badge-green" style="cursor:pointer;border:none;margin:1px;" onclick="expApprovePI(\'' + s.exportRef + '\')">Approve PI</button>';
            tr.innerHTML = '<td>' + (s.piNumber || '') + '</td><td>' + (s.exportRef || '') + '</td><td>' + (s.buyerName || '') + '</td><td>' + (s.country || '') + '</td><td>' + (s.portOfDischarge || '') + '</td><td>' + totalFX + '</td><td>' + pkr + '</td><td>' + (s.status || '') + '</td><td style="text-align:center;">' + actions + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function renderBuyers() {
    const tbody = document.getElementById('expBuyersBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.exportBuyers, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No international buyers.</td></tr>';
        rows.forEach(b => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (b.buyerCode || '') + '</td><td>' + (b.companyName || '') + '</td><td>' + (b.country || '') + '</td><td>' + (b.portOfDischarge || '') + '</td><td>' + (b.contactPerson || '') + '</td><td>' + (b.currency || '') + '</td><td>' + (b.paymentTerm || '') + '</td><td>' + (b.status || '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function expCreatePI(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!requireRight('export', 'Creating PI', 'Export rights required.') && !requireRight('pi_create', 'Creating PI', 'pi_create rights required.')) return;
    const val = (id) => (document.getElementById(id)?.value || '').trim();
    const items = [];
    const pc = val('piProductCode');
    if (pc) items.push({ productCode: pc, productName: val('piProductName'), bagsOrDrumsQty: Number(val('piQty')) || 0, netWeightTons: Number(val('piTons')) || 0, unitPriceFX: Number(val('piUnitPrice')) || 0 });
    const payload = {
        buyerName: val('piBuyer'), country: val('piCountry'), portOfDischarge: val('piPort'), incoterm: document.getElementById('piIncoterm')?.value || 'FOB Karachi',
        currency: document.getElementById('piCurrency')?.value || 'USD', exchangeRatePKR: Number(val('piFx')) || 278.5, items,
        shippingLine: val('piShippingLine'), containerNumber: val('piContainer'), customsSealNumber: val('piSeal'), gdNumber: val('piGd')
    };
    if (!payload.buyerName) { alert('Buyer name is required.'); return; }
    if (!items.length) { alert('Add at least one item line.'); return; }
    try { await apiCall(API_ENDPOINTS.exportShipments, 'POST', payload); if (e && e.target && e.target.reset) e.target.reset(); await renderExportTab(); }
    catch (err) { notifyApiFailure('Creating PI', err); }
}

export async function expApprovePI(id) {
    try { await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id) + '/approve-pi', 'PUT', {}); await renderExportTab(); }
    catch (err) { notifyApiFailure('Approving PI', err); }
}

export function switchExportTab(n) {
    for (const k of [1, 2, 3, 4]) { const p = document.getElementById('expPanel' + k); if (p) p.style.display = (n === k) ? '' : 'none'; }
    if (n === 1) renderExportTab();
    if (n === 2) renderBuyers();
    if (n === 3) renderExportDocsTab();
    if (n === 4) renderRealization();
}

// ===== Patch 2: Export Docs, Container Stuffing & Gate Out =====
export async function renderExportDocsTab() {
    await Promise.all([renderStuffingQueue('expStuffingQueueBody'), renderExportDocs()]);
}

export async function renderStuffingQueue(targetId) {
    const tbody = document.getElementById(targetId || 'expStuffingQueueBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.exportStuffingQueue, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="6" style="text-align:center;color:#94a3b8;padding:14px;">No containers awaiting stuffing.</td></tr>';
        rows.forEach(s => {
            const tr = document.createElement('tr');
            const qty = (s.items || []).reduce((a, i) => a + (Number(i.bagsOrDrumsQty) || 0), 0);
            tr.innerHTML = '<td>' + (s.piNumber || '') + '</td><td>' + (s.buyerName || '') + '</td><td>' + qty + ' bags/drums</td><td>' + (s.containerNumber || '<span style="color:#b45309;">—</span>') + '</td><td>' + (s.customsSealNumber || '<span style="color:#b45309;">—</span>') + '</td><td style="text-align:center;"><button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="expConfirmStuffed(\'' + s.exportRef + '\')">Confirm Container Stuffed &amp; Sealed</button></td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function renderExportDocs() {
    const tbody = document.getElementById('expDocsBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.exportShipments, 'GET');
        const rows = (res && res.data) || [];
        tbody.innerHTML = rows.length ? '' : '<tr><td colspan="12" style="text-align:center;color:#94a3b8;padding:14px;">No export orders.</td></tr>';
        rows.forEach(s => {
            const c = s.certificates || {};
            const tr = document.createElement('tr');
            const tick = (v) => v ? '<span style="color:#16a34a;font-weight:800;">✓</span>' : '<span style="color:#94a3b8;">—</span>';
            let actions = '<button class="badge-tag badge-blue" style="cursor:pointer;border:none;margin:1px;" onclick="expPrintCommercialInvoice(\'' + s.exportRef + '\')">Print Commercial Invoice &amp; Packing List</button>';
            if (s.status === 'Container_Loaded_At_Warehouse') actions += ' <button class="badge-tag badge-green" style="cursor:pointer;border:none;margin:1px;" onclick="expGateOut(\'' + s.exportRef + '\')">Authorize Export Container Gate Out</button>';
            tr.innerHTML = '<td>' + (s.piNumber || '') + '</td><td>' + (s.buyerName || '') + '</td><td>' + tick(c.certificateOfOrigin) + '</td><td>' + tick(c.halalCert) + '</td><td>' + tick(c.healthAndPhytosanitary) + '</td><td>' + tick(c.labCoaAttached) + '</td><td>' + (s.shippingLine || '') + '</td><td>' + (s.containerNumber || '') + '</td><td>' + (s.customsSealNumber || '') + '</td><td>' + (s.gdNumber || '') + '</td><td>' + (s.status || '') + '</td><td style="text-align:center;">' + actions + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function expConfirmStuffed(id) {
    try { await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id) + '/confirm-stuffed', 'PUT', {}); await renderExportDocsTab(); renderStuffingQueue('invExpStuffingQueueBody'); }
    catch (err) { notifyApiFailure('Confirming container stuffed', err); }
}

export async function expGateOut(id) {
    try { await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id) + '/gate-out', 'PUT', {}); await renderExportDocsTab(); }
    catch (err) { notifyApiFailure('Authorizing gate out', err); }
}

export async function expPrintCommercialInvoice(id) {
    try {
        const ship = await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id), 'GET');
        const lines = ship.items || [];
        const netTons = lines.reduce((a, i) => a + (Number(i.netWeightTons) || 0), 0);
        const totalQty = lines.reduce((a, i) => a + (Number(i.bagsOrDrumsQty) || 0), 0);
        const c = ship.certificates || {};
        const w = window.open('', '_blank');
        w.document.write('<html><head><title>Commercial Invoice &amp; Packing List - ' + (ship.piNumber || '') + '</title></head><body style="font-family:Arial,sans-serif;padding:20px;">');
        w.document.write('<h2>Matco Foods ERP - Commercial Invoice</h2><p>PI ' + (ship.piNumber || '') + ' | Export Ref ' + (ship.exportRef || '') + ' | Date ' + (ship.datePKT || '') + '</p>');
        w.document.write('<p>Buyer: ' + (ship.buyerName || '') + ' (' + (ship.country || '') + ')</p><p>Port of Loading: ' + (ship.portOfLoading || '') + ' | Port of Discharge: ' + (ship.portOfDischarge || '') + ' | Incoterm: ' + (ship.incoterm || '') + '</p>');
        w.document.write('<p>Shipping Line: ' + (ship.shippingLine || '') + ' | Container: ' + (ship.containerNumber || '') + ' | Seal: ' + (ship.customsSealNumber || '') + ' | GD: ' + (ship.gdNumber || '') + '</p>');
        w.document.write('<h3>Packing List</h3><table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>Product</th><th>Qty (Bags/Drums)</th><th>Net Weight (MT)</th><th>Unit Price</th><th>Line Total</th></tr></thead><tbody>');
        lines.forEach(l => w.document.write('<tr><td>' + (l.productCode || '') + ' ' + (l.productName || '') + '</td><td>' + (l.bagsOrDrumsQty || 0) + '</td><td>' + (l.netWeightTons || 0) + '</td><td>' + (ship.currency || 'USD') + ' ' + (l.unitPriceFX || 0) + '</td><td>' + (ship.currency || 'USD') + ' ' + (l.lineTotalFX || 0) + '</td></tr>'));
        w.document.write('</tbody></table>');
        w.document.write('<p><strong>Total Qty: ' + totalQty + ' bags/drums | Net Weight: ' + netTons + ' MT</strong></p>');
        w.document.write('<p><strong>Total ' + (ship.currency || 'USD') + ' ' + (ship.totalAmountFX || 0) + '</strong> (PKR ' + (ship.totalAmountPKR || 0) + ' @ ' + (ship.exchangeRatePKR || 0) + ')</p>');
        w.document.write('<p>Certificates: CoO=' + (c.certificateOfOrigin ? 'Y' : 'N') + ' Halal=' + (c.halalCert ? 'Y' : 'N') + ' Health/Phyto=' + (c.healthAndPhytosanitary ? 'Y' : 'N') + ' COA=' + (c.labCoaAttached ? 'Y' : 'N') + '</p>');
        w.document.write('</body></html>');
        w.document.close();
    } catch (err) { notifyApiFailure('Printing commercial invoice', err); }
}

window.expConfirmStuffed = expConfirmStuffed;
window.expGateOut = expGateOut;
window.expPrintCommercialInvoice = expPrintCommercialInvoice;
window.renderStuffingQueue = renderStuffingQueue;
window.renderExportDocsTab = renderExportDocsTab;

window.expCreatePI = expCreatePI;
window.expApprovePI = expApprovePI;
window.switchExportTab = switchExportTab;
// ===== Patch 3: Foreign Currency Export Realization =====
export async function renderRealization(targetId) {
    const tbody = document.getElementById(targetId || 'expRealizationBody');
    if (!tbody) return;
    try {
        const res = await apiCall(API_ENDPOINTS.exportShipments + '', 'GET');
        const shipRes = await apiCall(API_ENDPOINTS.exportRealizationQueue, 'GET').catch(() => ({ data: [] }));
        const ships = (shipRes && shipRes.data) || [];
        tbody.innerHTML = ships.length ? '' : '<tr><td colspan="8" style="text-align:center;color:#94a3b8;padding:14px;">No shipments awaiting realization.</td></tr>';
        ships.forEach(s => {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td>' + (s.piNumber || '') + '</td><td>' + (s.buyerName || '') + '</td><td>' + (s.currency || '') + '</td><td>' + (s.totalAmountFX || 0) + '</td><td>PKR ' + (s.totalAmountPKR || 0) + '</td><td>' + (s.currency || '') + '</td><td>' + (s.status || '') + '</td><td style="text-align:center;">' + (s.status !== 'Realized_In_Bank' ? '<button class="badge-tag badge-green" style="cursor:pointer;border:none;" onclick="expRealize(\'' + s.exportRef + '\')">Record Realization</button>' : '') + '</td>';
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function expRealize(id) {
    try {
        const res = await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id), 'GET');
        const s = res;
        const total = s.totalAmountFX || 0;
        const realizedAmountFX = Number(prompt('Realized Amount FX', total)) || total;
        const bankRealizationRatePKR = Number(prompt('Bank Realization Rate PKR', s.exchangeRatePKR || 278.5)) || (s.exchangeRatePKR || 278.5);
        const prcReferenceNo = prompt('PRC Reference No', '') || '';
        await apiCall(API_ENDPOINTS.exportShipments + '/' + encodeURIComponent(id) + '/realize', 'POST', { realizedAmountFX, bankRealizationRatePKR, prcReferenceNo });
        await renderRealization();
        alert('Realization recorded - PKR ' + (realizedAmountFX * bankRealizationRatePKR));
    } catch (err) { notifyApiFailure('Recording realization', err); }
}

window.expRealize = expRealize;
window.renderRealization = renderRealization;

window.renderExportTab = renderExportTab;
