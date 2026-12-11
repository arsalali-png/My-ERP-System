/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/biController.js
 * --------------------------------------------------------------------------
 * Business Intelligence Dashboard (Executive Overview).
 *
 * Fetches aggregated KPI data from the backend's /api/v1/analytics/bi-dashboard
 * endpoint and renders:
 *   - Four top-level KPI cards (Revenue, Expenses, Inventory Value, QC Pass Rate)
 *   - A Bar chart: Monthly Revenue vs Expenses (last 12 months)
 *   - A Doughnut chart: Inventory Value by Category
 *   - A secondary Bar chart: Gate Inward vs Outward volume
 *   - A Line chart: Payroll spend trend (last 6 runs)
 *
 * Access: SUPERADMIN only. Rendered via renderBI(); called by app.js when the
 * 'bi' tab is activated or when any finance/inventory/QC/payroll event fires.
 *
 * Chart.js is loaded from CDN in index.html and accessed as window.Chart here
 * (no ES-module import needed; the CDN script tag runs before app.js).
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, notifyApiFailure } from '../api.js';
import * as auth from '../auth.js';
import { exportToExcel } from '../../js/utils/reportGenerator.js';

// ── Chart instance registry ──────────────────────────────────────────────────
// We keep references so we can .destroy() them before re-drawing, which prevents
// Chart.js from complaining about "canvas already in use".
const _charts = {};

function destroyChart(key) {
    if (_charts[key]) {
        try { _charts[key].destroy(); } catch (_) { /* already gone */ }
        _charts[key] = null;
    }
}

// ── Currency formatter ───────────────────────────────────────────────────────
function fmtPKR(value) {
    const n = Number(value) || 0;
    if (n >= 1_000_000) return 'PKR ' + (n / 1_000_000).toFixed(2) + 'M';
    if (n >= 1_000)     return 'PKR ' + (n / 1_000).toFixed(1) + 'K';
    return 'PKR ' + n.toFixed(2);
}

function fmtPct(value) {
    return (Number(value) || 0).toFixed(1) + '%';
}

// ── KPI Card HTML ────────────────────────────────────────────────────────────
function kpiCard({ icon, label, value, sub, color, iconBg }) {
    return `
    <div class="bi-kpi-card" style="border-left: 4px solid ${color};">
        <div class="bi-kpi-icon" style="background:${iconBg || color}20; color:${color};">
            <i class="${icon}"></i>
        </div>
        <div class="bi-kpi-body">
            <div class="bi-kpi-value" style="color:${color};">${value}</div>
            <div class="bi-kpi-label">${label}</div>
            ${sub ? `<div class="bi-kpi-sub">${sub}</div>` : ''}
        </div>
    </div>`;
}

// ── Main render function ─────────────────────────────────────────────────────

/**
 * Fetches fresh BI data and renders every chart + card in the dashboard.
 * No-op if the user is not SUPERADMIN (belt + suspenders; the nav item is
 * already hidden and the backend guards with requireSuperAdmin).
 */
export async function renderBI() {
    if (!auth.isSuperAdmin()) return;

    const container = document.getElementById('viewBI');
    if (!container) return;

    // Show loading state
    const loadingEl = document.getElementById('biLoadingState');
    const contentEl = document.getElementById('biDashboardContent');
    if (loadingEl) loadingEl.style.display = 'flex';
    if (contentEl) contentEl.style.display = 'none';

    let data;
    try {
        data = await apiCall(API_ENDPOINTS.biDashboard, 'GET');
    } catch (error) {
        notifyApiFailure('BI Dashboard data fetch', error);
        if (loadingEl) loadingEl.style.display = 'none';
        const errEl = document.getElementById('biErrorState');
        if (errEl) {
            errEl.style.display = 'flex';
            errEl.querySelector('.bi-error-msg').textContent = error.message || 'Failed to load BI data.';
        }
        return;
    }

    if (loadingEl) loadingEl.style.display = 'none';
    const errEl = document.getElementById('biErrorState');
    if (errEl) errEl.style.display = 'none';
    if (contentEl) contentEl.style.display = 'block';

    const { financials = {}, inventory = {}, qcLogistics = {}, payrollTrend = [] } = data;

    // Cache last-fetched data for Excel export.
    window.__biLastData = data;

    _renderKpiCards(financials, inventory, qcLogistics);
    _renderIncomeExpenseChart(financials.monthlyTrend || []);
    _renderInventoryCategoryChart(inventory.byCategory || []);
    _renderGateVolumeChart(qcLogistics);
    _renderPayrollTrendChart(payrollTrend);
    _renderQcStatsCard(qcLogistics);
}

/** Export BI dashboard financials + inventory category data to Excel. */
export function exportBIDataToExcel() {
    if (!auth.isSuperAdmin()) {
        alert('BI export is restricted to SUPERADMIN.');
        return;
    }

    const data = [
        { section: 'Financials - Monthly Trend', metric: '', value: '' },
        ...(window.__biLastData?.financials?.monthlyTrend || []).map(m => ({
            section: 'Financials - Monthly Trend',
            metric: `Revenue - ${m.month}`,
            value: m.revenue || 0
        })),
        ...(window.__biLastData?.financials?.monthlyTrend || []).map(m => ({
            section: 'Financials - Monthly Trend',
            metric: `Expenses - ${m.month}`,
            value: m.expenses || 0
        })),
        { section: '', metric: '', value: '' },
        { section: 'Financials - Totals', metric: 'Total Revenue', value: window.__biLastData?.financials?.totalRevenue || 0 },
        { section: 'Financials - Totals', metric: 'Total Expenses', value: window.__biLastData?.financials?.totalExpenses || 0 },
        { section: 'Financials - Totals', metric: 'Net Profit', value: window.__biLastData?.financials?.netProfit || 0 },
        { section: '', metric: '', value: '' },
        { section: 'Inventory - By Category', metric: '', value: '' },
        ...(window.__biLastData?.inventory?.byCategory || []).map(c => ({
            section: 'Inventory - By Category',
            metric: `Value - ${c.category}`,
            value: c.value || 0
        })),
        { section: '', metric: '', value: '' },
        { section: 'Inventory - Summary', metric: 'Stock Value', value: window.__biLastData?.inventory?.stockValue || 0 },
        { section: 'Inventory - Summary', metric: 'Total Units', value: window.__biLastData?.inventory?.totalUnits || 0 },
        { section: 'Inventory - Summary', metric: 'Total Items', value: window.__biLastData?.inventory?.totalItems || 0 },
        { section: 'Inventory - Summary', metric: 'Low Stock Items', value: window.__biLastData?.inventory?.lowStock || 0 },
        { section: '', metric: '', value: '' },
        { section: 'QC & Logistics', metric: 'QC Pass Rate (%)', value: window.__biLastData?.qcLogistics?.qcPassRate || 0 },
        { section: 'QC & Logistics', metric: 'Total Inspections', value: window.__biLastData?.qcLogistics?.totalInspections || 0 },
        { section: 'QC & Logistics', metric: 'Total Passed', value: window.__biLastData?.qcLogistics?.totalPassed || 0 },
        { section: 'QC & Logistics', metric: 'Total Rejected', value: window.__biLastData?.qcLogistics?.totalRejected || 0 },
        { section: 'QC & Logistics', metric: 'Inward Volume', value: window.__biLastData?.qcLogistics?.inwardVolume || 0 },
        { section: 'QC & Logistics', metric: 'Outward Volume', value: window.__biLastData?.qcLogistics?.outwardVolume || 0 }
    ].filter(row => row.section !== '' || row.metric !== '' || row.value !== '');

    try {
        exportToExcel({
            data,
            sheetName: 'BI Dashboard',
            filename: 'bi_dashboard_export'
        });
    } catch (error) {
        notifyApiFailure('Exporting BI data to Excel', error);
    }
}

// ── KPI Cards ────────────────────────────────────────────────────────────────
function _renderKpiCards(financials, inventory, qcLogistics) {
    const el = document.getElementById('biKpiGrid');
    if (!el) return;

    const profit = financials.netProfit || 0;
    const profitColor = profit >= 0 ? '#16a34a' : '#dc2626';
    const profitIcon = profit >= 0
        ? '<i class="fa-solid fa-arrow-trend-up" style="color:#16a34a;"></i>'
        : '<i class="fa-solid fa-arrow-trend-down" style="color:#dc2626;"></i>';

    el.innerHTML = [
        kpiCard({
            icon: 'fa-solid fa-sack-dollar',
            label: 'Total Revenue (CRM Sales)',
            value: fmtPKR(financials.totalRevenue),
            sub: `Net Profit: <strong>${profitIcon} ${profit >= 0 ? '' : '&minus;'}${fmtPKR(Math.abs(profit))}</strong>`,
            color: '#16a34a'
        }),
        kpiCard({
            icon: 'fa-solid fa-receipt',
            label: 'Total Expenses (PO + Payroll)',
            value: fmtPKR(financials.totalExpenses),
            sub: `Procurement + HR combined`,
            color: '#dc2626'
        }),
        kpiCard({
            icon: 'fa-solid fa-boxes-stacked',
            label: 'Live Inventory Value',
            value: fmtPKR(inventory.stockValue),
            sub: `${(inventory.byCategory || []).length} categories`,
            color: '#0284c7'
        }),
        kpiCard({
            icon: 'fa-solid fa-clipboard-check',
            label: 'QC First-Pass Yield',
            value: fmtPct(qcLogistics.qcPassRate),
            sub: `${qcLogistics.totalInspections || 0} inspections · ${qcLogistics.totalRejected || 0} units rejected`,
            color: qcLogistics.qcPassRate >= 90 ? '#0d9488' : '#d97706'
        })
    ].join('');
}

// ── Chart: Monthly Revenue vs Expenses ───────────────────────────────────────
function _renderIncomeExpenseChart(monthlyTrend) {
    destroyChart('incomeExpense');
    const canvas = document.getElementById('chartIncomeExpense');
    if (!canvas || typeof window.Chart === 'undefined') return;

    const labels  = monthlyTrend.map(d => d.month);
    const revenue = monthlyTrend.map(d => d.revenue || 0);
    const expenses= monthlyTrend.map(d => d.expenses || 0);

    _charts.incomeExpense = new window.Chart(canvas, {
        type: 'bar',
        data: {
            labels,
            datasets: [
                {
                    label: 'Revenue (PKR)',
                    data: revenue,
                    backgroundColor: 'rgba(22, 163, 74, 0.75)',
                    borderColor: '#16a34a',
                    borderWidth: 1,
                    borderRadius: 4
                },
                {
                    label: 'Expenses (PKR)',
                    data: expenses,
                    backgroundColor: 'rgba(220, 38, 38, 0.65)',
                    borderColor: '#dc2626',
                    borderWidth: 1,
                    borderRadius: 4
                }
            ]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { position: 'top' },
                title: { display: false },
                tooltip: {
                    callbacks: {
                        label: ctx => ` ${ctx.dataset.label}: ${fmtPKR(ctx.parsed.y)}`
                    }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: {
                        callback: v => fmtPKR(v)
                    },
                    grid: { color: 'rgba(0,0,0,0.05)' }
                },
                x: { grid: { display: false } }
            }
        }
    });
}

// ── Chart: Inventory by Category (Doughnut) ──────────────────────────────────
function _renderInventoryCategoryChart(byCategory) {
    destroyChart('inventoryCategory');
    const canvas = document.getElementById('chartInventoryCategory');
    if (!canvas || typeof window.Chart === 'undefined') return;

    if (!byCategory.length) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = '14px sans-serif';
        ctx.fillStyle = '#94a3b8';
        ctx.textAlign = 'center';
        ctx.fillText('No inventory data', canvas.width / 2, canvas.height / 2);
        return;
    }

    const PALETTE = [
        '#0284c7', '#16a34a', '#d97706', '#7c3aed',
        '#dc2626', '#0d9488', '#db2777', '#ea580c',
        '#6366f1', '#059669'
    ];

    // Size slices by stock VALUE (qty × unit price), straight from the
    // backend's byCategory aggregation. Fallback to units for older payloads.
    const hasValue = byCategory.some(c => typeof c.value === 'number');
    const labels = byCategory.map(c => c.category);
    const values = byCategory.map(c => (hasValue ? (c.value || 0) : (c.units || 0)));
    const colors = byCategory.map((_, i) => PALETTE[i % PALETTE.length]);

    _charts.inventoryCategory = new window.Chart(canvas, {
        type: 'doughnut',
        data: {
            labels,
            datasets: [{
                data: values,
                backgroundColor: colors,
                borderColor: '#ffffff',
                borderWidth: 2,
                hoverOffset: 6
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            cutout: '62%',
            plugins: {
                legend: {
                    position: 'right',
                    labels: { padding: 14, font: { size: 11 } }
                },
                tooltip: {
                    callbacks: {
                        label: ctx => hasValue
                            ? ` ${ctx.label}: PKR ${ctx.parsed.toLocaleString(undefined, { maximumFractionDigits: 2 })} (${(byCategory[ctx.dataIndex] && byCategory[ctx.dataIndex].units ? byCategory[ctx.dataIndex].units.toLocaleString() : '0')} units)`
                            : ` ${ctx.label}: ${ctx.parsed.toLocaleString()} units`
                    }
                }
            }
        }
    });
}

// ── Chart: Gate Inward vs Outward Volume (Horizontal Bar) ────────────────────
function _renderGateVolumeChart(qcLogistics) {
    destroyChart('gateVolume');
    const canvas = document.getElementById('chartGateVolume');
    if (!canvas || typeof window.Chart === 'undefined') return;

    const inward  = qcLogistics.inwardVolume  || 0;
    const outward = qcLogistics.outwardVolume || 0;

    _charts.gateVolume = new window.Chart(canvas, {
        type: 'bar',
        data: {
            labels: ['Gate Passes'],
            datasets: [
                {
                    label: `Inward (${inward})`,
                    data: [inward],
                    backgroundColor: 'rgba(2, 132, 199, 0.8)',
                    borderColor: '#0284c7',
                    borderWidth: 1,
                    borderRadius: 6
                },
                {
                    label: `Outward (${outward})`,
                    data: [outward],
                    backgroundColor: 'rgba(234, 88, 12, 0.8)',
                    borderColor: '#ea580c',
                    borderWidth: 1,
                    borderRadius: 6
                }
            ]
        },
        options: {
            indexAxis: 'y',
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { position: 'top' },
                tooltip: {
                    callbacks: { label: ctx => ` ${ctx.dataset.label.split('(')[0].trim()}: ${ctx.parsed.x} passes` }
                }
            },
            scales: {
                x: { beginAtZero: true, ticks: { stepSize: 1 }, grid: { color: 'rgba(0,0,0,0.05)' } },
                y: { grid: { display: false } }
            }
        }
    });
}

// ── Chart: Payroll Spend Trend (Line) ────────────────────────────────────────
function _renderPayrollTrendChart(payrollTrend) {
    destroyChart('payrollTrend');
    const canvas = document.getElementById('chartPayrollTrend');
    if (!canvas || typeof window.Chart === 'undefined') return;

    if (!payrollTrend.length) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = '14px sans-serif';
        ctx.fillStyle = '#94a3b8';
        ctx.textAlign = 'center';
        ctx.fillText('No payroll runs yet', canvas.width / 2, canvas.height / 2);
        return;
    }

    const labels = payrollTrend.map(r => r.period || '');
    const values = payrollTrend.map(r => r.totalNet || 0);

    _charts.payrollTrend = new window.Chart(canvas, {
        type: 'line',
        data: {
            labels,
            datasets: [{
                label: 'Net Payroll (PKR)',
                data: values,
                borderColor: '#7c3aed',
                backgroundColor: 'rgba(124, 58, 237, 0.08)',
                pointBackgroundColor: '#7c3aed',
                pointRadius: 5,
                pointHoverRadius: 7,
                fill: true,
                tension: 0.35
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: {
                legend: { position: 'top' },
                tooltip: {
                    callbacks: { label: ctx => ` Net Pay: ${fmtPKR(ctx.parsed.y)}` }
                }
            },
            scales: {
                y: {
                    beginAtZero: true,
                    ticks: { callback: v => fmtPKR(v) },
                    grid: { color: 'rgba(0,0,0,0.05)' }
                },
                x: { grid: { display: false } }
            }
        }
    });
}

// ── QC Stats Card (text metrics, not a chart) ────────────────────────────────
function _renderQcStatsCard(qcLogistics) {
    const el = document.getElementById('biQcStatsBody');
    if (!el) return;

    const rate = Number(qcLogistics.qcPassRate || 0);
    const barW = Math.min(100, Math.max(0, rate)).toFixed(1);
    const barColor = rate >= 90 ? '#16a34a' : rate >= 70 ? '#d97706' : '#dc2626';

    el.innerHTML = `
        <div class="bi-qc-row">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-vials"></i> Total Inspections</span>
            <span class="bi-qc-metric-val">${qcLogistics.totalInspections || 0}</span>
        </div>
        <div class="bi-qc-row">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-circle-check" style="color:#16a34a;"></i> Units Passed</span>
            <span class="bi-qc-metric-val" style="color:#16a34a;">${qcLogistics.totalPassed || 0}</span>
        </div>
        <div class="bi-qc-row">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-circle-xmark" style="color:#dc2626;"></i> Units Rejected</span>
            <span class="bi-qc-metric-val" style="color:#dc2626;">${qcLogistics.totalRejected || 0}</span>
        </div>
        <div class="bi-qc-row">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-gauge-high"></i> First-Pass Yield</span>
            <span class="bi-qc-metric-val" style="color:${barColor}; font-weight:700;">${rate.toFixed(1)}%</span>
        </div>
        <div class="bi-qc-progress-wrap" title="${rate.toFixed(1)}% first-pass yield">
            <div class="bi-qc-progress-bar" style="width:${barW}%; background:${barColor};"></div>
        </div>
        <div class="bi-qc-row" style="margin-top:8px;">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-truck-arrow-right" style="color:#0284c7;"></i> Gate Inward Passes</span>
            <span class="bi-qc-metric-val" style="color:#0284c7;">${qcLogistics.inwardVolume || 0}</span>
        </div>
        <div class="bi-qc-row">
            <span class="bi-qc-metric-label"><i class="fa-solid fa-truck-arrow-left" style="color:#ea580c;"></i> Gate Outward Passes</span>
            <span class="bi-qc-metric-val" style="color:#ea580c;">${qcLogistics.outwardVolume || 0}</span>
        </div>`;
}
