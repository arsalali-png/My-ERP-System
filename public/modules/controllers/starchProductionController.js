import { apiCall, API_CONFIG, extractCollectionPayload } from '../api.js';
import { getCurrentUser } from '../auth.js';

const BASE = API_CONFIG.BASE_URL + '/production';

function $(id) { return document.getElementById(id); }

export function switchTab(sub) {
    for (const p of ['batches','fg','boiler','analytics']) {
        const el = document.getElementById('starchPanel_' + p);
        if (el) el.style.display = (p === sub) ? 'block' : 'none';
        const btn = document.getElementById('starchTab_' + p);
        if (btn) btn.classList.toggle('active', p === sub);
    }
    if (sub === 'batches') renderBatches();
    if (sub === 'fg') renderFG();
    if (sub === 'boiler') renderBoiler();
    if (sub === 'analytics') renderAnalytics();
    loadKPI();
}

export async function renderStarch() {
    switchTab('batches');
}

async function loadKPI() {
    try {
        const kpi = await apiCall(BASE + '/production-summary', 'GET');
        if ($('kpiCornCrushed')) $('kpiCornCrushed').textContent = kpi.totalCornCrushedToday || 0;
        if ($('kpiYield')) $('kpiYield').textContent = kpi.averageStarchYieldPercent || 0;
        if ($('kpiFuel')) $('kpiFuel').textContent = kpi.boilerFuelConsumedToday || 0;
        if ($('kpiReadyFG')) $('kpiReadyFG').textContent = kpi.readyFinishedGoods || 0;
    } catch (e) { console.warn(e); }
}

async function renderBatches() {
    try {
        const payload = await apiCall(BASE + '/batches', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('starchBatchTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(b => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td>${b.batchNumber || b._id}</td>
                <td>${b.date || ''}</td>
                <td>${b.shift || ''}</td>
                <td>${b.cornConsumedTons || 0}</td>
                <td>${b.yieldPercentage || 0}</td>
                <td>${b.qcStatus || ''}</td>
                <td>${b.status || ''}</td>
                <td>
                    ${b.qcStatus !== 'QC_Passed' ? `<button onclick="starchCtl.passQC('${b._id || b.batchNumber}')">Pass QC</button>` : ''}
                    ${b.status !== 'Approved_Stocked' && b.qcStatus === 'QC_Passed' ? `<button onclick="starchCtl.approveBatch('${b._id || b.batchNumber}')">Approve &amp; Stock</button>` : ''}
                </td>`;
            tbody.appendChild(tr);
        });
        renderAnalyticsTable(rows);
    } catch (e) { console.warn(e); }
}

async function renderAnalyticsTable(rows) {
    const tbody = $('starchAnalyticsTable');
    if (!tbody) return;
    tbody.innerHTML = '';
    rows.forEach(b => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${b.batchNumber || b._id}</td><td>${b.date || ''}</td><td>${b.shift || ''}</td><td>${b.cornConsumedTons || 0}</td><td>${b.totalOutputTons || 0}</td><td>${b.yieldPercentage || 0}</td><td>${b.processLossTons || 0}</td><td>${b.status || ''}</td>`;
        tbody.appendChild(tr);
    });
}

async function renderFG() {
    try {
        const payload = await apiCall(BASE + '/finished-goods', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('starchFGTable');
        if (tbody) {
            tbody.innerHTML = '';
            rows.forEach(f => {
                const tr = document.createElement('tr');
                tr.innerHTML = `<td>${f.productCode}</td><td>${f.productName}</td><td>${f.unit}</td><td>${f.availableQty}</td><td>${f.reservedQty}</td>`;
                tbody.appendChild(tr);
            });
        }
        // QC table uses batches
        const bp = await apiCall(BASE + '/batches', 'GET');
        const batches = extractCollectionPayload(bp);
        const qtbody = $('starchQCTable');
        if (qtbody) {
            qtbody.innerHTML = '';
            batches.forEach(b => {
                const tr = document.createElement('tr');
                tr.innerHTML = `<td>${b.batchNumber || b._id}</td><td>${b.qcStatus}</td><td>${b.qcVerifiedBy || ''}</td><td>${b.qcRemarks || ''}</td><td>
                    <button onclick="starchCtl.passQC('${b._id || b.batchNumber}')">Pass</button>
                    <button onclick="starchCtl.holdQC('${b._id || b.batchNumber}')">Hold</button>
                </td>`;
                qtbody.appendChild(tr);
            });
        }
    } catch (e) { console.warn(e); }
}

async function renderBoiler() {
    try {
        const payload = await apiCall(BASE + '/boiler-logs', 'GET');
        const rows = extractCollectionPayload(payload);
        const tbody = $('starchBoilerTable');
        if (!tbody) return;
        tbody.innerHTML = '';
        rows.forEach(l => {
            const tr = document.createElement('tr');
            tr.innerHTML = `<td>${l.logId}</td><td>${l.date}</td><td>${l.shift}</td><td>${l.fuelType}</td><td>${l.fuelConsumedTons}</td><td>${l.steamGeneratedTons}</td><td>${l.avgBoilerPressureBar}</td><td>${l.runningHours}</td>`;
            tbody.appendChild(tr);
        });
    } catch (e) { console.warn(e); }
}

async function renderAnalytics() {
    try {
        const payload = await apiCall(BASE + '/batches', 'GET');
        const rows = extractCollectionPayload(payload);
        renderAnalyticsTable(rows);
    } catch (e) { console.warn(e); }
}

export async function createBatch(e) {
    e.preventDefault();
    const payload = {
        shift: $('starchShift').value,
        sourceSiloId: $('starchSilo').value.trim(),
        cornConsumedTons: Number($('starchCorn').value),
        outputs: {
            nativeStarchBags50kg: Number($('starchNative').value) || 0,
            liquidGlucoseDrums: Number($('starchGlucose').value) || 0,
            dextroseBags50kg: Number($('starchDextrose').value) || 0,
            cornGlutenBags50kg: Number($('starchGluten').value) || 0
        }
    };
    try {
        await apiCall(BASE + '/batches', 'POST', payload);
        await renderBatches();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function createBoilerLog(e) {
    e.preventDefault();
    const payload = {
        shift: $('starchBShift').value,
        fuelType: $('starchBFuel').value,
        fuelConsumedTons: Number($('starchBFuelQty').value),
        steamGeneratedTons: Number($('starchBSteam').value) || 0,
        avgBoilerPressureBar: Number($('starchBPressure').value) || 0,
        runningHours: Number($('starchBHours').value) || 0
    };
    try {
        await apiCall(BASE + '/boiler-logs', 'POST', payload);
        await renderBoiler();
        await loadKPI();
    } catch (err) { alert(err.message); }
}

export async function passQC(id) {
    try {
        await apiCall(BASE + '/batches/' + encodeURIComponent(id) + '/qc', 'PUT', { qcStatus: 'QC_Passed' });
        await renderBatches();
        await renderFG();
    } catch (err) { alert(err.message); }
}

export async function holdQC(id) {
    try {
        await apiCall(BASE + '/batches/' + encodeURIComponent(id) + '/qc', 'PUT', { qcStatus: 'QC_Hold' });
        await renderBatches();
        await renderFG();
    } catch (err) { alert(err.message); }
}

export async function approveBatch(id) {
    try {
        await apiCall(BASE + '/batches/' + encodeURIComponent(id) + '/approve', 'PUT', {});
        await renderBatches();
        await renderFG();
        await loadKPI();
    } catch (err) { alert(err.message); }
}