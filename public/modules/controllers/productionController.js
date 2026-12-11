/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/productionController.js
 * --------------------------------------------------------------------------
 * Owns the "Manufacturing & BOM" module (view #11 in index.html):
 *
 *   - Bill of Materials (BOM)      GET/POST /api/v1/production/boms
 *   - Production Orders            GET/POST /api/v1/production/orders
 *   - Order Completion             PUT  /api/v1/production/orders/:id/complete
 *
 * Completion is THE money moment: inside ONE server transaction the order is
 * flipped to 'Completed', raw materials are deducted from Inventory, and the
 * finished goods quantity is added back to Inventory. On success the
 * controller emits PRODUCTION_CHANGED (+ INVENTORY_CHANGED) so the Store,
 * BI dashboard and all dependent views refresh live.
 *
 * Access: SUPERADMIN or the 'production' right.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireRight, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';

// ════════════════════════════════════════════════════════════════════════════════
// BILL OF MATERIALS (BOM)
// ════════════════════════════════════════════════════════════════════════════════

let bomDraftLines = [];

export function resetBomDraft() {
    bomDraftLines = [];
    renderBomDraft();
}

export function addBomLine() {
    if (!requireRight('production', 'Adding BOM line', 'Only production staff can edit BOMs.')) return;

    const codeEl = document.getElementById('bomItemCode');
    const nameEl = document.getElementById('bomItemName');
    const qtyEl = document.getElementById('bomItemQty');
    if (!codeEl || !nameEl || !qtyEl) return;

    const code = codeEl.value.trim();
    const name = nameEl.value.trim();
    const qty = Math.round((Number(qtyEl.value) || 0) * 100) / 100;

    if (!code && !name) { alert('Enter an item code or name before adding the line.'); return; }
    if (qty <= 0) { alert('Required quantity must be greater than zero.'); return; }

    bomDraftLines.push({ itemId: code, itemName: name, requiredQty: qty });

    codeEl.value = '';
    nameEl.value = '';
    qtyEl.value = '';
    renderBomDraft();
}

export function removeBomLine(index) {
    if (!requireRight('production', 'Removing BOM line', 'Only production staff can edit BOMs.')) return;
    bomDraftLines.splice(index, 1);
    renderBomDraft();
}

function renderBomDraft() {
    const tbody = document.getElementById('bomDraftBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    if (!bomDraftLines.length) {
        tbody.innerHTML = `<tr><td colspan="4" style="text-align:center; color:#94a3b8; padding:12px;">
            No raw material lines yet. Add at least one material the finished good needs.
        </td></tr>`;
        return;
    }

    bomDraftLines.forEach((line, index) => {
        tbody.innerHTML += `
            <tr>
                <td><strong>${line.itemId || '—'}</strong></td>
                <td>${line.itemName}</td>
                <td><strong>${line.requiredQty}</strong></td>
                <td style="text-align:center;">
                    <button onclick="removeBomLine(${index})" class="badge-tag badge-red" style="cursor:pointer; border:none; padding:2px 6px; font-size:10px;">
                        <i class="fa-solid fa-trash-can"></i>
                    </button>
                </td>
            </tr>`;
    });
}

export async function createBOM(e) {
    e.preventDefault();
    if (!requireRight('production', 'Creating BOM', 'Only production staff can create BOMs.')) return;

    const finishedGoodId = document.getElementById('bomFinishedGoodId').value.trim();
    const finishedGoodName = document.getElementById('bomFinishedGoodName').value.trim();

    if (!finishedGoodId || !finishedGoodName) {
        alert('Finished good code and name are both required.'); return;
    }
    if (!bomDraftLines.length) {
        alert('Add at least one raw material line before creating the BOM.'); return;
    }

    try {
        const created = await apiCall(API_ENDPOINTS.productionBoms, 'POST', {
            finishedGoodId,
            finishedGoodName,
            rawMaterials: bomDraftLines
        });
        store.push('boms', created);
        renderBOMs();
        resetBomDraft();
        document.getElementById('bomFinishedGoodId').value = '';
        document.getElementById('bomFinishedGoodName').value = '';
        emit(EVENTS.PRODUCTION_CHANGED, { id: created.id, finishedGood: created.finishedGoodName });
    } catch (error) {
        notifyApiFailure(`Creating BOM for "${finishedGoodName}"`, error);
    }
}

export function renderBOMs() {
    const tbody = document.getElementById('bomTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const boms = store.get('boms').filter(Boolean);
    if (!boms.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:12px;">
            No BOMs defined yet. Create one below - every production order needs a recipe.
        </td></tr>`;
        return;
    }

    boms.forEach(b => {
        const materials = (b.rawMaterials || []).map(l => `${l.itemName} ×${l.requiredQty}`).join(', ');
        tbody.innerHTML += `
            <tr>
                <td><strong>${b.id}</strong></td>
                <td>${b.finishedGoodName}<br><small style="color:#64748b;">${b.finishedGoodId}</small></td>
                <td><strong>${b.rawMaterials.length}</strong> line(s)</td>
                <td style="max-width:260px; font-size:11px;">${materials || '—'}</td>
                <td style="font-size:11px; color:#475569;">${new Date(b.createdAt).toLocaleDateString()}</td>
                <td style="text-align:center;">
                    <span class="badge-tag badge-blue" style="font-size:10px;">Recipe</span>
                </td>
            </tr>`;
    });
}

// ════════════════════════════════════════════════════════════════════════════════
// PRODUCTION ORDERS
// ════════════════════════════════════════════════════════════════════════════════

export async function createProductionOrder(e) {
    e.preventDefault();
    if (!requireRight('production', 'Creating production order', 'Only production staff can create orders.')) return;

    const bomId = document.getElementById('poBom').value;
    const targetQty = Math.round((Number(document.getElementById('poTargetQty').value) || 0) * 100) / 100;

    if (!bomId) { alert('Select a BOM (recipe) before creating the order.'); return; }
    if (!(targetQty > 0)) { alert('Target quantity must be greater than zero.'); return; }

    const bom = store.findWhere('boms', b => String(b.id) === String(bomId));
    if (!bom) { alert('Selected BOM not found.'); return; }

    // ---- Live material availability check ----
    const inventory = store.get('inventory').filter(Boolean);
    const shortages = [];
    for (const line of bom.rawMaterials || []) {
        const needed = Math.round((line.requiredQty || 0) * targetQty * 100) / 100;
        const item = inventory.find(i => String(i.code) === String(line.itemId));
        const have = item ? Number(item.qty || 0) : 0;
        if (have < needed) {
            shortages.push(`${line.itemName} (${line.itemId}): have ${have}, need ${needed}`);
        }
    }
    if (shortages.length) {
        alert(`Insufficient raw materials for ${targetQty} unit(s) of ${bom.finishedGoodName}:\n\n${shortages.join('\n')}\n\nTop up stock in Inventory first, then create the order.`);
        return;
    }

    try {
        const created = await apiCall(API_ENDPOINTS.productionOrders, 'POST', {
            bomId,
            targetQuantity: targetQty
        });
        store.push('productionOrders', created);
        renderOrders();
        emit(EVENTS.PRODUCTION_CHANGED, { id: created.id, finishedGood: created.bomFinishedGoodName, qty: created.targetQuantity });
    } catch (error) {
        notifyApiFailure(`Creating production order for "${bom.finishedGoodName}"`, error);
    }
}

export function renderOrders() {
    const tbody = document.getElementById('productionOrderTableBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const orders = store.get('productionOrders').filter(Boolean);
    if (!orders.length) {
        tbody.innerHTML = `<tr><td colspan="8" style="text-align:center; color:#94a3b8; padding:12px;">
            No production orders yet. Create one above - completing it deducts raw materials and adds finished goods to stock.
        </td></tr>`;
        return;
    }

    const statusStyle = { Pending: 'badge-amber', 'In-Progress': 'badge-sky', Completed: 'badge-green' };
    orders.forEach(o => {
        const canComplete = o.status === 'Pending';
        const bom = store.findWhere('boms', b => String(b.id) === String(o.bomId)) || {};
        tbody.innerHTML += `
            <tr>
                <td><strong>${o.id}</strong></td>
                <td>${o.bomFinishedGoodName}<br><small style="color:#64748b;">BOM: ${o.bomId}</small></td>
                <td><strong>${o.targetQuantity}</strong> unit(s)</td>
                <td><span class="badge-tag ${statusStyle[o.status] || 'badge-tag'}" style="text-transform:capitalize;">${o.status}</span></td>
                <td style="font-size:11px; color:#475569;">${o.createdBy || '—'}</td>
                <td style="font-size:11px;">${o.startDate ? new Date(o.startDate).toLocaleDateString() : '—'}</td>
                <td style="font-size:11px;">${o.completionDate ? new Date(o.completionDate).toLocaleDateString() : '—'}</td>
                <td style="text-align:center;">
                    <div style="display:flex; gap:4px; justify-content:center; flex-wrap:wrap;">
                        ${canComplete
                            ? `<button onclick="completeProductionOrder('${o.id}')" class="btn-success" style="padding:4px 10px; font-size:11px;"><i class="fa-solid fa-check"></i> Complete</button>`
                            : `<span class="badge-tag badge-orange" style="font-size:10px;">${o.status}</span>`
                        }
                    </div>
                </td>
            </tr>`;
    });
}

export async function completeProductionOrder(orderId) {
    if (!requireRight('production', 'Completing production order', 'Only production staff can complete orders.')) return;

    const order = store.findWhere('productionOrders', o => String(o.id || o._id) === String(orderId));
    if (!order) { alert('Order not found.'); return; }
    if (order.status !== 'Pending') {
        alert(`Order ${order.id} is already ${order.status.toLowerCase()}.`);
        return;
    }

    const bom = store.findWhere('boms', b => String(b.id) === String(order.bomId)) || {};
    const lines = (bom.rawMaterials || []).map(l => `${l.itemName} ×${Math.round((l.requiredQty || 0) * order.targetQuantity)}`).join(', ');

    if (!confirm(`Complete production order ${order.id} for ${order.targetQuantity} unit(s) of ${order.bomFinishedGoodName}?\n\nThis will:\n  • Deduct ${lines} from Main Store stock\n  • Add ${order.targetQuantity} unit(s) of ${order.bomFinishedGoodName} to Inventory\n  • Flip the order to 'Completed'\n\nThis cannot be undone.`)) return;

    try {
        const outcome = await apiCall(`${API_ENDPOINTS.productionOrders}/${encodeURIComponent(orderId)}/complete`, 'PUT');

        if (outcome && outcome.order) {
            store.replaceWhere('productionOrders', o => String(o.id || o._id) === String(orderId), outcome.order);
            renderOrders();
        }

        // Production touched stock - refresh Inventory, BI, and all dependents.
        emit(EVENTS.PRODUCTION_CHANGED, { id: orderId, status: 'Completed', finishedGood: order.bomFinishedGoodName, qty: order.targetQuantity });
        emit(EVENTS.INVENTORY_CHANGED, { scope: 'production-complete', orderId });

        alert(`Production order ${order.id} completed.\n  Raw materials deducted from stock.\n  ${order.targetQuantity} unit(s) of ${order.bomFinishedGoodName} added to Inventory.`);
    } catch (error) {
        notifyApiFailure(`Completing production order "${order.id}"`, error);
    }
}

// ════════════════════════════════════════════════════════════════════════════════
// MODULE ENTRY + SUB-TAB SWITCHING
// ════════════════════════════════════════════════════════════════════════════════

export function switchProductionTab(sub) {
    for (const id of ['productionPanelBOMs', 'productionPanelOrders']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    }
    for (const id of ['productionTabBOMs', 'productionTabOrders']) {
        const el = document.getElementById(id);
        if (el) el.classList.toggle('active', id === `productionTab_${sub}`);
    }
    const target = document.getElementById(`productionPanel_${sub}`);
    if (target) target.style.display = 'block';

    if (sub === 'boms') renderBOMs();
    else if (sub === 'orders') renderOrders();
}

export function renderProduction() {
    renderBOMs();
    renderOrders();
}
