/* ==========================================================================
 * ARSAL ERP SYSTEM - controllers/userController.js
 * --------------------------------------------------------------------------
 * Owns the "User Management & RBAC" panel:
 *
 *   - GET    /api/v1/users          - list all accounts (SUPERADMIN)
 *   - POST   /api/v1/users          - create an account
 *   - PUT    /api/v1/users/:username - update role / rights / password
 *   - DELETE /api/v1/users/:username - deactivate / delete an account
 *
 * Every write is guarded client-side with requireSuperAdmin() (defence in
 * depth) and re-guarded server-side by requireSuperAdmin (the real boundary).
 * Passwords are never stored in the browser - they travel over the request
 * body only and are bcrypt-hashed by the User model's pre('save') hook.
 *
 * Emits USER_CHANGED so the app shell can refresh any dependent chrome.
 * ========================================================================== */

import { apiCall, API_ENDPOINTS, recordUrl, notifyApiFailure } from '../api.js';
import * as store from '../store.js';
import { requireSuperAdmin } from '../auth.js';
import { emit, EVENTS } from '../events.js';

/** Every right the system knows about, in display order. */
const ALL_RIGHTS = [
    { key: 'gate', label: 'Gatekeeper', color: '#0284c7' },
    { key: 'inventory', label: 'Store', color: '#16a34a' },
    { key: 'accounts', label: 'Finance', color: '#d97706' },
    { key: 'crm', label: 'CRM', color: '#7c3aed' },
    { key: 'hr', label: 'HR', color: '#0d9488' },
    { key: 'sales', label: 'Sales', color: '#4338ca' },
    { key: 'procurement', label: 'Procurement', color: '#db2777' },
    { key: 'production', label: 'Production', color: '#ca8a04' },
    { key: 'lab_requisition', label: 'Lab Requisitions', color: '#0891b2' },
    { key: 'lab_head', label: 'Lab Head Approval', color: '#be123c' }
];

const ROLE_BADGE = { SUPERADMIN: 'badge-red', USER: 'badge-blue' };

let editingUsername = null; // null = creating a new user

/**
 * GRANULAR RBAC UI: for every module TWO checkboxes are rendered -
 *   "View Only"  -> value "<key>_view"   (read-only access)
 *   "Manage/Edit"-> value "<key>"         (full access)
 * Pre-ticked from the user's existing viewRights / editRights when editing.
 */
export function renderUserRightsCheckboxes() {
    const container = document.getElementById('userRightsGroup');
    if (!container) return;

    const viewSelected = new Set();
    const editSelected = new Set();
    if (editingUsername) {
        const user = store.findWhere('users', u => u.username === editingUsername);
        ((user && user.viewRights) || []).forEach(r => viewSelected.add(r));
        ((user && user.editRights) || []).forEach(r => editSelected.add(r));
    }

    container.innerHTML = `
        <div style="width:100%; display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; font-size:12px; margin-bottom:4px;">
            <span></span>
            <strong style="color:#0284c7; text-align:center;">View Only</strong>
            <strong style="color:#16a34a; text-align:center;">Manage / Edit</strong>
        </div>
        ${ALL_RIGHTS.map(r => `
            <div style="display:grid; grid-template-columns: auto 1fr 1fr; gap:4px 10px; align-items:center; margin:0 0 6px 0;">
                <span style="color:${r.color}; font-size:13px;">${r.label}</span>
                <label style="text-align:center; cursor:pointer;" title="View Only">
                    <input type="checkbox" name="userRightView" value="${r.key}_view" ${viewSelected.has(`${r.key}_view`) ? 'checked' : ''}>
                </label>
                <label style="text-align:center; cursor:pointer;" title="Manage / Edit">
                    <input type="checkbox" name="userRightEdit" value="${r.key}" ${editSelected.has(r.key) ? 'checked' : ''}>
                </label>
            </div>
        `).join('')}
    `;
}

/**
 * Collect the granular rights from the checkbox group.
 * Each module has TWO boxes: "View Only" (<key>_view) and "Manage/Edit" (<key>).
 */
function collectUserRights() {
    const viewRights = Array.from(
        document.querySelectorAll('#userRightsGroup input[name="userRightView"]:checked')
    ).map(b => b.value);

    const editRights = Array.from(
        new Set(Array.from(
            document.querySelectorAll('#userRightsGroup input[name="userRightEdit"]:checked')
        ).map(b => b.value))
    );

    // Ticking "Manage/Edit" implies view access - keep the arrays consistent.
    const merged = new Set(viewRights);
    editRights.forEach(key => merged.add(`${key}_view`));

    return { viewRights: Array.from(merged).filter(v => v.endsWith('_view')), editRights };
}

/** Render the users table. */
export function renderUsers() {
    const tbody = document.getElementById('userListBody');
    if (!tbody) return;
    tbody.innerHTML = '';

    const users = store.get('users').filter(Boolean);
    if (!users.length) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding:16px;">
            No users found. Create the first account below.
        </td></tr>`;
        return;
    }

    users.forEach(u => {
        const viewRights = Array.isArray(u.viewRights) ? u.viewRights : [];
        const editRights = Array.isArray(u.editRights) ? u.editRights : [];
        const rightsHtml = editRights.length || viewRights.length
            ? [
                ...editRights.map(r => {
                    const def = ALL_RIGHTS.find(d => d.key === r);
                    return `<span class="badge-tag" style="background:${def ? def.color : '#64748b'}22; color:${def ? def.color : '#64748b'}; font-size:10px; border:1px solid ${def ? def.color : '#64748b'}44; border-radius:4px; padding:2px 6px; margin:1px; display:inline-block;" title="Full access">${r}</span>`;
                }),
                ...viewRights.filter(r => !editRights.includes(r.replace(/_view$/, ''))).map(r => {
                    const def = ALL_RIGHTS.find(d => d.key === r.replace(/_view$/, ''));
                    return `<span class="badge-tag" style="background:#64748b18; color:#64748b; font-size:10px; border:1px dashed #64748b55; border-radius:4px; padding:2px 6px; margin:1px; display:inline-block;" title="View only">${r}</span>`;
                })
            ].join('')
            : '<span style="color:#94a3b8; font-size:11px;">none</span>';

        const isOwner = u.username === 'arsal126';
        const roleBadge = ROLE_BADGE[u.role] || 'badge-blue';

        tbody.innerHTML += `
            <tr>
                <td><strong>${u.username}</strong>${isOwner ? ' <span style="color:#b91c1c; font-size:11px;">(owner)</span>' : ''}</td>
                <td><span class="badge-tag ${roleBadge}" style="font-size:11px; text-transform:uppercase;">${u.role}</span></td>
                <td style="font-size:12px;">${u.company || 'ALL'}</td>
                <td style="font-size:12px;">${u.dept || 'General'}</td>
                <td style="font-size:11px;">${rightsHtml}</td>
                <td style="text-align:center;">
                    <div style="display:flex; gap:4px; justify-content:center; flex-wrap:wrap;">
                        <button onclick="editUser('${u.username}')" class="badge-tag badge-blue" style="cursor:pointer; border:none; font-size:10px; padding:3px 8px;"><i class="fa-solid fa-pen"></i> Edit</button>
                        ${!isOwner ? `<button onclick="deleteUser('${u.username}')" class="badge-tag badge-red" style="cursor:pointer; border:none; font-size:10px; padding:3px 8px;"><i class="fa-solid fa-trash-can"></i> Delete</button>` : '<span class="badge-tag badge-orange" style="font-size:10px;">Owner</span>'}
                    </div>
                </td>
            </tr>`;
    });
}

/** Load users from the server and render. */
export async function loadUsers() {
    try {
        const payload = await apiCall(API_ENDPOINTS.users, 'GET');
        const users = Array.isArray(payload) ? payload : (payload && payload.data) || [];
        store.set('users', users);
        renderUsers();
    } catch (error) {
        notifyApiFailure('Loading users', error);
    }
}

/** Open the create/edit user form. Pass a username to edit; omit to create. */
export function openUserModal(username) {
    if (!requireSuperAdmin('Opening user management form')) return;

    editingUsername = username || null;
    const form = document.getElementById('userForm');
    const usernameEl = document.getElementById('userUsername');
    const passEl = document.getElementById('userPassword');
    const roleEl = document.getElementById('userRole');

    form.reset();
    document.getElementById('editUserId').value = '';
    usernameEl.disabled = false;

    if (editingUsername) {
        const user = store.findWhere('users', u => u.username === editingUsername);
        if (!user) return;
        document.getElementById('editUserId').value = user._id || user.username;
        usernameEl.value = user.username;
        usernameEl.disabled = true; // username cannot change
        passEl.placeholder = 'Leave blank to keep current password';
        passEl.value = '';
        roleEl.value = user.role;
        document.getElementById('userCompany').value = user.company || 'ALL';
        document.getElementById('userDept').value = user.dept || 'General';
    } else {
        passEl.placeholder = 'Password (min 6 chars)';
        roleEl.value = 'USER';
        document.getElementById('userCompany').value = 'ALL';
        document.getElementById('userDept').value = 'General';
    }

    renderUserRightsCheckboxes();
    document.getElementById('userFormPanel').style.display = 'block';
}

/** Close the create/edit form. */
export function closeUserModal() {
    editingUsername = null;
    document.getElementById('userFormPanel').style.display = 'none';
    document.getElementById('userForm').reset();
}

/** Toggle the rights checkbox group visibility. */
export function toggleUserRights() {
    const group = document.getElementById('userRightsGroup');
    if (!group) return;
    group.style.display = group.style.display === 'none' ? 'block' : 'none';
}

/** POST /api/v1/users  or  PUT /api/v1/users/:username */
export async function saveUser(e) {
    e.preventDefault();
    if (!requireSuperAdmin('Saving a user account')) return;

    const username = document.getElementById('userUsername').value.trim().toLowerCase();
    const password = document.getElementById('userPassword').value.trim();
    const company = document.getElementById('userCompany').value.trim() || 'ALL';
    const dept = document.getElementById('userDept').value.trim() || 'General';
    const role = document.getElementById('userRole').value;
    const rights = collectUserRights();

    if (!username || !/^[A-Za-z0-9._-]+$/.test(username)) {
        alert('Username must be 3-64 characters: letters, digits, . _ - only.');
        return;
    }
    if (!editingUsername && !password) {
        alert('Password is required for new accounts.');
        return;
    }
    if (password && password.length < 6) {
        alert('Password must be at least 6 characters.');
        return;
    }

    const payload = { password, company, dept, role, ...collectUserRights() };
    if (editingUsername) {
        // Password optional on update - omit if blank so existing hash is kept.
        if (!password) delete payload.password;
    } else {
        // CREATE needs username IN the body: the POST route has no URL key,
        // and omitting it makes the validator reject with a generic
        // "Validation failed." even though the field was filled in the form.
        payload.username = username;
    }

    try {
        if (editingUsername) {
            await apiCall(recordUrl(API_ENDPOINTS.users, 'users', { username }), 'PUT', payload);
            alert(`User "${username}" updated.`);
        } else {
            await apiCall(API_ENDPOINTS.users, 'POST', payload);
            alert(`User "${username}" created.`);
        }

        closeUserModal();
        await loadUsers();
        emit(EVENTS.USER_CHANGED, { username, action: editingUsername ? 'updated' : 'created' });
    } catch (error) {
        notifyApiFailure(`Saving user "${username}"`, error);
    }
}

/** DELETE /api/v1/users/:username */
export async function deleteUser(username) {
    if (!requireSuperAdmin('Deleting a user account')) return;

    const user = store.findWhere('users', u => u.username === username);
    if (!user) return;
    if (!confirm(`Delete user "${username}"? This cannot be undone.`)) return;

    try {
        await apiCall(recordUrl(API_ENDPOINTS.users, 'users', user), 'DELETE');
        store.removeWhere('users', u => u.username === username);
        renderUsers();
        emit(EVENTS.USER_CHANGED, { username, action: 'deleted' });
    } catch (error) {
        notifyApiFailure(`Deleting user "${username}"`, error);
    }
}
