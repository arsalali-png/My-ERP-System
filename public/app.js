/* ==========================================================================
 * ARSAL ERP SYSTEM - app.js (APPLICATION SHELL / ENTRY POINT)
 * --------------------------------------------------------------------------
 * This file no longer contains business logic. It is the single ES-module
 * entry point loaded by index.html (<script type="module" src="app.js">) and
 * it does exactly four jobs:
 *
 *   1. Import all feature modules & controllers.
 *   2. Own the app-shell concerns: navigation (switchTab), dashboard boot
 *      (launchDashboard), permission-driven UI, tenant header, full data
 *      sync, and "render everything".
 *   3. Wire the event bus (modules/events.js) so a data mutation in one
 *      module re-renders every other dependent view - controllers never
 *      import each other.
 *   4. Register every handler used by the inline onclick/ onsubmit attributes
 *      in index.html (and in dynamically rendered rows) onto window, because
 *      ES module scope is private by default.
 *
 * MODULE MAP (public/modules/):
 *      api.js     - HTTP layer        (fetch wrappers, endpoints, tokens)
 *      store.js   - state cache       (server mirror arrays, safe accessor)
 *      auth.js    - session + RBAC    (login/logout/checkSession, guards)
 *      events.js  - pub/sub bus       (cross-module re-render fan-out)
 *      controllers/*.js - per-module DOM handlers + renderers
 * ========================================================================== */

import * as auth from './modules/auth.js';
import * as store from './modules/store.js';
import { events, EVENTS } from './modules/events.js';
import { notifyApiFailure } from './modules/api.js';

import * as gateCtl from './modules/controllers/gateController.js';
import * as inventoryCtl from './modules/controllers/inventoryController.js';
import * as procurementCtl from './modules/controllers/procurementController.js';
import * as qcCtl from './modules/controllers/qcController.js';
import * as reportsCtl from './modules/controllers/reportsController.js';
import * as superAdminCtl from './modules/controllers/superAdminController.js';
import * as accountsCtl from './modules/controllers/accountsController.js';
import * as crmCtl from './modules/controllers/crmController.js';
import * as hrCtl from './modules/controllers/hrController.js';
import * as notificationsCtl from './modules/controllers/notificationController.js';
import * as biCtl from './modules/controllers/biController.js';
import * as salesCtl from './modules/controllers/salesController.js';
import * as userCtl from './modules/controllers/userController.js';
import * as productionCtl from './modules/controllers/productionController.js';
import * as starchCtl from './modules/controllers/starchProductionController.js';
import * as salesDispCtl from './modules/controllers/salesDispatchController.js';
import * as maintCtl from './modules/controllers/maintenanceController.js';
import * as financeCtl from './modules/controllers/financeController.js';
import * as finCtl from './modules/controllers/financeCenterController.js';
import * as fleetCtl from './modules/controllers/fleetController.js';
import * as ehsCtl from './modules/controllers/ehsController.js';
import * as commCtl from './modules/controllers/commController.js';
import * as alertCtl from './modules/controllers/alertScannerController.js';
import * as labCtl from './modules/controllers/labController.js';
import * as cornCtl from './modules/controllers/cornController.js';
import * as attendanceCtl from './modules/controllers/attendanceController.js';
import * as securityCtl from './modules/controllers/securityController.js';
import * as exportCtl from './modules/controllers/exportController.js';
import * as rndCtl from './modules/controllers/rndController.js';

// ===========================================================================
// 1. SHELL CONCERNS: NAVIGATION
// ===========================================================================

/**
 * Navigation controller. The Super Admin panel is hidden via CSS for normal
 * users, but the view can still be activated by calling switchTab('superadmin')
 * directly from the console - so the route itself is checked here.
 */
/**
 * Corn Procurement portal: Sample Man ('corn_sample'), Warehouse ('warehouse'),
 * Lab ('lab_requisition' / 'lab_head') and Weighbridge/Gate ('gate').
 */
function canOpenSecurityView() {
    const user = auth.getCurrentUser();
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const e = user.editRights || [];
    const r = user.rights || [];
    return ['security', 'security_view', 'visitor_checkin', 'badge_issue', 'contractor_approve', 'gate', 'ehs'].some(k => e.includes(k) || r.includes(k));
}

function canOpenExportView() {
    const user = auth.getCurrentUser();
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const e = user.editRights || [];
    const r = user.rights || [];
    // Export Manager / Doc Officer + Sales + Warehouse + Finance + SUPERADMIN
    return ['export', 'export_view', 'export_head', 'pi_approve', 'shipment_clear', 'pi_create', 'doc_prepare', 'sales', 'sales_view', 'inventory', 'inventory_view', 'warehouse', 'accounts', 'finance'].some(k => e.includes(k) || r.includes(k));
}

function canOpenRndView() {
    const user = auth.getCurrentUser();
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const e = user.editRights || [];
    const r = user.rights || [];
    // R&D Manager / Food Technologist + Lab QC + Production + Sales + SUPERADMIN
    return ['rnd', 'rnd_view', 'rnd_head', 'formula_approve', 'capa_close', 'trial_create', 'capa_log', 'lab_head', 'production', 'production_view', 'sales', 'sales_view'].some(k => e.includes(k) || r.includes(k));
}

function canOpenCornView() {
    const user = auth.getCurrentUser();
    if (!user) return false;
    if (user.role === 'SUPERADMIN') return true;
    const e = user.editRights || [];
    const r = user.rights || [];
    return e.includes('corn_sample') || e.includes('warehouse') || e.includes('lab_requisition') || e.includes('lab_head') || r.includes('gate') || r.includes('warehouse');
}

function switchTab(tabName) {
    if (tabName === 'superadmin' && !auth.canOpenSuperAdminView()) return;
    if (tabName === 'procurement' && !auth.canOpenProcurementView()) return;
    if (tabName === 'qc' && !auth.canOpenQCView()) return;
    if (tabName === 'bi' && !auth.canOpenBIView()) return;
    if (tabName === 'lab' && !auth.canOpenLabView()) return;
    if (tabName === 'corn' && !canOpenCornView()) return;
    if (tabName === 'tracker' && !canOpenCornView()) return;
    if (tabName === 'inventory' && !auth.canOpenStoreView()) return;
    if (tabName === 'security' && !canOpenSecurityView()) return;
    if (tabName === 'export' && !canOpenExportView()) return;
    if (tabName === 'rnd' && !canOpenRndView()) return;
    if (tabName === 'reports' && !auth.canOpenReportsView()) return;

    document.querySelectorAll('.view-panel').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));

    const tabMap = {
        'launcher': ['viewLauncher', 'navLauncher'],
        'attendance': ['viewAttendance', 'navAttendance'],
        'superadmin': ['viewSuperAdmin', 'navSuperAdmin'],
        'gate': ['viewGate', 'navGate'],
        'inventory': ['viewInventory', 'navInventory'],
        'procurement': ['viewProcurement', 'navProcurement'],
        'qc': ['viewQC', 'navQC'],
        'reports': ['viewReports', 'navReports'],
        'accounts': ['viewAccounts', 'navAccounts'],
        'crm': ['viewCRM', 'navCRM'],
        'hr': ['viewHR', 'navHR'],
        'sales': ['viewSales', 'navSales'],
        'users': ['viewUsers', 'navUsers'],
        'production': ['viewProduction', 'navProduction'],
        'productionStarch': ['viewProductionStarch', 'navProductionStarch'],
        'salesDispatch': ['viewSalesDispatch', 'navSalesDispatch'],
        'maintenance': ['viewMaintenance', 'navMaintenance'],
        'financeCenter': ['viewFinanceCenter', 'navFinanceCenter'],
        'fleet': ['viewFleet', 'navFleet'],
        'ehs': ['viewEHS', 'navEHS'],
        'comm': ['viewComm', 'navComm'],
        'alert': ['viewAlert', 'navAlert'],
        'security': ['viewSecurity', 'navSecurity'],
        'export': ['viewExport', 'navExport'],
        'rnd': ['viewRnd', 'navRnd'],
        'bi': ['viewBI', 'navBI'],
        'finance': ['viewFinance', 'navFinance'],
        'lab': ['viewLab', 'navLab'],
        'corn': ['viewCorn', 'navCorn'],
        'tracker': ['viewSampleTracker', 'navSampleTracker']
    };

    if (tabMap[tabName]) {
        document.getElementById(tabMap[tabName][0]).classList.add('active');
        let navEl = document.getElementById(tabMap[tabName][1]);
        if (navEl) navEl.classList.add('active');
    }

    if (tabName === 'hr') {
        // Open the Employee Master & Directory sub-panel by default (Part 1).
        hrCtl.switchHRTab('master');
    }
    if (tabName === 'attendance') {
        // Fresh fetch on every open so the punch card and the HR master sheet
        // (if the viewer holds the 'hr' right) show the live state.
        attendanceCtl.renderMyAttendance();
        attendanceCtl.renderPlantAttendance('att');
        attendanceCtl.renderUserLeaveQueue('att');
        hrCtl.loadMyPayslips();
        hrCtl.loadMyLoans();
    }
    if (tabName === 'sales') {
        salesCtl.switchSalesTab('customers');
    }
    if (tabName === 'users') {
        userCtl.loadUsers();
    }
    if (tabName === 'production') {
        productionCtl.switchProductionTab('boms');
    }
    if (tabName === 'productionStarch') {
        starchCtl.renderStarch();
    }
    if (tabName === 'salesDispatch') {
        salesDispCtl.renderSalesDispatch();
    }
    if (tabName === 'maintenance') {
        maintCtl.renderMaintenance();
    }
    if (tabName === 'financeCenter') {
        finCtl.renderFinanceCenter();
    }
    if (tabName === 'fleet') {
        fleetCtl.renderFleet();
    }
    if (tabName === 'ehs') {
        ehsCtl.renderEHS();
    }
    if (tabName === 'comm') {
        commCtl.renderComm();
    }
    if (tabName === 'alert') {
        alertCtl.renderAlert();
    }
    if (tabName === 'finance') {
        financeCtl.switchFinanceTab('match');
    }
    if (tabName === 'finance') {
        financeCtl.renderFinance();
    }
    if (tabName === 'lab') {
        // Fresh fetch of the workflow state on every open.
        labCtl.renderLab();
    }
    if (tabName === 'corn') {
        // Fresh fetch of the corn token workflow on every open.
        cornCtl.renderCorn();
    }
    if (tabName === 'tracker') {
        // Live multi-sampler command board: fresh token state on every open.
        cornCtl.loadCornTokens().then(() => cornCtl.renderSampleTracker());
    }
    if (tabName === 'superadmin') {
        // Supplier Quality Scorecard lives on the Super Admin dashboard too.
        cornCtl.renderSupplierScorecard();
    }
    if (tabName === 'gate') {
        // FEATURE 3: refresh the "Link Purchase Order (PO #)" dropdown with the
        // live ordered / received / remaining quantities.
        gateCtl.loadGatePoOptions();
        gateCtl.renderGateEntries();
        gateCtl.renderOutwardEntries();
    }
    if (tabName === 'security') {
        securityCtl.renderSecurityTab();
    }
    if (tabName === 'export') {
        exportCtl.renderExportTab();
    }
    if (tabName === 'rnd') {
        rndCtl.renderRndTab();
    }
    if (tabName === 'inventory') {
        inventoryCtl.renderStoreSummary();
        inventoryCtl.refreshLabRequisitionCache();
        // Store -> Procurement purchase demand bridge (out-of-stock items).
        inventoryCtl.loadStoreDemands();
        // External inward workflow views (MATCO: gate feed + QC arrivals).
        inventoryCtl.renderPendingGateArrivals();
        inventoryCtl.renderGateFeed();
        // Part 4: pending HR exit clearances awaiting store asset clearance.
        inventoryCtl.renderPendingExitClearances();
        // Export Patch 2: approved PIs awaiting container stuffing (bilal).
        exportCtl.renderStuffingQueue('invExpStuffingQueueBody');
    }
    if (tabName === 'procurement') {
        // 5-tab Procurement Command Center: fresh vendors, rates, CS, POs,
        // demands and GRN readiness, then render + apply granular RBAC.
        procurementCtl.openProcurementCommandCenter();
    }
    if (tabName === 'qc') {
        // Re-opens with the queue refreshed; an open inspection form stays open.
        qcCtl.renderQC();
    }
    if (tabName === 'reports') {
        // Re-open on the page the user was last looking at, not page 1.
        reportsCtl.renderDepartmentReports(reportsCtl.getCurrentReportPage() || 1);
    }
    if (tabName === 'bi') {
        // Fresh fetch on every open so the executive always sees live figures.
        biCtl.renderBI();
    }
}

// ===========================================================================
// 2. SHELL CONCERNS: PERMISSION-DRIVEN UI + TENANT HEADER
// ===========================================================================

function setupTenantHeader() {
    let tenantArea = document.getElementById('tenantArea');
    const user = auth.getCurrentUser();
    if (!user || !tenantArea) return;

    if (user.role === 'SUPERADMIN') {
        let selectHTML = `<label><i class="fa-solid fa-building"></i> Company: </label><select id="activeTenantSelect">`;
        store.get('companies').forEach(comp => { selectHTML += `<option value="${comp}">${comp}</option>`; });
        selectHTML += `</select>`;
        tenantArea.innerHTML = selectHTML;
    } else {
        tenantArea.innerHTML = `<span class="tenant-badge"><i class="fa-solid fa-building"></i> Company: ${user.company} | Dept: ${user.dept || 'General'}</span>`;
    }
}

function applyPermissionsUI() {
    const user = auth.getCurrentUser();
    if (!user) return;
    const isStoreAdmin = auth.isStoreAdmin();

    // STORE ISOLATION - Inventory & Store + Department Reports are hidden
    // from sessions holding no store-relevant right (e.g. sampleman,
    // 'corn_sample' only). Mirrors the backend's requireStoreAccess guard.
    const canStore = auth.hasStoreAccess();
    document.getElementById('navInventory').style.display = canStore ? 'flex' : 'none';
    document.getElementById('cardInventory').style.display = canStore ? 'block' : 'none';
    const navReports = document.getElementById('navReports');
    if (navReports) navReports.style.display = canStore ? 'flex' : 'none';

    // Procurement - SUPERADMIN or staff holding the full 'procurement' edit
    // right (e.g. Adeel, the Procurement user). Matches the backend's
    // requireEditRight guards on the demands + procurement routers.
    const canPurchase = user.role === 'SUPERADMIN'
        || (user.editRights && user.editRights.includes('procurement'))
        || (user.rights && user.rights.includes('procurement'));
    document.getElementById('navProcurement').style.display = canPurchase ? 'flex' : 'none';
    document.getElementById('cardProcurement').style.display = canPurchase ? 'block' : 'none';

    // Quality Control - SUPERADMIN or holders of the 'qc' / 'qc_view' right
    // (e.g. the Lab Head). Matches the backend's requireAnyRight('qc','qc_view')
    // guard on the /api/v1/qc routes.
    const canQC = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('qc') || user.rights.includes('qc_view')));
    document.getElementById('navQC').style.display = canQC ? 'flex' : 'none';
    document.getElementById('cardQC').style.display = canQC ? 'block' : 'none';

    // HR & Payroll - visible only to SUPERADMIN or staff holding the 'hr' right.
    // The backend guards every HR endpoint behind requireRight('hr'), so these
    // must stay in agreement. Non-HR staff should not even see the launcher entry.
    const canHR = user.role === 'SUPERADMIN' || (user.rights && user.rights.includes('hr'));
    document.getElementById('navHR').style.display = canHR ? 'flex' : 'none';
    document.getElementById('cardHR').style.display = canHR ? 'block' : 'none';

    // Sales & Orders - visible only to SUPERADMIN or staff holding the 'sales' right.
    // The backend guards every sales endpoint behind requireRight('sales'), so
    // these must stay in agreement. Non-sales staff should not even see the
    // launcher entry.
    const canSales = user.role === 'SUPERADMIN' || (user.rights && user.rights.includes('sales'));
    document.getElementById('navSales').style.display = canSales ? 'flex' : 'none';
    document.getElementById('cardSales').style.display = canSales ? 'block' : 'none';

    // User Management & RBAC - SUPERADMIN exclusive (matches the backend's
    // requireSuperAdmin guard on every /api/v1/users route).
    const canUsers = user.role === 'SUPERADMIN';
    document.getElementById('navUsers').style.display = canUsers ? 'flex' : 'none';
    document.getElementById('cardUsers').style.display = canUsers ? 'block' : 'none';

    // Production & Manufacturing - visible only to SUPERADMIN or staff holding
    // the 'production' right. Matches the backend's requireRight('production')
    // guard on every /api/v1/production route.
    const canProduction = user.role === 'SUPERADMIN' || (user.rights && user.rights.includes('production'));
    document.getElementById('navProduction').style.display = canProduction ? 'flex' : 'none';
    document.getElementById('cardProduction').style.display = canProduction ? 'block' : 'none';

    const canProductionStarch = user.role === 'SUPERADMIN' || (user.rights && user.rights.includes('production'));
    const navProductionStarch = document.getElementById('navProductionStarch');
    const cardProductionStarch = document.getElementById('cardProductionStarch');
    if (navProductionStarch) navProductionStarch.style.display = canProductionStarch ? 'flex' : 'none';
    if (cardProductionStarch) cardProductionStarch.style.display = canProductionStarch ? 'block' : 'none';

    const canSalesDispatch = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('sales') || user.rights.includes('warehouse') || user.rights.includes('gate')));
    const navSalesDispatch = document.getElementById('navSalesDispatch');
    const cardSalesDispatch = document.getElementById('cardSalesDispatch');
    if (navSalesDispatch) navSalesDispatch.style.display = canSalesDispatch ? 'flex' : 'none';
    if (cardSalesDispatch) cardSalesDispatch.style.display = canSalesDispatch ? 'block' : 'none';

    const canMaintenance = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('maintenance') || user.rights.includes('production') || user.rights.includes('inventory') || user.rights.includes('warehouse')));
    const navMaintenance = document.getElementById('navMaintenance');
    const cardMaintenance = document.getElementById('cardMaintenance');
    if (navMaintenance) navMaintenance.style.display = canMaintenance ? 'flex' : 'none';
    if (cardMaintenance) cardMaintenance.style.display = canMaintenance ? 'block' : 'none';

    const canFinanceCenter = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('finance') || user.rights.includes('accounts')));
    const navFinanceCenter = document.getElementById('navFinanceCenter');
    const cardFinanceCenter = document.getElementById('cardFinanceCenter');
    if (navFinanceCenter) navFinanceCenter.style.display = canFinanceCenter ? 'flex' : 'none';
    if (cardFinanceCenter) cardFinanceCenter.style.display = canFinanceCenter ? 'block' : 'none';

    const canFleet = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('fleet') || user.rights.includes('warehouse') || user.rights.includes('sales') || user.rights.includes('gate')));
    const navFleet = document.getElementById('navFleet');
    const cardFleet = document.getElementById('cardFleet');
    if (navFleet) navFleet.style.display = canFleet ? 'flex' : 'none';
    if (cardFleet) cardFleet.style.display = canFleet ? 'block' : 'none';

    const canEHS = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('ehs') || user.rights.includes('lab_head') || user.rights.includes('lab_requisition') || user.rights.includes('maintenance')));
    const navEHS = document.getElementById('navEHS');
    const cardEHS = document.getElementById('cardEHS');
    if (navEHS) navEHS.style.display = canEHS ? 'flex' : 'none';
    if (cardEHS) cardEHS.style.display = canEHS ? 'block' : 'none';

    // Noticeboard is universal for all authenticated users.
    const navComm = document.getElementById('navComm');
    const cardComm = document.getElementById('cardComm');
    if (navComm) navComm.style.display = 'flex';
    if (cardComm) cardComm.style.display = 'block';

    // QR Scanner & Alert Center - gatekeeper, sample man, warehouse, EHS,
    // maintenance, procurement, sales, finance & SUPERADMIN operational access.
    const canAlert = user.role === 'SUPERADMIN'
        || (user.rights && (user.rights.includes('gate') || user.rights.includes('corn_sample') || user.rights.includes('warehouse')
            || user.rights.includes('ehs') || user.rights.includes('maintenance') || user.rights.includes('procurement')
            || user.rights.includes('sales') || user.rights.includes('accounts') || user.rights.includes('finance') || user.rights.includes('dispatch_plan')));
    const navAlert = document.getElementById('navAlert');
    const cardAlert = document.getElementById('cardAlert');
    if (navAlert) navAlert.style.display = canAlert ? 'flex' : 'none';
    if (cardAlert) cardAlert.style.display = canAlert ? 'block' : 'none';

    // Security & Gate Pass Management - CSO (majid.sec), gate supervisor
    // (bilal.guard), Gatekeeper (ahmad), EHS (tariq.ehs) & SUPERADMIN.
    const canSecurity = canOpenSecurityView();
    const navSecurity = document.getElementById('navSecurity');
    const cardSecurity = document.getElementById('cardSecurity');
    if (navSecurity) navSecurity.style.display = canSecurity ? 'flex' : 'none';
    if (cardSecurity) cardSecurity.style.display = canSecurity ? 'block' : 'none';
    // Export & International Trade - usman.export, hina.doc, imran.sales, bilal, farhan.cfo & SUPERADMIN.
    const canExport = canOpenExportView();
    const navExport = document.getElementById('navExport');
    const cardExport = document.getElementById('cardExport');
    if (navExport) navExport.style.display = canExport ? 'flex' : 'none';
    if (cardExport) cardExport.style.display = canExport ? 'block' : 'none';
    // R&D & Customer CAPA - dr.kamran.rnd, sara.rnd, nadeem.tahir, faisal.prod, imran.sales & SUPERADMIN.
    const canRnd = canOpenRndView();
    const navRnd = document.getElementById('navRnd');
    const cardRnd = document.getElementById('cardRnd');
    if (navRnd) navRnd.style.display = canRnd ? 'flex' : 'none';
    if (cardRnd) cardRnd.style.display = canRnd ? 'block' : 'none';
    // Patch 3: Tab 4 CNIC Blacklist strictly for majid.sec (blacklist_manage) & SUPERADMIN.
    const canBlacklistManage = (user.role === 'SUPERADMIN') || (user.rights || []).includes('blacklist_manage');
    const secTab4 = document.getElementById('secTab4');
    if (secTab4) secTab4.style.display = canBlacklistManage ? '' : 'none';

    // Finance & Accounts - visible only to SUPERADMIN or staff holding the
    // 'accounts' right. Matches the backend's requireRight('accounts') guard on
    // every /api/v1/finance route.
    const canFinance = user.role === 'SUPERADMIN' || (user.rights && user.rights.includes('accounts'));
    document.getElementById('navFinance').style.display = canFinance ? 'flex' : 'none';
    document.getElementById('cardFinance').style.display = canFinance ? 'block' : 'none';

    // Lab Department portal - granular RBAC demo: lab assistants
    // ('lab_requisition'), lab heads ('lab_head') and view-only staff
    // ('inventory_view' / 'production_view') get the portal; nobody else does.
    const canLab = user.role === 'SUPERADMIN'
        || (user.editRights && (user.editRights.includes('lab_requisition') || user.editRights.includes('lab_head')))
        || (user.rights && (user.rights.includes('lab_requisition') || user.rights.includes('lab_head') || user.rights.includes('inventory_view') || user.rights.includes('production_view')));
    const navLab = document.getElementById('navLab');
    const cardLab = document.getElementById('cardLab');
    if (navLab) navLab.style.display = canLab ? 'flex' : 'none';
    if (cardLab) cardLab.style.display = canLab ? 'block' : 'none';

    // Internal Requisition / Purchase Demand forms - store, lab, warehouse,
    // gate, accounts & admin staff only. A portal user whose ONLY right is
    // 'corn_sample' (e.g. sampleman) never sees the creation forms or the
    // demand panels inside the Inventory view.
    const canRequisition = user.role === 'SUPERADMIN'
        || (user.editRights && (user.editRights.includes('inventory')
            || user.editRights.includes('lab_requisition') || user.editRights.includes('lab_head')
            || user.editRights.includes('warehouse') || user.editRights.includes('gate')
            || user.editRights.includes('accounts') || user.editRights.includes('procurement')))
        || (user.viewRights && (user.viewRights.includes('inventory_view')));
    const reqFormCard = document.getElementById('reqFormCard');
    if (reqFormCard) reqFormCard.style.display = canRequisition ? 'block' : 'none';
    const purchaseDemandsCard = document.getElementById('purchaseDemandsCard');
    if (purchaseDemandsCard) purchaseDemandsCard.style.display = canRequisition ? 'block' : 'none';

    // Corn Procurement & Weighbridge - Sample Man, Warehouse Manager, Lab,
    // Weighbridge/Gate or SUPERADMIN. Matches the backend's /api/v1/corn guards.
    const canCorn = user.role === 'SUPERADMIN'
        || (user.editRights && (user.editRights.includes('corn_sample') || user.editRights.includes('warehouse') || user.editRights.includes('lab_requisition') || user.editRights.includes('lab_head')))
        || (user.rights && (user.rights.includes('gate') || user.rights.includes('warehouse')));
    const navCorn = document.getElementById('navCorn');
    if (navCorn) navCorn.style.display = canCorn ? 'flex' : 'none';

    // SAMPLE & VEHICLE TRACKER - every 'corn_sample' right holder (sampleman
    // today, any future sample men created by Admin) gets the dedicated
    // multi-sampler command board in the sidebar and on the launcher.
    const canCornSample = user.role === 'SUPERADMIN'
        || (user.rights && user.rights.includes('corn_sample'));
    const navTracker = document.getElementById('navSampleTracker');
    const cardTracker = document.getElementById('cardSampleTracker');
    if (navTracker) navTracker.style.display = canCornSample ? 'flex' : 'none';
    if (cardTracker) cardTracker.style.display = canCornSample ? 'block' : 'none';

    // SAMPLE-COLLECTION ISOLATION: a corn-only session (sampleman) sees ONLY
    // App Launcher / My Attendance / Sample & Vehicle Tracker in the sidebar -
    // no Core Operations, Analytics, System Departments or Module Rights
    // headers above empty space, and no duplicate generic Corn portal entry.
    const isCornOnly = user.role !== 'SUPERADMIN'
        && Array.isArray(user.rights) && user.rights.length > 0
        && user.rights.every((r) => r === 'corn_sample');
    if (navCorn) {
        navCorn.style.display = (canCorn && !isCornOnly) ? 'flex' : 'none';
        const cornLabel = navCorn.querySelector('span');
        if (cornLabel) cornLabel.textContent = 'Corn Procurement';
    }
    document.querySelectorAll('.nav-section-title').forEach((el) => {
        el.style.display = isCornOnly ? 'none' : '';
    });

    // Department Reports card: only sessions with store/report access.
    const cardReports = document.getElementById('cardReports');
    if (cardReports) cardReports.style.display = canStore ? 'block' : 'none';

    document.querySelectorAll('.admin-store-only').forEach(el => {
        el.style.display = isStoreAdmin ? '' : 'none';
    });

    if (user.role === 'SUPERADMIN') {
        document.getElementById('navSuperAdmin').style.display = 'flex';
        document.getElementById('cardSuperAdmin').style.display = 'block';
        document.querySelectorAll('.dept-item').forEach(el => el.style.display = 'flex');
        document.querySelectorAll('.dept-card').forEach(el => el.style.display = 'block');

        // BI Dashboard: SUPERADMIN exclusive
        const navBI = document.getElementById('navBI');
        const cardBI = document.getElementById('cardBI');
        if (navBI) navBI.style.display = 'flex';
        if (cardBI) cardBI.style.display = 'block';
    } else {
        document.getElementById('navSuperAdmin').style.display = 'none';
        document.getElementById('cardSuperAdmin').style.display = 'none';

        // Hide BI Dashboard for non-superadmin
        const navBI = document.getElementById('navBI');
        const cardBI = document.getElementById('cardBI');
        if (navBI) navBI.style.display = 'none';
        if (cardBI) cardBI.style.display = 'none';

        document.querySelectorAll('.dept-item').forEach(el => {
            let dept = el.getAttribute('data-dept');
            if (dept !== 'inventory') {
                el.style.display = (user.rights && user.rights.includes(dept)) ? 'flex' : 'none';
            }
        });

        document.querySelectorAll('.dept-card').forEach(el => {
            let dept = el.getAttribute('data-dept');
            if (dept !== 'inventory') {
                el.style.display = (user.rights && user.rights.includes(dept)) ? 'block' : 'none';
            }
        });
    }

    renderDynamicSidebar();
}

function renderDynamicSidebar() {
    let container = document.getElementById('dynamicSidebarDepts');
    if (!container) return;
    const user = auth.getCurrentUser();
    if (!user) { container.innerHTML = ''; return; }

    container.innerHTML = '';

    // STORE ISOLATION: the dynamic "{dept} Dept" entry deep-links into the
    // Inventory & Store view - sessions without store access (sampleman)
    // get no entry at all, keeping their sidebar to Launcher / Attendance /
    // Corn Sample Collection only.
    if (!auth.hasStoreAccess()) return;

    if (user.role === 'SUPERADMIN') {
        store.get('departments').forEach(d => {
            container.innerHTML += `<a href="#" class="nav-item" onclick="switchTab('inventory')"><i class="fa-solid fa-sitemap"></i> <span>${d} Dept</span></a>`;
        });
    } else if (user.dept) {
        container.innerHTML = `<a href="#" class="nav-item active" onclick="switchTab('inventory')"><i class="fa-solid fa-sitemap"></i> <span>${user.dept} Dept</span></a>`;
    }
}

// ===========================================================================
// 3. SHELL CONCERNS: BOOT + FULL RENDER + SYNC
// ===========================================================================

/** Renders every view from the current cache (used after boot and full sync). */
function renderAllData() {
    superAdminCtl.renderCompanies();
    superAdminCtl.renderDepartments();
    superAdminCtl.renderUsers();
    inventoryCtl.renderInventory();
    gateCtl.renderGateEntries();
    gateCtl.renderOutwardEntries();
    inventoryCtl.renderRequisitions();
    procurementCtl.renderProcurement();
    qcCtl.renderQC();
    reportsCtl.renderDepartmentReports();
    accountsCtl.renderAccounts();
    crmCtl.renderCRM();
    hrCtl.renderHR();
    attendanceCtl.renderMyAttendance();
    inventoryCtl.renderStoreSummary();
    // Interconnected-module views.
    notificationsCtl.renderNotifications();
    hrCtl.renderPayroll();
    hrCtl.renderAttendancePanel();
    hrCtl.renderLeaves();
    salesCtl.renderSales();
    reportsCtl.renderDeptLogs();
    userCtl.renderUsers();
    productionCtl.renderProduction();
    financeCtl.renderFinance();
    labCtl.renderLab();
    cornCtl.renderCorn();
    cornCtl.renderSampleTracker();
}

function launchDashboard() {
    // The login overlay is visible by default in the markup, so every entry
    // point into the app must hide it - not just handleLogin(). Without this a
    // restored session shows the dashboard *behind* the login box.
    let loginModal = document.getElementById('loginModal');
    if (loginModal) loginModal.style.display = 'none';

    const user = auth.getCurrentUser();
    if (!user) return;

    document.getElementById('mainApp').style.display = 'flex';
    document.getElementById('displayUser').innerText = user.username;
    document.getElementById('displayRole').innerText = user.role + (user.dept ? ` (${user.dept})` : '');

    setupTenantHeader();
    applyPermissionsUI();
    renderAllData();
    // Landing view: store-isolated sessions skip the launcher (whose store
    // cards they cannot open) - the Sample Man lands straight on his
    // "Sample Collection & Unloading Monitor" corn portal; any other
    // right-less session lands on the universal attendance widget.
    if (!auth.hasStoreAccess()) {
        // Sample Man (corn-only): land DIRECTLY on the Live Vehicle & Sample
        // Tracking Command Board - never the generic App Launcher.
        switchTab(auth.hasEditRight('corn_sample') ? 'tracker' : 'attendance');
        // Live gate-arrival poll keeps the popup banner + queue current.
        cornCtl.startCornGatePolling();
    } else {
        cornCtl.stopCornGatePolling();
        switchTab('launcher');
    }
    notificationsCtl.startNotificationPolling();
}

/**
 * Application entry point. checkSession() owns the whole startup sequence: it
 * validates the stored token first, and only an authenticated caller triggers
 * the bulk data load - then emits AUTH_SESSION_READY, which launches the
 * dashboard below. Loading data here instead would fire many authenticated
 * GETs before login and get 401s back on every cold visit.
 */
async function bootstrapApplication() {
    await auth.checkSession();
}

/**
 * "Sync & Refresh" button - re-fetches every collection from the backend and
 * re-renders the UI. This is a true server round-trip, not a local re-read.
 */
async function handleDataSync() {
    store.invalidate();      // force a fresh pull from the server

    try {
        await store.loadAll();
        renderAllData();
        alert("Data synchronized successfully!");
    } catch (error) {
        console.error('[Arsal ERP] Data sync failed.', error);
        notifyApiFailure('Data synchronization', error);
    }
}

// ===========================================================================
// 4. EVENT WIRING: DATA MUTATIONS -> DEPENDENT VIEWS
// --------------------------------------------------------------------------
// Controllers announce mutations on the bus; the shell decides what to
// re-render. All render calls per tick are coalesced through a Set, so an
// event cascade (e.g. gate accept firing STORE + GATE + INVOICES) still leads
// to at most ONE call of each shared renderer per animation frame.
// ===========================================================================

const pendingRenders = new Set();
let flushScheduled = false;

function scheduleRender(renderFn) {
    pendingRenders.add(renderFn);
    if (flushScheduled) return;
    flushScheduled = true;
    setTimeout(function flush() {
        flushScheduled = false;
        const batch = Array.from(pendingRenders);
        pendingRenders.clear();
        batch.forEach(fn => { try { fn(); } catch (e) { console.error('[Arsal ERP][UI] Render failed.', e); } });
    }, 0);
}

// One shared reference per renderer so the Set can de-duplicate them.
const renderInventoryViews = () => inventoryCtl.renderInventory();          // grid + store summary
const renderStoreSummary = () => inventoryCtl.renderStoreSummary();
const renderRequisitions = () => inventoryCtl.renderRequisitions();
const renderGateInward = () => gateCtl.renderGateEntries();
const renderGateOutward = () => gateCtl.renderOutwardEntries();
const refreshReports = () => reportsCtl.resetReportsPage();                 // server-paginated feed, back to page 1
const renderDeptLogs = () => reportsCtl.renderDeptLogs();
const renderAccounts = () => accountsCtl.renderAccounts();
const renderCRM = () => crmCtl.renderCRM();
const renderHR = () => hrCtl.renderHR();
const renderPayroll = () => hrCtl.renderPayroll();
const renderAttendancePanel = () => hrCtl.renderAttendancePanel();
const renderLeaves = () => hrCtl.renderLeaves();
const renderSales = () => salesCtl.renderSales();
const renderProcurement = () => procurementCtl.renderProcurement();
const renderUsers = () => userCtl.renderUsers();
const renderProduction = () => productionCtl.renderProduction();
const renderFinance = () => financeCtl.renderFinance();
const renderQCModule = () => qcCtl.renderQC();
const refreshBell = () => notificationsCtl.refreshNotifications();
// Lab portal + internal requisitions queue.
const renderLabModule = () => labCtl.renderLab();
const renderCornModule = () => cornCtl.renderCorn();
const renderInternalRequisitions = () => inventoryCtl.renderInternalRequisitions();
// External inward workflow views (MATCO: gate feed + QC arrivals).
const renderPendingGateArrivals = () => inventoryCtl.renderPendingGateArrivals();
const renderGateFeed = () => inventoryCtl.renderGateFeed();
// BI: refresh only if the panel is currently visible (avoids a hidden background fetch)
const refreshBI = () => {
    const biPanel = document.getElementById('viewBI');
    if (biPanel && biPanel.classList.contains('active')) biCtl.renderBI();
};

events.on(EVENTS.STORE_CHANGED, () => {
    // Stock changed: grid + KPIs, gate acceptance badges ("Exists [code]"),
    // and the analytics-backed reports feed.
    scheduleRender(renderInventoryViews);
    scheduleRender(renderGateInward);
    scheduleRender(refreshReports);
    scheduleRender(refreshBI);
});

events.on(EVENTS.REQUISITIONS_CHANGED, (payload) => {
    scheduleRender(renderRequisitions);
    scheduleRender(inventoryCtl.renderHeadApprovalQueue);   // QC Lab Head queue
    scheduleRender(renderInventoryViews);   // issued stock changed quantities
    scheduleRender(refreshReports);
    if (payload && (payload.issued || payload.confirmed
        || payload.status === 'Completed_Received' || payload.status === 'Completed & Verified')) {
        scheduleRender(refreshBell);        // issuance + receipt confirmation generate alerts
    }
});

events.on(EVENTS.GATE_CHANGED, (payload) => {
    if (payload && payload.scope === 'outward') {
        scheduleRender(renderGateOutward);
    } else {
        scheduleRender(renderGateInward);
        scheduleRender(renderInventoryViews);   // acceptance queues match inventory codes
        // External inward workflow: a pass moved between Gate / QC / Store.
        scheduleRender(renderPendingGateArrivals);
        scheduleRender(renderGateFeed);
        scheduleRender(renderLabModule);        // the Lab QC panel shares the same feed
    }
    scheduleRender(refreshReports);
});

events.on(EVENTS.INVOICES_CHANGED, () => {
    scheduleRender(renderAccounts);
    scheduleRender(refreshBell);
    scheduleRender(refreshBI);
});

events.on(EVENTS.PROCUREMENTS_CHANGED, () => {
    scheduleRender(renderProcurement);
});

events.on(EVENTS.QC_CHANGED, () => {
    // The inspect transaction touched gate passes, stock and Finance too - the
    // GATE_CHANGED / STORE_CHANGED / INVOICES_CHANGED emits commit those
    // re-renders separately; this listener only keeps the QC panels current.
    scheduleRender(renderQCModule);
    scheduleRender(refreshBI);
});

events.on(EVENTS.CRM_CHANGED, () => {
    scheduleRender(renderCRM);
    scheduleRender(refreshBell);
    scheduleRender(refreshBI);
});

events.on(EVENTS.HR_CHANGED, () => {
    scheduleRender(renderHR);
});

events.on(EVENTS.ATTENDANCE_CHANGED, () => {
    scheduleRender(renderAttendancePanel);
    scheduleRender(() => attendanceCtl.renderMyAttendance());
    scheduleRender(() => attendanceCtl.renderPlantAttendance('att'));
});

events.on(EVENTS.LEAVES_CHANGED, () => {
    scheduleRender(renderLeaves);
    scheduleRender(() => attendanceCtl.renderUserLeaveQueue('att'));
    scheduleRender(() => attendanceCtl.renderMyAttendance());
    scheduleRender(renderHR);     // leave balances are shown in employee table
});

events.on(EVENTS.SALES_CHANGED, () => {
    scheduleRender(() => salesCtl.renderOrders());
    scheduleRender(renderInventoryViews);
    scheduleRender(renderAccounts);
    scheduleRender(refreshBell);
    scheduleRender(refreshBI);
});

events.on(EVENTS.EXPENSES_CHANGED, () => {
    scheduleRender(renderExpenses);
    scheduleRender(renderLedgerSummary);
    scheduleRender(renderAccounts);
    scheduleRender(refreshBI);
});

events.on(EVENTS.LAB_REQUISITION_CHANGED, (payload) => {
    // Workflow step done: refresh the lab portal, the store's internal
    // requisitions queue and (on issuance) the stock-dependent views + bell.
    scheduleRender(renderLabModule);
    scheduleRender(renderInternalRequisitions);
    scheduleRender(refreshBell);
    if (payload && payload.status === 'Issued_Pending_Acceptance') {
        scheduleRender(renderInventoryViews);
        scheduleRender(refreshReports);
        scheduleRender(refreshBI);
    }
});

events.on(EVENTS.PURCHASE_DEMAND_CHANGED, (payload) => {
    // MATCO Stage 1: a purchase demand moved along its chain - refresh the Lab
    // portal (assistant cart/tracker + head approval queue), Procurement's
    // dashboard and the bell (new notifications were raised server-side).
    scheduleRender(renderLabModule);
    scheduleRender(renderProcurement);
    scheduleRender(refreshBell);
});

events.on(EVENTS.CORN_TOKEN_CHANGED, () => {
    // Corn workflow step done: refresh the whole corn portal, the Lab's live
    // Gate Corn Arrivals queue + bell (holds, weights and vouchers raise
    // notifications server-side), and the multi-sampler tracker board.
    scheduleRender(renderCornModule);
    scheduleRender(cornCtl.renderSampleTracker);
    scheduleRender(labCtl.renderCornArrivalsQueue);
    scheduleRender(refreshBell);
});

events.on(EVENTS.PRODUCTION_CHANGED, () => {
    // Production completion touched stock - refresh Inventory, gate badges,
    // BI dashboard, and everything else that depends on stock levels.
    scheduleRender(renderInventoryViews);
    scheduleRender(refreshBI);
    scheduleRender(renderProduction);
});

events.on(EVENTS.USER_CHANGED, () => {
    scheduleRender(renderUsers);
    scheduleRender(refreshBI);
});

events.on(EVENTS.PAYROLL_CHANGED, () => {
    scheduleRender(renderPayroll);
    scheduleRender(renderAccounts);            // salary voucher booked in Finance
    scheduleRender(refreshBell);
    scheduleRender(refreshBI);
});

events.on(EVENTS.LOGS_CHANGED, () => {
    scheduleRender(renderDeptLogs);
});

events.on(EVENTS.NOTIFICATIONS_REFRESH, () => {
    scheduleRender(refreshBell);
});

// --- Auth lifecycle ---------------------------------------------------------
events.on(EVENTS.AUTH_SIGNED_IN, launchDashboard);
events.on(EVENTS.AUTH_SESSION_READY, launchDashboard);
events.on(EVENTS.AUTH_LOGGED_OUT, () => {
    notificationsCtl.stopNotificationPolling();
    cornCtl.stopCornGatePolling();
});

// ===========================================================================
// 5. GLOBAL REGISTRATION (inline handlers in index.html / rendered HTML)
// --------------------------------------------------------------------------
// index.html was authored with inline onsubmit= / onclick= / oninput=
// attributes - that behavior is preserved verbatim. ES modules are scoped, so
// every externally referenced handler must be re-exposed on window exactly
// once, here. This is the ONLY module that is allowed to touch `window`.
// ===========================================================================

// ===========================================================================
// PASSWORD VISIBILITY TOGGLE (eye icon)
// -------------------------------------------------------------------------
// Generic helper used by the login form and the Super Admin user forms:
// swaps the input between 'password' and 'text' and flips the icon.
// ===========================================================================
window.togglePasswordVisibility = function (inputId, iconId) {
    const input = document.getElementById(inputId);
    const icon = document.getElementById(iconId);
    if (!input) return;
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    if (icon) {
        icon.classList.toggle('fa-eye', showing);
        icon.classList.toggle('fa-eye-slash', !showing);
    }
};

Object.assign(window, {    // Shell
    switchTab,
    handleDataSync,

    // auth.js
    handleLogin: auth.handleLogin,
    handleLogout: auth.handleLogout,

    // Gate module
    switchGateTab: gateCtl.switchGateTab,
    checkGateItemExists: gateCtl.checkGateItemExists,
    loadGatePoOptions: gateCtl.loadGatePoOptions,
    onGatePoLinkChange: gateCtl.onGatePoLinkChange,
    handleGateEntrySubmit: gateCtl.handleGateEntrySubmit,
    acceptGateInward: gateCtl.acceptGateInward,
    acceptDepartmentInward: gateCtl.acceptDepartmentInward,
    toggleOutwardReturnDate: gateCtl.toggleOutwardReturnDate,
    handleOutwardSubmit: gateCtl.handleOutwardSubmit,
    markOutwardReturned: gateCtl.markOutwardReturned,
    printInwardSlip: gateCtl.printInwardSlip,
    printOutwardSlip: gateCtl.printOutwardSlip,
    // Admin-only historical transaction governance (edit / delete)
    openEditGateInward: gateCtl.openEditGateInward,
    closeEditGateInward: gateCtl.closeEditGateInward,
    saveGateInwardEdit: gateCtl.saveGateInwardEdit,
    deleteGateInward: gateCtl.deleteGateInward,
    openEditGateOutward: gateCtl.openEditGateOutward,
    closeEditGateOutward: gateCtl.closeEditGateOutward,
    saveGateOutwardEdit: gateCtl.saveGateOutwardEdit,
    deleteGateOutward: gateCtl.deleteGateOutward,

    // Inventory / Store module
    handleInventorySubmit: inventoryCtl.handleInventorySubmit,
    resetStoreForm: inventoryCtl.resetStoreForm,
    filterStoreCategory: inventoryCtl.filterStoreCategory,
    renderInventory: inventoryCtl.renderInventory,
    adjustStock: inventoryCtl.adjustStock,
    editStoreItem: inventoryCtl.editStoreItem,
    deleteStoreItem: inventoryCtl.deleteStoreItem,
    handleRequisitionSubmit: inventoryCtl.handleRequisitionSubmit,
    approveDepartmentRequisition: inventoryCtl.approveDepartmentRequisition,
    rejectDepartmentRequisition: inventoryCtl.rejectDepartmentRequisition,
    confirmDepartmentReceipt: inventoryCtl.confirmDepartmentReceipt,
    reportDepartmentIssue: inventoryCtl.reportDepartmentIssue,
    issueRequisitionItem: inventoryCtl.issueRequisitionItem,
    acceptDepartmentItem: inventoryCtl.acceptDepartmentItem,
    printIssuanceSlip: inventoryCtl.printIssuanceSlip,
    exportInventoryToExcel: inventoryCtl.exportInventoryToExcel,

    // Procurement Command Center (5 tabs, granular RBAC)
    loadProcurementData: procurementCtl.loadProcurementData,
    renderProcurement: procurementCtl.renderProcurement,
    openProcurementCommandCenter: procurementCtl.openProcurementCommandCenter,
    switchProcTab: procurementCtl.switchProcTab,
    buildCSFromDemand: procurementCtl.buildCSFromDemand,
    onCSDemandChange: procurementCtl.onCSDemandChange,
    recalcCS: procurementCtl.recalcCS,
    submitComparativeStatement: procurementCtl.submitComparativeStatement,
    approveCS: procurementCtl.approveCS,
    rejectCS: procurementCtl.rejectCS,
    onPOSelectCS: procurementCtl.onPOSelectCS,
    addProcPoLine: procurementCtl.addProcPoLine,
    removeProcPoLine: procurementCtl.removeProcPoLine,
    submitProcurementPO: procurementCtl.submitProcurementPO,
    createPOFromCS: procurementCtl.createPOFromCS,
    approvePOHead: procurementCtl.approvePOHead,
    approvePOSuperAdmin: procurementCtl.approvePOSuperAdmin,
    rejectPO: procurementCtl.rejectPO,
    printProcurementPO: procurementCtl.printProcurementPO,
    closePoPrint: procurementCtl.closePoPrint,
    printPoDocument: procurementCtl.printPoDocument,
    deriveCornTon: procurementCtl.deriveCornTon,
    lockDailyRates: procurementCtl.lockDailyRates,
    onboardProcurementVendor: procurementCtl.onboardProcurementVendor,
    setVendorStatus: procurementCtl.setVendorStatus,
    verifyGrn: procurementCtl.verifyGrn,
    // Legacy shims (old purchase-demand section)
    loadPurchaseDemands: procurementCtl.loadPurchaseDemands,
    renderPurchaseDemands: procurementCtl.renderPurchaseDemands,
    orderPurchaseDemand: procurementCtl.orderPurchaseDemand,

    // Quality Control checkpoint
    openQcForm: qcCtl.openQcForm,
    cancelQcForm: qcCtl.cancelQcForm,
    submitQcInspection: qcCtl.submitQcInspection,
    updateQcPreview: qcCtl.updateQcPreview,
    addQcRejectReason: qcCtl.addQcRejectReason,
    removeQcRejectReason: qcCtl.removeQcRejectReason,
    exportQCInspectionsToExcel: qcCtl.exportQCInspectionsToExcel,

    // Super Admin module
    addCompany: superAdminCtl.addCompany,
    addDepartment: superAdminCtl.addDepartment,
    createUser: superAdminCtl.createUser,
    deleteUser: superAdminCtl.deleteUser,
    openEditUser: superAdminCtl.openEditUser,
    closeEditUser: superAdminCtl.closeEditUser,
    saveUserEdits: superAdminCtl.saveUserEdits,

    // Reports module
    renderDepartmentReports: reportsCtl.renderDepartmentReports,

    // Finance module
    addInvoice: accountsCtl.addInvoice,
    markInvoicePaid: accountsCtl.markInvoicePaid,

    // CRM module
    addCRMLead: crmCtl.addCRMLead,
    closeCRMDeal: crmCtl.closeCRMDeal,

    // Sales & Orders module
    addCustomer:          salesCtl.addCustomer,
    renderCustomers:      salesCtl.renderCustomers,
    populateCustomerSelect: salesCtl.populateCustomerSelect,
    resetSalesCart:       salesCtl.resetSalesCart,
    addSalesOrderLine:    salesCtl.addSalesOrderLine,
    removeSalesOrderLine: salesCtl.removeSalesOrderLine,
    salesLineField:       salesCtl.salesLineField,
    updateSalesLine:      salesCtl.updateSalesLine,
    createSalesOrder:     salesCtl.createSalesOrder,
    dispatchOrder:        salesCtl.dispatchOrder,
    downloadSalesInvoicePDF: salesCtl.downloadSalesInvoicePDF,
    switchSalesTab:       salesCtl.switchSalesTab,

    // HR module
    addEmployee:          hrCtl.addEmployee,
    addEmployeeMaster:     hrCtl.addEmployeeMaster,
    addLoan:              hrCtl.addLoan,
    generatePayroll:      hrCtl.generatePayroll,
    loadMyLoans:          hrCtl.loadMyLoans,
    renderWarnings:       hrCtl.renderWarnings,
    issueWarning:         hrCtl.issueWarning,
    initiateExit:         hrCtl.initiateExit,
    finalizeExit:         hrCtl.finalizeExit,
    storeClearExit:       hrCtl.storeClearExit,
    // Security & Gate Pass Management
    renderSecurityTab:    securityCtl.renderSecurityTab,
    secCheckIn:           securityCtl.secCheckIn,
    secCheckOut:          securityCtl.secCheckOut,
    secApproveContractor: securityCtl.secApproveContractor,
    secRegisterContractor: securityCtl.secRegisterContractor,
    secEhsInduction: securityCtl.secEhsInduction,
    secContractorGateIn: securityCtl.secContractorGateIn,
    secContractorGateOut: securityCtl.secContractorGateOut,
    switchSecurityTab: securityCtl.switchSecurityTab,
    secAddPatrol: securityCtl.secAddPatrol,
    secAddBlacklist: securityCtl.secAddBlacklist,
    // Export & International Trade
    renderExportTab: exportCtl.renderExportTab,
    expCreatePI: exportCtl.expCreatePI,
    expApprovePI: exportCtl.expApprovePI,
    expConfirmStuffed: exportCtl.expConfirmStuffed,
    expGateOut: exportCtl.expGateOut,
    expPrintCommercialInvoice: exportCtl.expPrintCommercialInvoice,
    expRealize: exportCtl.expRealize,
    renderRealization: exportCtl.renderRealization,
    // R&D & Customer CAPA
    renderRndTab: rndCtl.renderRndTab,
    rndCreateTrial: rndCtl.rndCreateTrial,
    rndApproveFormula: rndCtl.rndApproveFormula,
    switchRndTab: rndCtl.switchRndTab,
    rndCreateCapa: rndCtl.rndCreateCapa,
    rndMarkAction: rndCtl.rndMarkAction,
    rndCloseCapa: rndCtl.rndCloseCapa,
    switchExportTab: exportCtl.switchExportTab,
    secRemoveBlacklist: securityCtl.secRemoveBlacklist,
    runPayroll:           hrCtl.runPayroll,
    printSalarySlip:      hrCtl.printSalarySlip,
    downloadPayslipPDF:   hrCtl.downloadPayslipPDF,
    switchHRTab:          hrCtl.switchHRTab,
    rotateShift:          hrCtl.rotateShift,
    loadBulkFloor:        hrCtl.loadBulkFloor,
    saveBulkFloor:        hrCtl.saveBulkFloor,
    renderLeaveQuotaQueue: hrCtl.renderLeaveQuotaQueue,
    openEditEmployeeModal:hrCtl.openEditEmployeeModal,
    closeHrModal:         hrCtl.closeHrModal,
    saveEmployeeEdit:     hrCtl.saveEmployeeEdit,
    renderLeaves:         hrCtl.renderLeaves,

    // Employee Attendance, Shift & Leave Management (universal widget +
    // HR/Admin Plant Attendance Master Sheet)
    punchIn:              attendanceCtl.punchIn,
    punchOut:             attendanceCtl.punchOut,
    openLeaveModal:       attendanceCtl.openLeaveModal,
    closeLeaveModal:      attendanceCtl.closeLeaveModal,
    submitLeave:          attendanceCtl.submitLeave,
    renderMyAttendance:   attendanceCtl.renderMyAttendance,
    renderPlantAttendance:attendanceCtl.renderPlantAttendance,
    renderUserLeaveQueue: attendanceCtl.renderUserLeaveQueue,
    decideUserLeave:      attendanceCtl.decideUserLeave,
    openAttendanceEdit:   attendanceCtl.openAttendanceEdit,
    closeAttendanceModal: attendanceCtl.closeAttendanceModal,
    saveAttendanceOverride: attendanceCtl.saveAttendanceOverride,

    // User Management module
    loadUsers:            userCtl.loadUsers,
    renderUsers:          userCtl.renderUsers,
    openUserModal:        userCtl.openUserModal,
    closeUserModal:       userCtl.closeUserModal,
    toggleUserRights:     userCtl.toggleUserRights,
    saveUser:             userCtl.saveUser,
    deleteUser:           userCtl.deleteUser,

    // Production & Manufacturing module
    resetBomDraft:        productionCtl.resetBomDraft,
    addBomLine:           productionCtl.addBomLine,
    removeBomLine:        productionCtl.removeBomLine,
    createBOM:            productionCtl.createBOM,
    renderBOMs:           productionCtl.renderBOMs,
    createProductionOrder: productionCtl.createProductionOrder,
    completeProductionOrder: productionCtl.completeProductionOrder,
    switchProductionTab:  productionCtl.switchProductionTab,
    renderProduction:     productionCtl.renderProduction,

    // Production & Milling (Starch) module
    starchCtl:            starchCtl,
    // Sales & Dispatch module
    salesDispCtl:         salesDispCtl,
    // Plant Maintenance module
    maintCtl:             maintCtl,
    // Finance Center module
    finCtl:               finCtl,
    // Fleet module
    fleetCtl:             fleetCtl,
    // EHS module
    ehsCtl:               ehsCtl,
    // Communications module
    commCtl:              commCtl,
    // Automated WhatsApp / Email Alert Engine & Mobile QR Scanner module
    alertCtl:             alertCtl,
    renderStarch:         starchCtl.renderStarch,
    switchStarchTab:      starchCtl.switchTab,
    createStarchBatch:     starchCtl.createBatch,
    createStarchBoilerLog: starchCtl.createBoilerLog,
    passStarchQC:         starchCtl.passQC,
    holdStarchQC:         starchCtl.holdQC,
    approveStarchBatch:    starchCtl.approveBatch,

    // Finance & Accounts module
    addExpense:           financeCtl.addExpense,
    renderExpenses:       financeCtl.renderExpenses,
    deleteExpense:        financeCtl.deleteExpense,
    renderFinance:        financeCtl.renderFinance,
    renderLedgerSummary:  financeCtl.renderLedgerSummary,
    switchFinanceTab:     financeCtl.switchFinanceTab,

    // Lab Department portal (granular RBAC workflow + QC checkpoint)
    addLabReqEntry:              labCtl.addLabReqEntry,
    removeLabReqEntry:           labCtl.removeLabReqEntry,
    submitLabRequisition:        labCtl.submitLabRequisition,
    approveLabRequisition:       labCtl.approveLabRequisition,
    rejectLabRequisition:        labCtl.rejectLabRequisition,
    markLabRequisitionReceived:  labCtl.markLabRequisitionReceived,
    acceptGateSample:            labCtl.acceptGateSample,
    clearGateQc:                 labCtl.clearGateQc,
    renderLab:                   labCtl.renderLab,
    renderCornArrivalsQueue:     labCtl.renderCornArrivalsQueue,
    testCornSample1FromLab:      labCtl.testCornSample1FromLab,
    addDemandEntry:              labCtl.addDemandEntry,
    removeDemandEntry:           labCtl.removeDemandEntry,
    submitPurchaseDemand:        labCtl.submitPurchaseDemand,
    approvePurchaseDemand:       labCtl.approvePurchaseDemand,
    loadPurchaseDemands:         labCtl.loadPurchaseDemands,

    // Corn Procurement, 2-Stage QC & Weighbridge (Starch Division)
    logCornTruck:                cornCtl.logCornTruck,
    openBulkArrivalModal:        cornCtl.openBulkArrivalModal,
    closeBulkArrivalModal:       cornCtl.closeBulkArrivalModal,
    submitBulkArrival:           cornCtl.submitBulkArrival,
    collectSampleForLab:         cornCtl.collectSampleForLab,
    renderSamplemanGateQueue:    cornCtl.renderSamplemanGateQueue,
    renderSampleTracker:         cornCtl.renderSampleTracker,
    renderGateBulkArrivals:      cornCtl.renderGateBulkArrivals,
    testCornSample1:             cornCtl.testCornSample1,
    enterCornGrossWeight:        cornCtl.enterCornGrossWeight,
    allocateCornSpot:            cornCtl.allocateCornSpot,
    completeCornUnloading:       cornCtl.completeCornUnloading,
    triggerCornHold:             cornCtl.triggerCornHold,
    resolveCornHold:             cornCtl.resolveCornHold,
    enterCornTareWeight:         cornCtl.enterCornTareWeight,
    cornGateOut:                 cornCtl.cornGateOut,
    cornVerifyGateOut:           cornCtl.cornVerifyGateOut,
    cornVerifyGateOutByToken:    cornCtl.cornVerifyGateOutByToken,
    closeCornGateOutModal:       cornCtl.closeCornGateOutModal,
    printCornSlip:               cornCtl.printCornSlip,
    closeCornSlipModal:          cornCtl.closeCornSlipModal,
    printCornSlipWindow:         cornCtl.printCornSlipWindow,
    renderCorn:                  cornCtl.renderCorn,
    loadCornTokens:              cornCtl.loadCornTokens,
    issueCornFifo:               cornCtl.issueCornFifo,
    lookupCornLot:               cornCtl.lookupCornLot,
    loadCornLots:                cornCtl.loadCornLots,
    toggleSupplierStatus:        cornCtl.toggleSupplierStatus,
    renderSupplierScorecard:     cornCtl.renderSupplierScorecard,
    renderSupplierRates:         cornCtl.renderSupplierRates,
    setSupplierRate:             cornCtl.setSupplierRate,
    renderMatchPayments:         financeCtl.renderMatchPayments,
    approveCornPayment:          financeCtl.approveCornPayment,

    // Store module - internal requisitions (Lab workflow step 3)
    issueLabRequisition:         inventoryCtl.issueLabRequisition,
    renderInternalRequisitions:  inventoryCtl.renderInternalRequisitions,
    receiveGateEntry:            inventoryCtl.receiveGateEntry,
    renderPendingGateArrivals:   inventoryCtl.renderPendingGateArrivals,
    renderGateFeed:              inventoryCtl.renderGateFeed,
    loadStoreDemands:            inventoryCtl.loadStoreDemands,
    submitStoreDemand:           inventoryCtl.submitStoreDemand,

    // BI module
    exportBIDataToExcel: biCtl.exportBIDataToExcel,

    // Notification bell
    toggleNotifDropdown: notificationsCtl.toggleNotifDropdown,
    acknowledgeNotification: notificationsCtl.acknowledgeNotification,
    acknowledgeAllNotifications: notificationsCtl.acknowledgeAllNotifications,

    // Toast notification
    showToast: (title, message, type = 'info') => {
        const container = document.getElementById('toastContainer');
        if (!container) return;
        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        const iconMap = {
            success: 'fa-circle-check',
            error: 'fa-circle-exclamation',
            warning: 'fa-triangle-exclamation',
            info: 'fa-info-circle'
        };
        toast.innerHTML = `
            <i class="fa-solid ${iconMap[type] || 'fa-info-circle'}"></i>
            <div class="toast-message">${title}</div>
            <div class="toast-close" onclick="this.parentElement.remove()"><i class="fa-solid fa-xmark"></i></div>
        `;
        container.appendChild(toast);
        setTimeout(() => toast.remove(), 3000);
    }
});

window.onload = async function () {
    await bootstrapApplication();
};
