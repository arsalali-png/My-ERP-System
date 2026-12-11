import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';
import * as auth from '../auth.js';

const BASE = API_CONFIG.BASE_URL + '/scanner';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['scanner', 'alerts', 'gateway']) {
        const el = document.getElementById('cPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('cTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'scanner') renderScanner();
    if (sub === 'alerts') renderAlerts();
    if (sub === 'gateway') renderGateway();
}

export async function renderAlert() { switchTab('scanner'); }

export function renderScanner() {
    const docCard = document.getElementById('scannerDocCard');
    if (docCard) {
        docCard.innerHTML = `<div class="card"><h3>Scanned Document</h3><p style="font-size:13px;color:#64748b;margin:0;">Scan a Kanta Parchis / Gate Pass QR or enter the code to resolve live status, vehicle number, driver, Lab QC result and instant one-tap actions.</p></div>`;
    }
    const actionCard = document.getElementById('scannerActionCard');
    if (actionCard) actionCard.style.display = 'none';
}

// --------------------------------------------------------------------------
async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/alerts/summary', 'GET');
        if ($('kpiAlertDispatched')) $('kpiAlertDispatched').textContent = kpi.alertsDispatchedToday || 0;
        if ($('kpiScans')) $('kpiScans').textContent = kpi.scansProcessed || 0;
        if ($('kpiWebhookMode')) $('kpiWebhookMode').textContent = kpi.activeWebhookMode ? 'LIVE' : 'SIMULATION';
        if ($('kpiFailedAlerts')) $('kpiFailedAlerts').textContent = kpi.failedAlerts || 0;
    } catch (e) { console.warn(e); }
}

// --------------------------------------------------------------------------
let lastScan = null;

function setScannerStatus(msg) {
    const el = document.getElementById('scannerStatus');
    if (el) el.innerHTML = `<i class="fa-solid fa-circle-info"></i> ${msg}`;
}

function renderScannerResult(payload) {
    lastScan = payload;
    const doc = payload.document || {};
    const actionCard = document.getElementById('scannerActionCard');
    const actionBody = document.getElementById('scannerActionBody');
    if (actionCard) actionCard.style.display = 'block';
    if (actionBody) {
        actionBody.innerHTML = '';
        const actions = payload.actions || [];
        if (!actions.length) {
            actionBody.innerHTML = `<div class="alert-info"><i class="fa-solid fa-circle-info"></i> No instant action available for your role on this document.</div>`;
        } else {
            actions.forEach(a => {
                const btn = document.createElement('button');
                btn.className = 'btn-primary';
                btn.style.marginTop = '8px';
                btn.innerHTML = `<i class="fa-solid fa-bolt"></i> ${a.label}`;
                btn.onclick = () => executeScannerAction(a);
                actionBody.appendChild(btn);
            });
        }
    }
    const docCard = document.getElementById('scannerDocCard');
    if (docCard) {
        docCard.innerHTML = `
            <div style="display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:10px; margin-top:10px;">
                <div><div class="kpi-label">Document</div><div class="kpi-value" style="font-size:16px;">${payload.code}</div></div>
                <div><div class="kpi-label">Type</div><div class="kpi-value" style="font-size:16px;">${payload.type}</div></div>
                <div><div class="kpi-label">Status</div><div class="kpi-value" style="font-size:16px;">${doc.status || 'N/A'}</div></div>
                <div><div class="kpi-label">Vehicle</div><div class="kpi-value" style="font-size:16px;">${doc.vehicleNumber || doc.vehicleNo || 'N/A'}</div></div>
            </div>
            ${payload.type === 'corn_token' ? `<div style="margin-top:10px;font-size:13px;color:#475569;"><strong>Lab QC:</strong> ${doc.sample1Lab ? `Moisture ${doc.sample1Lab.moisture}%, Mold ${doc.sample1Lab.mold}%, Heated ${doc.sample1Lab.heated ? 'YES' : 'no'}, Broken ${doc.sample1Lab.broken}% - Result: ${doc.sample1Lab.result || 'N/A'}` : 'Awaiting Lab Test'}</div>` : ''}
        `;
    }
}

export async function handleScannerSubmit(e) {
    e.preventDefault();
    const input = document.getElementById('scannerCode');
    if (!input) return;
    await scanQr(input.value);
}

export async function scanQr(code) {
    const value = String(code || '').trim();
    if (!value) return;
    setScannerStatus(`Scanning QR / token <b>${value}</b> ...`);
    try {
        const payload = await apiCall(BASE + '/resolve', 'POST', { code: value });
        renderScannerResult(payload);
        setScannerStatus(`Resolved <b>${payload.code}</b> - document type <b>${payload.type}</b>.`);
        await loadKPI();
    } catch (err) {
        setScannerStatus(`QR resolution failed: ${err.message}`);
        const card = document.getElementById('scannerDocCard');
        if (card) card.innerHTML = `<div class="alert-error"><i class="fa-solid fa-circle-exclamation"></i> ${err.message}</div>`;
    }
}

// --------------------------------------------------------------------------
// Camera + Barcode / QR scanning (HTML5 getUserMedia + BarcodeDetector w/ manual fallback)
let scannerStream = null;
let scannerTimer = null;

export async function startScannerCamera() {
    const video = document.getElementById('scannerVideo');
    if (!video) return;
    try {
        scannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        video.srcObject = scannerStream;
        await video.play();
        if ('BarcodeDetector' in window) {
            const detector = new window.BarcodeDetector({ formats: ['qr_code', 'ean_13', 'ean_8', 'code_128', 'code_39'] });
            const tick = async () => {
                try {
                    const codes = await detector.detect(video);
                    if (codes && codes.length) {
                        const raw = codes[0].rawValue;
                        window.stopScannerCamera();
                        scanQr(raw);
                    }
                } catch (e) { /* frame not ready yet */ }
            };
            tick();
            scannerTimer = setInterval(tick, 400);
        } else {
            setScannerStatus('Camera ready. Point at a printed QR / barcode - or type the code below for USB / handheld scanners.');
        }
    } catch (e) {
        setScannerStatus('Camera unavailable. Use the manual code box or a USB handheld scanner.');
    }
}

export function stopScannerCamera() {
    if (scannerTimer) { clearInterval(scannerTimer); scannerTimer = null; }
    if (scannerStream) {
        try { scannerStream.getTracks().forEach(t => t.stop()); } catch (e) { /* noop */ }
        scannerStream = null;
    }
}

// --------------------------------------------------------------------------
export async function executeScannerAction(action) {
    try {
        setScannerStatus(`Executing action: ${action.label} ...`);
        const res = await apiCall(action.endpoint, action.method, action.payload);
        setScannerStatus(`Action executed: ${action.label} - response received.`);
        if (lastScan && lastScan.code) scanQr(lastScan.code);
        return res;
    } catch (err) {
        setScannerStatus(`Action failed: ${err.message}`);
    }
}

// --------------------------------------------------------------------------
async function renderAlerts() {
    try {
        const payload = await apiCall(BASE + '/alerts', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = document.getElementById('cAlertTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(a => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${a.alertId}</td><td>${a.triggerEvent}</td><td>${a.channel}</td><td>${a.recipientName}</td><td>${a.recipientPhoneOrEmail}</td><td>${a.deliveryStatus}</td><td>${a.referenceDoc || ''}</td><td>
                <button onclick="alertCtl.retryAlert('${a.alertId}')">Retry</button>
            </td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

export async function retryAlert(id) {
    try {
        await apiCall(`${BASE}/alerts/${encodeURIComponent(id)}/retry`, 'PUT', {});
        await renderAlerts();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function sendTestAlert() {
    try {
        const res = await apiCall(BASE + '/alerts/test', 'POST', {});
        await renderAlerts();
        await loadKPI();
        return res;
    } catch (err) { alert(err.message); }
}

// --------------------------------------------------------------------------
async function renderGateway() {
    const user = auth.getCurrentUser();
    const isSuper = user ? auth.isSuperAdmin() : false;
    const form = document.getElementById('cGatewayForm');
    const body = document.getElementById('cGatewayBody');
    if (!form || !body) return;
    if (!isSuper) {
        body.innerHTML = `<div class="alert-info"><i class="fa-solid fa-circle-info"></i> The Alert Gateway is restricted to the Super Admin. Your current session has read-only access.</div>`;
        return;
    }
    try {
        const payload = await apiCall(BASE + '/gateway-config', 'GET');
        const cfg = payload && payload.data ? payload.data : payload;
        if ($('gwProviderMode')) $('gwProviderMode').value = (cfg && cfg.providerMode) || 'Simulation_Queue_Log';
        if ($('gwWebhookUrl')) $('gwWebhookUrl').value = (cfg && cfg.webhookUrl) || '';
        if ($('gwApiToken')) $('gwApiToken').value = (cfg && cfg.apiToken) || '';
        if ($('gwCountryCode')) $('gwCountryCode').value = (cfg && cfg.defaultCountryCode) || '+92';
        const t = (cfg && cfg.enabledTriggers) || {};
        if ($('gwLabRejection')) $('gwLabRejection').checked = t.labRejection !== false;
        if ($('gwPoAbove100k')) $('gwPoAbove100k').checked = t.poAbove100k !== false;
        if ($('gwEtpViolation')) $('gwEtpViolation').checked = t.etpViolation !== false;
        if ($('gwEmergencyBreakdown')) $('gwEmergencyBreakdown').checked = t.emergencyBreakdown !== false;
        if ($('gwGateOutDispatch')) $('gwGateOutDispatch').checked = t.gateOutDispatch !== false;
        const phones = (cfg && cfg.recipientPhones) || {};
        if ($('gwPhoneCeo')) $('gwPhoneCeo').value = phones.ceo || '';
        if ($('gwPhoneLabHead')) $('gwPhoneLabHead').value = phones.labHead || '';
        if ($('gwPhoneProcHead')) $('gwPhoneProcHead').value = phones.procHead || '';
        if ($('gwPhoneEhsHead')) $('gwPhoneEhsHead').value = phones.ehsHead || '';
        if ($('gwPhoneMaintHead')) $('gwPhoneMaintHead').value = phones.maintHead || '';
    } catch (e) { console.warn(e); }
}

export async function saveGateway(e) {
    e.preventDefault();
    const payload = {
        providerMode: $('gwProviderMode') ? $('gwProviderMode').value : 'Simulation_Queue_Log',
        webhookUrl: $('gwWebhookUrl') ? $('gwWebhookUrl').value.trim() : '',
        apiToken: $('gwApiToken') ? $('gwApiToken').value.trim() : '',
        defaultCountryCode: $('gwCountryCode') ? $('gwCountryCode').value.trim() : '+92',
        enabledTriggers: {
            labRejection: $('gwLabRejection') ? $('gwLabRejection').checked : true,
            poAbove100k: $('gwPoAbove100k') ? $('gwPoAbove100k').checked : true,
            etpViolation: $('gwEtpViolation') ? $('gwEtpViolation').checked : true,
            emergencyBreakdown: $('gwEmergencyBreakdown') ? $('gwEmergencyBreakdown').checked : true,
            gateOutDispatch: $('gwGateOutDispatch') ? $('gwGateOutDispatch').checked : true
        },
        recipientPhones: {
            ceo: $('gwPhoneCeo') ? $('gwPhoneCeo').value : '',
            labHead: $('gwPhoneLabHead') ? $('gwPhoneLabHead').value : '',
            procHead: $('gwPhoneProcHead') ? $('gwPhoneProcHead').value : '',
            ehsHead: $('gwPhoneEhsHead') ? $('gwPhoneEhsHead').value : '',
            maintHead: $('gwPhoneMaintHead') ? $('gwPhoneMaintHead').value : ''
        }
    };
    try {
        await apiCall(BASE + '/gateway-config', 'PUT', payload);
        alert('Alert Gateway settings saved.');
    } catch (err) { alert(err.message); }
}
