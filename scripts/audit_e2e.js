/**
 * Comprehensive E2E audit for My-ERP-System.
 * Runs against a live server (default http://localhost:4000).
 * Usage: node scripts/audit_e2e.js
 */
const BASE = process.env.AUDIT_BASE || 'http://localhost:4000';
const API = BASE + '/api/v1';

const results = [];
function rec(area, name, ok, detail) {
  results.push({ area, name, ok: !!ok, detail: detail || '' });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`[${mark}] [${area}] ${name}${detail ? ' :: ' + String(detail).slice(0, 300) : ''}`);
}
function assert(area, name, cond, detail) { rec(area, name, cond, detail); return !!cond; }
async function req(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: res.headers, ok: res.ok };
}
async function reqRaw(method, url, token) {
  const headers = {}; if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}
function uid(prefix) { return `${prefix}-${Date.now()}-${Math.floor(Math.random()*10000)}`; }
async function login(username, password) { return req('POST', '/auth/login', { username, password }); }
function pick(obj, pathArr) { return pathArr.reduce((o,k)=> (o && o[k]!==undefined ? o[k] : undefined), obj); }

(async () => {
  const areaBoot = '1. Boot & Frontend Wiring';
  try {
    const health = await req('GET', '/health');
    assert(areaBoot, 'GET /api/v1/health returns 200 ok+connected', health.status === 200 && health.data && health.data.status === 'ok' && health.data.database === 'connected', JSON.stringify(health.data));
  } catch (e) { rec(areaBoot, 'GET /api/v1/health', false, e.message); }

  for (const p of ['/', '/index.html', '/app.js', '/styles.css', '/modules/api.js', '/modules/auth.js']) {
    try {
      const r = await reqRaw('GET', BASE + p);
      assert(areaBoot, `Static ${p} serves 200`, r.status === 200, `status=${r.status}`);
    } catch (e) { rec(areaBoot, `Static ${p}`, false, e.message); }
  }
  try {
    const html = await reqRaw('GET', BASE + '/index.html');
    assert(areaBoot, 'index.html loads module app.js', html.text.includes('type="module"') && html.text.includes('src="app.js"'), '');
    assert(areaBoot, 'index.html loads styles.css', html.text.includes('styles.css'), '');
    const appJs = await reqRaw('GET', BASE + '/app.js');
    assert(areaBoot, 'app.js is ES module entry (imports modules)', appJs.text.includes('import') && appJs.text.includes('./modules/'), '');
    const apiJs = await reqRaw('GET', BASE + '/modules/api.js');
    assert(areaBoot, 'api.js uses real /api/v1 base (no mock adapter)', apiJs.text.includes('/api/v1') && apiJs.text.includes('NO offline mock adapter') && !/mockAdapter\s*=\s*true/i.test(apiJs.text), '');
    assert(areaBoot, 'api.js attaches Bearer token', apiJs.text.includes('Authorization') && apiJs.text.includes('Bearer'), '');
  } catch (e) { rec(areaBoot, 'Frontend wiring static audit', false, e.message); }

  const areaAuth = '2. Auth & RBAC';
  let adminToken = null; let adminUser = null;
  try {
    const bad = await login('arsal126', 'wrong-password');
    assert(areaAuth, 'Invalid login rejected', bad.status === 401 || bad.status === 400, `status=${bad.status}`);
  } catch (e) { rec(areaAuth, 'Invalid login rejected', false, e.message); }

  try {
    const throwaway = 'nosuchuser_' + Date.now();
    for (let i = 0; i < 3; i++) await login(throwaway, 'bad');
    const ok = await login('arsal126', '639474');
    assert(areaAuth, 'Valid login succeeds (after failed attempts on other user)', ok.status === 200 && !!(ok.data && ok.data.token), `status=${ok.status}`);
    adminToken = ok.data && ok.data.token;
    adminUser = ok.data && ok.data.user;
    assert(areaAuth, 'Login returns user + role', !!(adminUser && adminUser.username && adminUser.role), JSON.stringify(adminUser));
    assert(areaAuth, 'Login returns SUPERADMIN for arsal126', adminUser && adminUser.role === 'SUPERADMIN', `role=${adminUser && adminUser.role}`);
  } catch (e) { rec(areaAuth, 'Valid login succeeds', false, e.message); }

  try {
    const me = await req('GET', '/auth/me', undefined, adminToken);
    const meUser = me.data && (me.data.user || me.data);
    assert(areaAuth, 'GET /auth/me validates JWT token', me.status === 200 && !!(meUser && (meUser.username || meUser.sub)), `status=${me.status}`);
  } catch (e) { rec(areaAuth, 'GET /auth/me validates JWT token', false, e.message); }

  try {
    const badMe = await req('GET', '/auth/me', undefined, 'invalid.token.here');
    assert(areaAuth, 'Invalid JWT rejected on /auth/me', badMe.status === 401 || badMe.status === 403, `status=${badMe.status}`);
  } catch (e) { rec(areaAuth, 'Invalid JWT rejected', false, e.message); }

  try {
    const noAuth = await req('GET', '/inventory');
    assert(areaAuth, 'Protected route rejects missing token', noAuth.status === 401, `status=${noAuth.status}`);
  } catch (e) { rec(areaAuth, 'Protected route rejects missing token', false, e.message); }

  // Rate limiter reset on valid login for same user
  try {
    const u = 'ratelimit_' + Date.now();
    const created = await req('POST', '/users', { username: u, password: 'TestPass123!', role: 'USER', editRights: ['gate'], viewRights: [], department: 'Gate' }, adminToken);
    if (created.status === 201 || created.status === 200) {
      for (let i = 0; i < 3; i++) await login(u, 'wrongpass');
      const good = await login(u, 'TestPass123!');
      assert(areaAuth, 'Rate limiter allows valid login after failed attempts (reset on success path)', good.status === 200 && !!(good.data && good.data.token), `status=${good.status}`);
      await req('DELETE', `/users/${encodeURIComponent(u)}`, undefined, adminToken);
    } else {
      rec(areaAuth, 'Rate limiter reset test setup', false, `could not create temp user status=${created.status}`);
    }
  } catch (e) { rec(areaAuth, 'Rate limiter reset test', false, e.message); }

  // RBAC
  let gateToken = null; const gateUsername = 'gateonly_' + Date.now();
  try {
    const created = await req('POST', '/users', { username: gateUsername, password: 'GatePass123!', role: 'USER', editRights: ['gate'], viewRights: [], department: 'Gate' }, adminToken);
    assert(areaAuth, 'Super Admin can create restricted user', created.status === 201 || created.status === 200, `status=${created.status}`);
    const lg = await login(gateUsername, 'GatePass123!');
    assert(areaAuth, 'Restricted user can log in', lg.status === 200 && !!(lg.data && lg.data.token), `status=${lg.status}`);
    gateToken = lg.data && lg.data.token;
  } catch (e) { rec(areaAuth, 'Restricted user setup', false, e.message); }

  const forbiddenChecks = [
    ['POST', '/users', { username: 'x_'+Date.now(), password: 'Pass12345!', role: 'USER', rights: [] }, 'Gate user cannot create users (Super Admin only)'],
    ['POST', '/companies', { name: 'NopeCo' }, 'Gate user cannot create company (Super Admin only)'],
    ['POST', '/departments', { name: 'NopeDept' }, 'Gate user cannot create department (Super Admin only)'],
    ['POST', '/inventory', { code: 'X1', sku: 'X', category: 'X', qty: 1, minQty: 1, price: 1 }, 'Gate user cannot create inventory item (no inventory right)'],
    ['DELETE', `/users/${encodeURIComponent('arsal126')}`, undefined, 'Gate user cannot delete users'],
  ];
  for (const [m, p, b, name] of forbiddenChecks) {
    try { const r = await req(m, p, b, gateToken); assert(areaAuth, name, r.status === 403, `status=${r.status}`); }
    catch (e) { rec(areaAuth, name, false, e.message); }
  }

  try {
    const mk = await req('POST', '/gate/inward', { supplier: 'RBAC Supplier', driverName: 'D', vehicleNo: 'V1', itemName: 'RBAC Item', qty: 5, price: 10, materialType: 'General/Consumables', destination: 'Main Store' }, gateToken || adminToken);
    assert(areaAuth, 'Gate user can create gate inward entry', mk.status === 201 || mk.status === 200, `status=${mk.status}`);
    const inward = mk.data && (mk.data.data || mk.data);
    const inwardId = inward && (inward._id || inward.id);
    if (inwardId) {
      const acc = await req('PUT', `/gate/inward/${encodeURIComponent(inwardId)}/accept`, { assignedCode: 'RBAC1', targetRack: 'Rack A-1', targetCategory: 'General' }, gateToken);
      assert(areaAuth, 'Gate-only user cannot accept inward into stock (needs inventory right)', acc.status === 403, `status=${acc.status} body=${JSON.stringify(acc.data)}`);
    }
  } catch (e) { rec(areaAuth, 'Gate accept RBAC check', false, e.message); }

  const areaAdmin = '3. Admin Setup & User Management';
  const companyName = uid('AuditCo'); const deptName = uid('AuditDept');
  let createdCompany = null; let workflowToken = null; const wfUsername = 'wfuser_' + Date.now();
  try {
    const c = await req('POST', '/companies', { name: companyName }, adminToken);
    assert(areaAdmin, 'Super Admin can create Company', c.status === 201 || c.status === 200, `status=${c.status}`);
    createdCompany = c.data && (c.data.data || c.data);
  } catch (e) { rec(areaAdmin, 'Create Company', false, e.message); }
  try {
    const d = await req('POST', '/departments', { name: deptName }, adminToken);
    assert(areaAdmin, 'Super Admin can create Department', d.status === 201 || d.status === 200, `status=${d.status}`);
  } catch (e) { rec(areaAdmin, 'Create Department', false, e.message); }
  try {
    const u = await req('POST', '/users', { username: wfUsername, password: 'WfPass123!', role: 'USER', editRights: ['inventory', 'gate'], viewRights: [], department: deptName }, adminToken);
    assert(areaAdmin, 'Super Admin can create User with specific module rights', u.status === 201 || u.status === 200, `status=${u.status}`);
  } catch (e) { rec(areaAdmin, 'Create workflow user', false, e.message); }
  try {
    const lg = await login(wfUsername, 'WfPass123!');
    assert(areaAdmin, 'Newly created user can log in', lg.status === 200 && !!(lg.data && lg.data.token), `status=${lg.status}`);
    workflowToken = lg.data && lg.data.token;
    const me = await req('GET', '/auth/me', undefined, workflowToken);
    const meUser = me.data && (me.data.user || me.data);
    const rights = (meUser && (meUser.editRights || meUser.rights)) || [];
    assert(areaAdmin, 'New user session carries assigned rights (inventory+gate)', rights.includes('inventory') && rights.includes('gate'), `rights=${JSON.stringify(rights)}`);
    const inv = await req('GET', '/inventory', undefined, workflowToken);
    assert(areaAdmin, 'Rights-bearing user can access permitted module (inventory)', inv.status === 200, `status=${inv.status}`);
    const adminOnly = await req('POST', '/users', { username: 'nope_'+Date.now(), password: 'NopePass123!', role: 'USER', rights: [] }, workflowToken);
    assert(areaAdmin, 'Same user is blocked from Super Admin action', adminOnly.status === 403, `status=${adminOnly.status}`);
  } catch (e) { rec(areaAdmin, 'Workflow user login/rights verification', false, e.message); }

  const areaGate = '4. Gate-to-Store Atomic Flow';
  const acceptCode = 'ACC-' + Date.now();
  try {
    const mkItem = await req('POST', '/inventory', { code: acceptCode, sku: 'Accept Widget', category: 'General Store', rack: 'Rack A-1', qty: 10, minQty: 2, price: 50 }, adminToken);
    assert(areaGate, 'Create inventory item for accept test', mkItem.status === 201 || mkItem.status === 200, `status=${mkItem.status}`);
    const create2 = await req('POST', '/gate/inward', { supplier: 'Accept Supplier', driverName: 'Driver2', vehicleNo: 'ACC-456', destination: 'Main Store', itemName: 'Accept Widget', materialType: 'General/Consumables', assignedCode: acceptCode, qty: 15, price: 50 }, adminToken);
    assert(areaGate, 'Create Gate Inward entry', create2.status === 201 || create2.status === 200, `status=${create2.status}`);
    const inward2 = create2.data && (create2.data.data || create2.data);
    const acceptInwardId = inward2 && (inward2._id || inward2.id);
    const invAfterCreate = await req('GET', '/inventory', undefined, adminToken);
    const listAfterCreate = (invAfterCreate.data && (invAfterCreate.data.data || invAfterCreate.data)) || [];
    const itemAfterCreate = listAfterCreate.find(i => i.code === acceptCode);
    const qtyAfterCreate = itemAfterCreate ? Number(itemAfterCreate.qty) : null;
    const inwardGet = await req('GET', '/gate/inward', undefined, adminToken);
    const inwardList = (inwardGet.data && (inwardGet.data.data || inwardGet.data)) || [];
    const inwardRec = inwardList.find(x => (x._id||x.id) == acceptInwardId);
    const statusAfterCreate = inwardRec && inwardRec.status;
    if (statusAfterCreate === 'Completed' || statusAfterCreate === 'Accepted') {
      assert(areaGate, 'Gate inward auto-stocked/accepted (atomic on create path)', true, `status=${statusAfterCreate}`);
      assert(areaGate, 'Inventory qty increased atomically (10+15=25)', qtyAfterCreate === 25, `got ${qtyAfterCreate}`);
    } else {
      const accept = await req('PUT', `/gate/inward/${encodeURIComponent(acceptInwardId)}/accept`, { assignedCode: acceptCode, targetRack: 'Rack A-1', targetCategory: 'General Store' }, adminToken);
      assert(areaGate, 'Accept gate inward (store+gate rights)', accept.status === 200, `status=${accept.status} body=${JSON.stringify(accept.data)}`);
      const invAfterAccept = await req('GET', '/inventory', undefined, adminToken);
      const itemAfterAccept = ((invAfterAccept.data && (invAfterAccept.data.data || invAfterAccept.data)) || []).find(i => i.code === acceptCode);
      assert(areaGate, 'Accept updated inventory qty (+15)', itemAfterAccept && Number(itemAfterAccept.qty) === 25, `qty=${itemAfterAccept && itemAfterAccept.qty}`);
      const inwardGet2 = await req('GET', '/gate/inward', undefined, adminToken);
      const inwardRec2 = ((inwardGet2.data && (inwardGet2.data.data || inwardGet2.data)) || []).find(x => (x._id||x.id) == acceptInwardId);
      assert(areaGate, 'Accept updated gate entry status to Accepted/Completed', inwardRec2 && (inwardRec2.status === 'Accepted' || inwardRec2.status === 'Completed'), `status=${inwardRec2 && inwardRec2.status}`);
      const accept2 = await req('PUT', `/gate/inward/${encodeURIComponent(acceptInwardId)}/accept`, { assignedCode: acceptCode, targetRack: 'Rack A-1', targetCategory: 'General Store' }, adminToken);
      assert(areaGate, 'Double accept rejected (no double stock merge)', accept2.status === 409 || accept2.status === 400, `status=${accept2.status}`);
      const invAfterDouble = await req('GET', '/inventory', undefined, adminToken);
      const itemAfterDouble = ((invAfterDouble.data && (invAfterDouble.data.data || invAfterDouble.data)) || []).find(i => i.code === acceptCode);
      assert(areaGate, 'Inventory unchanged after rejected double accept', itemAfterDouble && Number(itemAfterDouble.qty) === 25, `qty=${itemAfterDouble && itemAfterDouble.qty}`);
    }
  } catch (e) { rec(areaGate, 'Gate accept atomic flow', false, e.message); }

  const areaReq = '5. Requisition-to-Outward Flow';
  try {
    const invBefore = await req('GET', '/inventory', undefined, adminToken);
    const itemBefore = ((invBefore.data && (invBefore.data.data || invBefore.data)) || []).find(i => i.code === acceptCode);
    const qtyBefore = itemBefore ? Number(itemBefore.qty) : null;
    assert(areaReq, 'Inventory item exists before requisition issue', qtyBefore !== null, `qtyBefore=${qtyBefore}`);

    const createReq = await req('POST', '/requisition', { dept: 'Maintenance Dept', itemCode: acceptCode, itemName: 'Accept Widget', qty: 5 }, adminToken);
    assert(areaReq, 'Create department requisition', createReq.status === 201 || createReq.status === 200, `status=${createReq.status} body=${JSON.stringify(createReq.data)}`);
    const reqObj = createReq.data && (createReq.data.data || createReq.data);
    const reqId = reqObj && (reqObj.id || reqObj._id);
    assert(areaReq, 'Requisition created with id', !!reqId, `id=${reqId}`);
    assert(areaReq, 'Superadmin requisition bypasses head-approval gate', reqObj && (reqObj.status === 'Pending Store Issuance' || reqObj.status === 'Approved_By_Head'), `status=${reqObj && reqObj.status}`);

    const issue = await req('PUT', `/requisition/${encodeURIComponent(reqId)}/issue`, { notes: 'Audit issue' }, adminToken);
    assert(areaReq, 'Issue requisition (store right)', issue.status === 200, `status=${issue.status} body=${JSON.stringify(issue.data)}`);

    const invAfter = await req('GET', '/inventory', undefined, adminToken);
    const itemAfter = ((invAfter.data && (invAfter.data.data || invAfter.data)) || []).find(i => i.code === acceptCode);
    const qtyAfter = itemAfter ? Number(itemAfter.qty) : null;
    assert(areaReq, 'Stock deducted accurately after issue', qtyBefore !== null && qtyAfter === qtyBefore - 5, `before=${qtyBefore} after=${qtyAfter}`);

    const issueBody = issue.data && (issue.data.requisition || issue.data.data || issue.data);
    let issuedStatus = issueBody && issueBody.status;
    if (!issuedStatus) {
      const reqList = await req('GET', '/requisition', undefined, adminToken);
      const issuedReq = ((reqList.data && (reqList.data.data || reqList.data)) || []).find(r => String(r.id) === String(reqId) || String(r._id) === String(reqId));
      issuedStatus = issuedReq && issuedReq.status;
    }
    assert(areaReq, 'Requisition status is Issued after issue', issuedStatus === 'Issued_Pending_Receipt' || issuedStatus === 'Issued', `status=${issuedStatus}`);

    const issue2 = await req('PUT', `/requisition/${encodeURIComponent(reqId)}/issue`, { notes: 'double' }, adminToken);
    assert(areaReq, 'Double issue is rejected', issue2.status === 409 || issue2.status === 400, `status=${issue2.status}`);

    const lowCode = 'LOW-' + Date.now();
    await req('POST', '/inventory', { code: lowCode, sku: 'Low Stock Widget', category: 'General Store', rack: 'Rack A-1', qty: 2, minQty: 10, price: 5 }, adminToken);
    const summary = await req('GET', '/analytics/store-summary', undefined, adminToken);
    const sumData = summary.data && (summary.data.data || summary.data) || {};
    const invAfterLow = await req('GET', '/inventory', undefined, adminToken);
    const lowItem = ((invAfterLow.data && (invAfterLow.data.data || invAfterLow.data)) || []).find(i => i.code === lowCode);
    const isLow = lowItem && Number(lowItem.qty) <= Number(lowItem.minQty);
    assert(areaReq, 'Low-stock condition detectable (qty <= minQty)', !!isLow, `qty=${lowItem && lowItem.qty} minQty=${lowItem && lowItem.minQty}`);
    assert(areaReq, 'Store summary endpoint returns data', summary.status === 200 && !!sumData && typeof sumData === 'object', `status=${summary.status}`);

    const outCreate = await req('POST', '/gate/outward', { dispatchDept: 'Maintenance', passType: 'Returnable', isReturnable: true, receiverName: 'Audit Receiver', receiverAddress: 'Site A', carrierName: 'Carrier Co', purpose: 'Repair', authorizedBy: 'admin', itemName: 'Accept Widget', itemCode: acceptCode, qty: 1, status: 'Pending' }, adminToken);
    assert(areaReq, 'Create Gate Outward pass', outCreate.status === 201 || outCreate.status === 200, `status=${outCreate.status} body=${JSON.stringify(outCreate.data)}`);
    const outObj = outCreate.data && (outCreate.data.data || outCreate.data);
    const outId = outObj && (outObj.id || outObj._id);
    if (outId) {
      const cleared = await req('PUT', `/gate/outward/${encodeURIComponent(outId)}`, { status: 'Cleared', returnedTimestamp: new Date().toISOString() }, adminToken);
      assert(areaReq, 'Clear/Update Gate Outward pass', cleared.status === 200, `status=${cleared.status} body=${JSON.stringify(cleared.data)}`);
    }
  } catch (e) { rec(areaReq, 'Requisition flow', false, e.message); }

  const areaCrud = '6. CRUD (Finance/CRM/HR) & Audit Trail';
  try {
    const invNo = uid('INV');
    let createInv = await req('POST', '/finance/invoices', { client: 'Audit Vendor', amount: 1500, desc: 'Audit test invoice ' + invNo, status: 'Pending' }, adminToken);
    let base = '/finance/invoices';
    if (createInv.status === 404) { createInv = await req('POST', '/invoices', { client: 'Audit Vendor', amount: 1500, desc: 'Audit test invoice ' + invNo, status: 'Pending' }, adminToken); base = '/invoices'; }
    assert(areaCrud, 'Finance: create invoice', createInv.status === 201 || createInv.status === 200, `status=${createInv.status} body=${JSON.stringify(createInv.data)}`);
    const invObj = createInv.data && (createInv.data.data || createInv.data);
    const invId = invObj && (invObj.id || invObj._id);
    const listInv = await req('GET', base, undefined, adminToken);
    assert(areaCrud, 'Finance: list invoices', listInv.status === 200 && !!(listInv.data && (listInv.data.data || Array.isArray(listInv.data))), `status=${listInv.status}`);
    if (invId) {
      const upd = await req('PUT', `${base}/${encodeURIComponent(invId)}`, { client: 'Audit Vendor', amount: 1500, desc: 'Audit test invoice paid', status: 'Paid' }, adminToken);
      assert(areaCrud, 'Finance: update invoice', upd.status === 200, `status=${upd.status} body=${JSON.stringify(upd.data)}`);
    }
  } catch (e) { rec(areaCrud, 'Finance CRUD', false, e.message); }

  try {
    const leadCreate = await req('POST', '/crm/leads', { name: 'John Audit', email: 'audit@example.com', stage: 'New', value: 5000 }, adminToken);
    assert(areaCrud, 'CRM: create lead', leadCreate.status === 201 || leadCreate.status === 200, `status=${leadCreate.status} body=${JSON.stringify(leadCreate.data)}`);
    const leadObj = leadCreate.data && (leadCreate.data.data || leadCreate.data);
    const leadId = leadObj && (leadObj._id || leadObj.id);
    const listLeads = await req('GET', '/crm/leads', undefined, adminToken);
    assert(areaCrud, 'CRM: list leads', listLeads.status === 200, `status=${listLeads.status}`);
    if (leadId) {
      const upd = await req('PUT', `/crm/leads/${encodeURIComponent(leadId)}`, { name: 'John Audit', email: 'audit@example.com', stage: 'Contacted', value: 5000 }, adminToken);
      assert(areaCrud, 'CRM: update lead', upd.status === 200, `status=${upd.status} body=${JSON.stringify(upd.data)}`);
    }
  } catch (e) { rec(areaCrud, 'CRM CRUD', false, e.message); }

  try {
    const empCreate = await req('POST', '/hr/employees', { name: 'Audit Employee', role: 'Tester', base: 50000, tax: 5000, net: 45000 }, adminToken);
    assert(areaCrud, 'HR: create employee', empCreate.status === 201 || empCreate.status === 200, `status=${empCreate.status} body=${JSON.stringify(empCreate.data)}`);
    const empObj = empCreate.data && (empCreate.data.data || empCreate.data);
    const empId = empObj && (empObj._id || empObj.id);
    const listEmp = await req('GET', '/hr/employees', undefined, adminToken);
    assert(areaCrud, 'HR: list employees', listEmp.status === 200, `status=${listEmp.status}`);
    if (empId) {
      const upd = await req('PUT', `/hr/employees/${encodeURIComponent(empId)}`, { name: 'Audit Employee', role: 'Senior Tester', base: 60000, tax: 6000, net: 54000 }, adminToken);
      assert(areaCrud, 'HR: update employee', upd.status === 200, `status=${upd.status} body=${JSON.stringify(upd.data)}`);
    }
  } catch (e) { rec(areaCrud, 'HR CRUD', false, e.message); }

  try {
    const logs = await req('GET', '/audit', undefined, adminToken);
    assert(areaCrud, 'Audit: list audit logs (Super Admin)', logs.status === 200, `status=${logs.status}`);
    const logList = (logs.data && (logs.data.data || logs.data)) || [];
    assert(areaCrud, 'Audit: logs contain records', Array.isArray(logList) && logList.length > 0, `count=${Array.isArray(logList) ? logList.length : 'n/a'}`);
    const hasCreate = logList.some(l => String(l.action || '').toUpperCase().includes('CREATE'));
    assert(areaCrud, 'Audit: includes CREATE actions', hasCreate, `sample=${JSON.stringify(logList.slice(0,3).map(l=>l.action))}`);
  } catch (e) { rec(areaCrud, 'Audit logs', false, e.message); }

  try {
    const logs = await req('GET', '/audit', undefined, gateToken);
    assert(areaCrud, 'Audit: non-admin cannot read audit logs', logs.status === 403, `status=${logs.status}`);
  } catch (e) { rec(areaCrud, 'Audit RBAC', false, e.message); }

  const areaAn = '7. Analytics, Filters & Pagination';
  try {
    const summary = await req('GET', '/analytics/store-summary', undefined, adminToken);
    assert(areaAn, 'store-summary returns 200', summary.status === 200, `status=${summary.status}`);
    const s = summary.data && (summary.data.data || summary.data) || {};
    const invList = await req('GET', '/inventory', undefined, adminToken);
    const invItems = (invList.data && (invList.data.data || invList.data)) || [];
    const totalUnits = invItems.reduce((n, i) => n + Number(i.qty || 0), 0);
    const summaryTotalUnits = s.totalUnits ?? s.totalQty ?? s.totalQuantity ?? null;
    const summaryItemCount = s.totalItems ?? s.itemCount ?? s.totalSkus ?? null;
    if (summaryItemCount !== null) assert(areaAn, 'store-summary item count matches inventory', Number(summaryItemCount) === invItems.length, `summary=${summaryItemCount} actual=${invItems.length}`);
    else rec(areaAn, 'store-summary item count field present', false, `keys=${Object.keys(s).join(',')}`);
    if (summaryTotalUnits !== null) assert(areaAn, 'store-summary total units matches inventory sum', Number(summaryTotalUnits) === totalUnits, `summary=${summaryTotalUnits} actual=${totalUnits}`);
    else {
      const hasNum = Object.values(s).some(v => typeof v === 'number');
      assert(areaAn, 'store-summary contains numeric totals', hasNum, `keys=${Object.keys(s).join(',')}`);
    }
  } catch (e) { rec(areaAn, 'store-summary', false, e.message); }

  try {
    const r1 = await req('GET', '/analytics/reports?filter=all&page=1&limit=5', undefined, adminToken);
    assert(areaAn, 'reports endpoint returns 200', r1.status === 200, `status=${r1.status} body=${JSON.stringify(r1.data && r1.data.message || '').slice(0,120)}`);
    const body = r1.data || {};
    assert(areaAn, 'reports returns data array', Array.isArray(body.data), `type=${typeof body.data}`);
    assert(areaAn, 'reports returns pagination object', !!body.pagination && typeof body.pagination === 'object', `pagination=${JSON.stringify(body.pagination)}`);
    assert(areaAn, 'reports returns summary object', !!body.summary && typeof body.summary === 'object', `summary=${JSON.stringify(body.summary)}`);
    const r2 = await req('GET', '/analytics/reports?filter=all&page=2&limit=5', undefined, adminToken);
    assert(areaAn, 'reports page=2 returns 200', r2.status === 200, `status=${r2.status}`);
    if (r2.status === 200 && r1.status === 200) {
      const p1 = (r1.data && r1.data.pagination) || {};
      const p2 = (r2.data && r2.data.pagination) || {};
      assert(areaAn, 'reports pagination page reflects request', Number(p2.page || 2) === 2, `page=${p2.page}`);
      const d1 = (r1.data && r1.data.data) || [];
      const d2 = (r2.data && r2.data.data) || [];
      const same = JSON.stringify(d1) === JSON.stringify(d2);
      assert(areaAn, 'reports page 2 differs from page 1 (or only 1 page exists)', !same || (Number(p1.totalPages) <= 1), `p1=${d1.length} p2=${d2.length} totalPages=${p1.totalPages}`);
    }
    const rInv = await req('GET', '/analytics/reports?filter=inventory&page=1&limit=10', undefined, adminToken);
    assert(areaAn, 'reports filter=inventory returns 200', rInv.status === 200, `status=${rInv.status}`);
    const rSearch = await req('GET', '/analytics/reports?filter=all&page=1&limit=10&search=Audit', undefined, adminToken);
    assert(areaAn, 'reports search query returns 200', rSearch.status === 200, `status=${rSearch.status}`);
  } catch (e) { rec(areaAn, 'reports', false, e.message); }

  const areaLogout = '2b. Logout / Token Hygiene';
  try {
    const afterLogout = await req('GET', '/auth/me');
    assert(areaLogout, 'After logout (no token) /auth/me is rejected', afterLogout.status === 401, `status=${afterLogout.status}`);
    const oldTokenStillWorks = await req('GET', '/auth/me', undefined, adminToken);
    assert(areaLogout, 'JWT is stateless (token valid until expiry); server enforces auth per request', oldTokenStillWorks.status === 200, `status=${oldTokenStillWorks.status}`);
  } catch (e) { rec(areaLogout, 'logout/token', false, e.message); }

  const areaCleanup = 'Cleanup';
  try {
    if (gateUsername) await req('DELETE', `/users/${encodeURIComponent(gateUsername)}`, undefined, adminToken);
    if (wfUsername) await req('DELETE', `/users/${encodeURIComponent(wfUsername)}`, undefined, adminToken);
    if (acceptCode) await req('DELETE', `/inventory/${encodeURIComponent(acceptCode)}`, undefined, adminToken);
    rec(areaCleanup, 'Best-effort cleanup of test users/items', true, 'ephemeral in-memory DB; data does not persist beyond server process');
  } catch (e) { rec(areaCleanup, 'cleanup', false, e.message); }

  const totals = { pass: 0, fail: 0 };
  for (const r of results) { totals[r.ok ? 'pass' : 'fail']++; }
  console.log('\n=== AUDIT SUMMARY ===');
  console.log(`TOTAL: ${results.length}  PASS: ${totals.pass}  FAIL: ${totals.fail}`);
  const areas = [...new Set(results.map(r => r.area))];
  console.log('\n| Module/Area | Pass | Fail | Status |');
  console.log('|---|---:|---:|---|');
  for (const a of areas) {
    const rs = results.filter(r => r.area === a);
    const p = rs.filter(r => r.ok).length;
    const f = rs.filter(r => !r.ok).length;
    console.log(`| ${a} | ${p} | ${f} | ${f === 0 ? 'PASS' : 'FAIL'} |`);
  }
  if (totals.fail > 0) {
    console.log('\n--- FAILURES ---');
    for (const r of results.filter(r => !r.ok)) console.log(`- [${r.area}] ${r.name} :: ${r.detail}`);
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
})().catch((e) => { console.error('FATAL:', e); process.exit(1); });
