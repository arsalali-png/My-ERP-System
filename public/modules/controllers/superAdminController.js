/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/superAdminController.js
 * --------------------------------------------------------------------------
 * Owns the "Super Admin Command Center" module (view #5 in index.html):
 *
 *   - Company / tenant registration        POST /api/v1/companies
 *   - Department master data               POST /api/v1/departments
 *   - User creation + rights assignment    POST /api/v1/users
 *   - User deletion                        DELETE /api/v1/users/:username
 *   - The lists/selects that mirror them
 *     (also feeds #reqDept in the inventory view and #newUserCompany etc.)
 *
 * Every action is SUPERADMIN-gated BEFORE any payload is built (auth.js).
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, recordUrl, normalizeNamedRecord, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireSuperAdmin, getCurrentUser } from '../auth.js';
import { emit, EVENTS } from '../events.js';

// SUPER ADMIN ACTIONS

const COMPANY_LIST_ID = 'companyList';

/** POST /api/v1/companies - the company is only added to the UI after the server confirms it. */
export async function addCompany(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Adding a company')) return;

    let compName = document.getElementById('newCompanyName').value.trim();
    if (!compName || store.findWhere('companies', c => c === compName)) return;

    try {
        const created = await apiCall(API_ENDPOINTS.companies, 'POST', { name: compName });
        // Prefer the server record (it may carry a generated id), fall back to the submitted name.
        store.push('companies', normalizeNamedRecord(created) || compName);

        document.getElementById('newCompanyName').value = '';

        // Companies appear in the tenant selector (app shell) too.
        emit(EVENTS.STORE_CHANGED, {});
        renderCompanies();
    } catch (error) {
        notifyApiFailure(`Adding company "${compName}"`, error);
    }
}

/** POST /api/v1/departments */
export async function addDepartment(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Adding a department')) return;

    let deptName = document.getElementById('newDeptName').value.trim();
    if (!deptName || store.findWhere('departments', d => d === deptName)) return;

    try {
        const created = await apiCall(API_ENDPOINTS.departments, 'POST', { name: deptName });
        store.push('departments', normalizeNamedRecord(created) || deptName);

        document.getElementById('newDeptName').value = '';
        renderDepartments();
        // Department master data feeds the sidebar + requisition department select.
        emit(EVENTS.STORE_CHANGED, {});
    } catch (error) {
        notifyApiFailure(`Adding department "${deptName}"`, error);
    }
}

// ===========================================================================
// RENDERERS
// ===========================================================================

export function renderCompanies() {
    // SINGLE-TENANT: the "Active System Companies" list was removed from the
    // Admin Panel. The hidden company select always carries exactly one entry
    // ('ALL') so every created user belongs to the single tenant.
    let compSelect = document.getElementById('newUserCompany');
    if(!compSelect) return;
    compSelect.innerHTML = `<option value="ALL">ALL (Matco Foods)</option>`;
    compSelect.value = 'ALL';
}

/**
 * Fallback department master list. Used when the DB has no Department
 * documents yet (a fresh deployment) so the requisition form's dropdown is
 * never empty.
 */
const DEFAULT_DEPARTMENTS = ['lab', 'store', 'gate', 'warehouse', 'procurement', 'production', 'hr'];

export function renderDepartments() {
    const deptList = document.getElementById('deptList');
    const deptSelect = document.getElementById('newUserDept');
    const reqDeptSelect = document.getElementById('reqDept');
    const user = getCurrentUser();

    // MASTER LIST of department names: the DB cache, else the fallback roster.
    const names = [...new Set(store.get('departments').filter(Boolean))];
    const source = names.length ? names : DEFAULT_DEPARTMENTS;
    const myDept = user && user.dept ? String(user.dept) : '';
    // The requester's own department always appears, even if not in the master.
    if (myDept && !source.includes(myDept)) source.unshift(myDept);

    const optionsHTML = source.map(d => `<option value="${d}">${d}</option>`).join('');

    // Every element is optional (each lives in a different portal); render
    // whichever exist - a regular user's Inventory view only has #reqDept.
    if (deptList) {
        deptList.innerHTML = source.map(d => `<li><i class="fa-solid fa-sitemap"></i> ${d}</li>`).join('');
    }
    if (deptSelect) {
        deptSelect.innerHTML = optionsHTML;
        if (myDept) deptSelect.value = myDept;
    }
    if (reqDeptSelect) {
        reqDeptSelect.innerHTML = optionsHTML;
        // Pre-select the logged-in user's own department (e.g. 'lab' for rehan).
        if (myDept) reqDeptSelect.value = myDept;
    }

    renderRightsCheckboxes();
}

/**
 * GRANULAR RBAC: every module gets TWO checkboxes - "View Only" (<key>_view)
 * and "Manage/Edit" (<key>). Module keys must match the User model enums.
 */
const GRANULAR_MODULES = [
    { key: 'gate', label: 'Gatekeeper' },
    { key: 'inventory', label: 'Store Management' },
    { key: 'accounts', label: 'Finance' },
    { key: 'crm', label: 'CRM' },
    { key: 'hr', label: 'HR' },
    { key: 'sales', label: 'Sales' },
    { key: 'procurement', label: 'Procurement' },
    { key: 'production', label: 'Production' },
    { key: 'lab_requisition', label: 'Lab Requisitions' },
    { key: 'lab_head', label: 'Lab Head Approval' }
];

function renderRightsCheckboxes() {
    let container = document.getElementById('rightsCheckboxGroup');
    if(!container) return;

    container.innerHTML = `
        <div style="width:100%; display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; font-size:12px; margin-bottom:4px;">
            <span></span>
            <strong style="color:#0284c7; text-align:center;">View Only</strong>
            <strong style="color:#16a34a; text-align:center;">Manage / Edit</strong>
        </div>
        ${GRANULAR_MODULES.map(m => `
            <div style="display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; margin:0 0 6px 0;">
                <span style="font-size:13px;">${m.label}</span>
                <label style="text-align:center; cursor:pointer;" title="View Only">
                    <input type="checkbox" name="ccRightView" value="${m.key}_view">
                </label>
                <label style="text-align:center; cursor:pointer;" title="Manage / Edit">
                    <input type="checkbox" name="ccRightEdit" value="${m.key}">
                </label>
            </div>
        `).join('')}
    `;
}

/**
 * POST /api/v1/users
 * The password is transmitted over the request body only; it is never written
 * to persistent storage. The backend must store a hash, not the raw value.
 */
export async function createUser(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Creating a user account')) return;

    let username = document.getElementById('newUsername').value.trim();
    let pass = document.getElementById('newUserPass').value.trim();
    let company = document.getElementById('newUserCompany').value;
    let dept = document.getElementById('newUserDept').value;

    // GRANULAR RBAC: collect view-only and manage/edit permission sets.
    const viewRights = Array.from(
        document.querySelectorAll('#rightsCheckboxGroup input[name="ccRightView"]:checked')
    ).map(b => b.value);
    const editRights = Array.from(
        new Set(Array.from(
            document.querySelectorAll('#rightsCheckboxGroup input[name="ccRightEdit"]:checked')
        ).map(b => b.value))
    );
    // Manage/Edit implies view access - keep the arrays consistent.
    const mergedViews = new Set(viewRights);
    editRights.forEach(key => mergedViews.add(`${key}_view`));

    if (!username || !pass) return;
    if (!/^[A-Za-z0-9._-]+$/.test(username)) {
        alert('Username must be 3-64 characters: letters, digits, . _ - only.');
        return;
    }
    if (pass.length < 6) {
        alert('Password must be at least 6 characters.');
        return;
    }

    try {
        const payload = {
            username,
            password: pass,
            company,
            dept,
            role: "USER",
            viewRights: Array.from(mergedViews),
            editRights
        };
        const created = await apiCall(API_ENDPOINTS.users, 'POST', payload);

        // Trust the server's representation of the new user when it sends one.
        store.push('users', created && typeof created === 'object' ? created : payload);

        document.getElementById('newUsername').value = '';
        document.getElementById('newUserPass').value = '';

        renderUsers();
        alert(`User "${username}" created successfully!`);
    } catch (error) {
        notifyApiFailure(`Creating user "${username}"`, error);
    }
}

export function renderUsers() {
    let tbody = document.getElementById('userTableBody');
    if(!tbody) return;
    tbody.innerHTML = '';

    store.get('users').forEach((u) => {
        const editRights = Array.isArray(u.editRights) ? u.editRights : [];
        const viewRights = Array.isArray(u.viewRights) ? u.viewRights : [];
        const rightsText = [
            editRights.length ? `<strong>Full:</strong> ${editRights.join(', ')}` : '',
            viewRights.length ? `<strong>View:</strong> ${viewRights.join(', ')}` : ''
        ].filter(Boolean).join('<br>') || 'None';
        tbody.innerHTML += `
            <tr>
                <td><strong>${u.username}</strong></td>
                <td>${u.company}</td>
                <td><span class="badge-tag badge-purple">${u.dept || 'N/A'}</span></td>
                <td style="font-size:11px;">${rightsText}</td>
                <td>${u.username !== 'arsal126'
            ? `<button onclick="openEditUser('${u.username}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; margin-right:6px;"><i class="fa-solid fa-user-pen"></i> Edit</button>
               <button onclick="deleteUser('${u.username}')" class="badge-tag badge-red" style="cursor:pointer; border:none;">Delete</button>`
            : '<span class="badge-tag badge-blue">Owner</span>'}</td>
            </tr>
        `;
    });
}

/** DELETE /api/v1/users/:username - the list row is removed only after the server confirms. */
export async function deleteUser(username) {
    if (!requireSuperAdmin('Deleting a user')) return;

    let user = store.findWhere('users', u => u.username === username);
    if (!user) return;
    if (!confirm(`Are you sure you want to delete user "${user.username}"?`)) return;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.users, 'users', user), 'DELETE');
        store.removeWhere('users', u => u === user);
        renderUsers();
    } catch (error) {
        notifyApiFailure(`Deleting user "${user.username}"`, error);
    }
}

// ===========================================================================
// EDIT USER (modal) - change company / department / granular rights without
// deleting and recreating the account. PUT /api/v1/users/:username keeps the
// existing password whenever the new-password field is left blank.
// ===========================================================================

/** Username currently loaded into the Edit User modal. */
let editingUsername = null;

/**
 * Opens the modal pre-filled from the cached user record (store cache is
 * hydrated from GET /api/v1/users, which returns the same granular fields the
 * server holds).
 */
export function openEditUser(username) {
    if (!requireSuperAdmin('Editing a user')) return;

    const user = store.findWhere('users', u => u.username === username);
    if (!user) return;
    editingUsername = username;

    document.getElementById('editUserTitle').textContent = username;

    // SINGLE-TENANT: company is permanently fixed to the single tenant.
    const companySel = document.getElementById('editUserCompany');
    const deptSel = document.getElementById('editUserDept');
    companySel.innerHTML = `<option value="ALL" selected>ALL (Matco Foods)</option>`;
    deptSel.innerHTML = store.get('departments').map(d =>
        `<option value="${d}" ${d === user.dept ? 'selected' : ''}>${d}</option>`).join('');
    if (deptSel && ![...deptSel.options].some(o => o.value === user.dept)) {
        deptSel.innerHTML += `<option value="${user.dept}" selected>${user.dept}</option>`;
    }

    document.getElementById('editUserPass').value = '';

    renderEditRightsCheckboxes(user);
    const modal = document.getElementById('editUserModal');
    modal.style.display = 'flex';
}

/** Closes the modal without changing anything. */
export function closeEditUser() {
    editingUsername = null;
    const modal = document.getElementById('editUserModal');
    if (modal) modal.style.display = 'none';
}

/**
 * Same two-checkbox granular UI as the creation form ("View Only" /
 * "Manage / Edit"), pre-ticked from the user's current rights.
 */
function renderEditRightsCheckboxes(user) {
    const container = document.getElementById('editRightsCheckboxGroup');
    if (!container) return;

    const viewSelected = new Set(Array.isArray(user.viewRights) ? user.viewRights : []);
    const editSelected = new Set(Array.isArray(user.editRights) ? user.editRights : []);

    container.innerHTML = `
        <div style="width:100%; display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; font-size:12px; margin-bottom:4px;">
            <span></span>
            <strong style="color:#0284c7; text-align:center;">View Only</strong>
            <strong style="color:#16a34a; text-align:center;">Manage / Edit</strong>
        </div>
        ${GRANULAR_MODULES.map(m => `
            <div style="display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; margin:0 0 6px 0;">
                <span style="font-size:13px;">${m.label}</span>
                <label style="text-align:center; cursor:pointer;" title="View Only">
                    <input type="checkbox" name="editRightView" value="${m.key}_view" ${viewSelected.has(`${m.key}_view`) ? 'checked' : ''}>
                </label>
                <label style="text-align:center; cursor:pointer;" title="Manage / Edit">
                    <input type="checkbox" name="editRightEdit" value="${m.key}" ${editSelected.has(m.key) ? 'checked' : ''}>
                </label>
            </div>
        `).join('')}
    `;
}

/**
 * Submits PUT /api/v1/users/:username, then refreshes the System Users List
 * from the server's authoritative response so updated rights show instantly.
 * An empty password field sends NO password -> the existing one is kept.
 */
export async function saveUserEdits(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Saving user changes')) return;
    if (!editingUsername) return;

    const user = store.findWhere('users', u => u.username === editingUsername);
    if (!user) return;

    const company = document.getElementById('editUserCompany').value;
    const dept = document.getElementById('editUserDept').value;
    const newPass = document.getElementById('editUserPass').value.trim();

    const viewRights = Array.from(
        document.querySelectorAll('#editRightsCheckboxGroup input[name="editRightView"]:checked')
    ).map(b => b.value);
    const editRights = Array.from(
        document.querySelectorAll('#editRightsCheckboxGroup input[name="editRightEdit"]:checked')
    ).map(b => b.value);
    // Manage/Edit implies view access - keep the arrays consistent.
    const mergedViews = new Set(viewRights);
    editRights.forEach(key => mergedViews.add(`${key}_view`));

    // Password is only included when actually typed - PUT keeps it otherwise.
    const payload = {
        company,
        dept,
        viewRights: Array.from(mergedViews),
        editRights
    };
    if (newPass) {
        if (newPass.length < 6) {
            alert('New password must be at least 6 characters (or leave the field blank to keep the current one).');
            return;
        }
        payload.password = newPass;
    }

    try {
        const updated = await apiCall(
            `${API_ENDPOINTS.users}/${encodeURIComponent(editingUsername)}`,
            'PUT',
            payload
        );

        // Server-first: replace the cached record with the authoritative one.
        store.replaceWhere('users', u => u.username === editingUsername, updated);
        renderUsers();

        closeEditUser();
        window.showToast?.('User Updated', `${editingUsername}'s department, company and rights were saved.`, 'success');
    } catch (error) {
        notifyApiFailure(`Updating user "${editingUsername}"`, error);
    }
}
