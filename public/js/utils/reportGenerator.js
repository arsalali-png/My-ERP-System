/* ==========================================================================
 * ARSAL ERP SYSTEM - js/utils/reportGenerator.js
 * --------------------------------------------------------------------------
 * Client-side PDF & Excel export utilities.
 *
 * PDFs are generated with jsPDF + jsPDF-AutoTable (loaded via CDN in index.html).
 * Excel files are generated with SheetJS (loaded via CDN in index.html).
 *
 * All functions are pure: they take data and produce a download. They never
 * touch the store or make API calls - controllers own data fetching.
 * ========================================================================== */

/** jsPDF constructor, resolved at call time from the CDN-loaded global. */
function getJsPdfLib() {
    return window.jspdf ? (window.jspdf.default || window.jspdf.jsPDF) : null;
}

/** autoTable plugin function, resolved at call time from the jsPDF prototype. */
function getAutoTable() {
    const lib = getJsPdfLib();
    return lib && lib.prototype && lib.prototype.autoTable ? lib.prototype.autoTable : null;
}

const XLSX = window.XLSX;

/** Sanitize a filename - strip characters that break downloads. */
function safeFilename(name) {
    return String(name || 'report').replace(/[^a-z0-9_-]/gi, '_').toLowerCase();
}

/** Format a PKR amount for reports. */
function fmtPKR(n) {
    const v = Number(n) || 0;
    return v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Format a date for reports (en-PK locale). */
function fmtDate(value) {
    if (!value) return '-';
    try { return new Date(value).toLocaleDateString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' }); }
    catch (e) { return String(value); }
}

/** Check that the PDF libraries are loaded; alert if not. */
function pdfReady() {
    if (!getJsPdfLib() || !getAutoTable()) {
        alert('PDF generation library not loaded. Please refresh the page and try again.');
        return false;
    }
    return true;
}

/** Check that SheetJS is loaded; alert if not. */
function xlsxReady() {
    const xlsx = window.XLSX;
    if (!xlsx) {
        alert('Excel export library not loaded. Please refresh the page and try again.');
        return false;
    }
    return true;
}

/**
 * Generic table -> PDF export via jsPDF autoTable.
 * @param {Object} options
 *   title        {string}   Document title
 *   columns      {Array<string>}   Column headers
 *   data         {Array<Array<string|number>>}   Row data
 *   filename     {string}   Output filename (without .pdf)
 *   orientation  {string}   'portrait' | 'landscape'
 */
export function generateTablePDF({ title, columns, data, filename = 'report', orientation = 'portrait' }) {
    if (!pdfReady()) return;
    if (!data || !data.length) {
        alert('No data to export.');
        return;
    }
    const doc = new jsPDFLib({ orientation, unit: 'mm', format: 'a4' });

    // Title block
    doc.setFontSize(17);
    doc.setTextColor(30, 41, 59);
    doc.text(title, 14, 20);
    doc.setFontSize(9);
    doc.setTextColor(100, 116, 139);
    doc.text(`Generated: ${new Date().toLocaleString('en-PK', { day: '2-digit', month: 'short', year: 'numeric' })}`, 14, 28);

    autoTable(doc, {
        startY: 36,
        head: [columns],
        body: data,
        theme: 'striped',
        headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontSize: 9 },
        styles: { fontSize: 8.5, cellPadding: 3.5, halign: 'left' },
        margin: { left: 14, right: 14, top: 40 }
    });

    doc.save(`${safeFilename(filename)}.pdf`);
}

/**
 * Sales Invoice PDF - professional layout for dispatched sales orders.
 * @param {Object} options
 *   order    {Object}   Sales order record { id, customerName, customerId, items[{code,name,qty,unitPrice}], totalAmount, createdBy, status, invoiceId }
 *   company  {string}   Company name for header
 */
export function generateSalesInvoicePDF({ order, company = 'Arsal ERP' }) {
    if (!pdfReady()) return;

    const doc = new jsPDFLib({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    // ---- Header band ----
    doc.setFillColor(30, 41, 59);
    doc.rect(0, 0, 210, 40, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(20);
    doc.text(company, 14, 22);
    doc.setFontSize(12);
    doc.text('SALES INVOICE', 14, 32);
    doc.setFontSize(9);
    doc.text(`Invoice #: ${order.invoiceId || order.id}`, 160, 22, { align: 'right' });
    doc.text(`Date: ${fmtDate(new Date())}`, 160, 28, { align: 'right' });

    // ---- Customer details ----
    doc.setTextColor(30, 41, 59);
    doc.setFontSize(12);
    doc.text('Bill To:', 14, 52);
    doc.setFontSize(10);
    doc.text(order.customerName, 14, 60);
    doc.text(`Customer ID: ${order.customerId}`, 14, 66);
    doc.text(`Order #: ${order.id}`, 14, 72);
    doc.text(`Order Status: ${(order.status || 'Pending').charAt(0).toUpperCase() + (order.status || 'Pending').slice(1)}`, 14, 78);

    // ---- Line items table ----
    const columns = ['Item Code', 'Item Name', 'Qty', 'Unit Price (PKR)', 'Line Total (PKR)'];
    const data = (order.items || []).map(item => [
        item.code || '-',
        item.name || '-',
        String(item.qty || 0),
        fmtPKR(item.unitPrice || 0),
        fmtPKR((Number(item.qty) || 0) * (Number(item.unitPrice) || 0))
    ]);
    // Total row
    data.push(['', '', '', 'Total Amount', fmtPKR(order.totalAmount || 0)]);

    autoTable(doc, {
        startY: 86,
        head: [columns],
        body: data,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontSize: 9 },
        styles: { fontSize: 9, cellPadding: 4 },
        columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' } },
        margin: { left: 14, right: 14 }
    });

    // ---- Footer ----
    const finalY = doc.lastAutoTable.finalY || 86;
    doc.setFontSize(9);
    doc.setTextColor(100, 116, 139);
    doc.text(`Processed by: ${order.createdBy || '—'}`, 14, finalY + 12);
    doc.text(`Finance Voucher: ${order.invoiceId || '—'}`, 14, finalY + 18);

    doc.save(`invoice_${safeFilename(order.id)}.pdf`);
}

/**
 * Purchase Order PDF - professional layout for approved POs.
 * @param {Object} options
 *   order    {Object}   PO record { id, supplier, requestedBy, items[{code,name,qty,price}], totalCost, status, approvedBy, invoiceId }
 *   company  {string}   Company name for header
 */
export function generatePurchaseOrderPDF({ order, company = 'Arsal ERP' }) {
    if (!pdfReady()) return;

    const doc = new jsPDFLib({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    // ---- Header band ----
    doc.setFillColor(30, 41, 59);
    doc.rect(0, 0, 210, 40, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(20);
    doc.text(company, 14, 22);
    doc.setFontSize(12);
    doc.text('PURCHASE ORDER', 14, 32);
    doc.setFontSize(9);
    doc.text(`PO #: ${order.id}`, 160, 22, { align: 'right' });
    doc.text(`Date: ${fmtDate(new Date())}`, 160, 28, { align: 'right' });

    // ---- Supplier details ----
    doc.setTextColor(30, 41, 59);
    doc.setFontSize(12);
    doc.text('Supplier:', 14, 52);
    doc.setFontSize(10);
    doc.text(order.supplier, 14, 60);
    doc.text(`Raised by: ${order.requestedBy || '—'}`, 14, 66);
    doc.text(`PO Status: ${(order.status || 'Pending').charAt(0).toUpperCase() + (order.status || 'Pending').slice(1)}`, 14, 72);

    // ---- Line items table ----
    const columns = ['Item Code', 'Item Name', 'Qty', 'Unit Price (PKR)', 'Line Total (PKR)'];
    const data = (order.items || []).map(item => [
        item.code || '-',
        item.name || '-',
        String(item.qty || 0),
        fmtPKR(item.price || item.unitPrice || 0),
        fmtPKR((Number(item.qty) || 0) * (Number(item.price || item.unitPrice) || 0))
    ]);
    data.push(['', '', '', 'Total Order Value', fmtPKR(order.totalCost || 0)]);

    autoTable(doc, {
        startY: 86,
        head: [columns],
        body: data,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontSize: 9 },
        styles: { fontSize: 9, cellPadding: 4 },
        columnStyles: { 3: { halign: 'right' }, 4: { halign: 'right' } },
        margin: { left: 14, right: 14 }
    });

    // ---- Footer ----
    const finalY = doc.lastAutoTable.finalY || 86;
    doc.setFontSize(9);
    doc.setTextColor(100, 116, 139);
    doc.text(`Approved by: ${order.approvedBy || '—'}`, 14, finalY + 12);
    doc.text(`Finance Voucher: ${order.invoiceId || 'Pending'}`, 14, finalY + 18);

    doc.save(`po_${safeFilename(order.id)}.pdf`);
}

/**
 * HR Payslip PDF - professional layout for a single employee's payslip.
 * @param {Object} options
 *   run    {Object}   Payroll run record { id, period, totalNet, invoiceId, runBy }
 *   employee {Object}   Payroll line { name, role, shift, base, tax, deductions, net, absentDays, unpaidLeaveDays, halfDays }
 *   company  {string}   Company name for header
 */
export function generatePayslipPDF({ run, employee, company = 'Arsal ERP' }) {
    if (!pdfReady()) return;

    const doc = new jsPDFLib({ orientation: 'portrait', unit: 'mm', format: 'a4' });

    // ---- Header band ----
    doc.setFillColor(30, 41, 59);
    doc.rect(0, 0, 210, 40, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFontSize(20);
    doc.text(company, 14, 22);
    doc.setFontSize(12);
    doc.text('SALARY PAYSLIP', 14, 32);
    doc.setFontSize(9);
    doc.text(`Payroll Run: ${run.id}`, 160, 22, { align: 'right' });
    doc.text(`Period: ${run.period}`, 160, 28, { align: 'right' });

    // ---- Employee details ----
    doc.setTextColor(30, 41, 59);
    doc.setFontSize(12);
    doc.text('Employee:', 14, 52);
    doc.setFontSize(10);
    doc.text(employee.name, 14, 60);
    doc.text(`Role: ${employee.role || 'Staff'} · Shift: ${employee.shift || 'General'}`, 14, 66);
    doc.text(`Employee ID: ${employee.employeeId || employee._id || '—'}`, 14, 72);

    // ---- Earnings & Deductions table ----
    const columns = ['Description', 'Amount (PKR)'];
    const base = Number(employee.base || 0);
    const tax = Number(employee.tax || 0);
    const deductions = Number(employee.deductions || 0);
    const net = Number(employee.net || 0);

    const data = [
        ['Base Salary', fmtPKR(base)],
        ['Tax Deduction (10%)', `-${fmtPKR(tax)}`]
    ];
    if (deductions > 0) {
        data.push(['Absence / Unpaid-Leave Deduction', `-${fmtPKR(deductions)}`]);
        data.push([`  (Absent: ${employee.absentDays || 0} · Unpaid Leave: ${employee.unpaidLeaveDays || 0} · Half-Day: ${employee.halfDays || 0})`, '']);
    }
    data.push(['Net Salary', fmtPKR(net)]);

    autoTable(doc, {
        startY: 84,
        head: [columns],
        body: data,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], textColor: [255, 255, 255], fontSize: 9 },
        styles: { fontSize: 9, cellPadding: 4 },
        columnStyles: { 1: { halign: 'right' } },
        margin: { left: 14, right: 14 }
    });

    // ---- Footer ----
    const finalY = doc.lastAutoTable.finalY || 84;
    doc.setFontSize(9);
    doc.setTextColor(100, 116, 139);
    doc.text(`Total Net Booked to Finance: PKR ${Number(run.totalNet || 0).toFixed(2)} (Voucher: ${run.invoiceId || '—'})`, 14, finalY + 12);
    doc.text(`Processed by: ${run.runBy || '—'}`, 14, finalY + 18);
    doc.text('Employee Signature: ____________________', 14, finalY + 26);
    doc.text('Authorised Signatory: ____________________', 14, finalY + 34);

    doc.save(`payslip_${safeFilename(employee.name)}_${run.id}.pdf`);
}

/**
 * Export an array of objects to Excel (.xlsx) using SheetJS.
 * @param {Object} options
 *   data       {Array<Object>}   Array of row objects
 *   sheetName  {string}          Worksheet name
 *   filename   {string}          Output filename (without .xlsx)
 */
export function exportToExcel({ data, sheetName = 'Export', filename = 'export' }) {
    if (!xlsxReady()) return;
    if (!data || !data.length) {
        alert('No data to export.');
        return;
    }
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    XLSX.writeFile(wb, `${safeFilename(filename)}.xlsx`);
}

/**
 * Convert an HTML <table> element into an array of row objects for Excel export.
 * Reads <th> headers and <td> cell text. Skips rows that are entirely empty/dashes.
 * @param {HTMLElement} tableElement
 * @returns {Array<Object>}
 */
export function htmlTableToData(tableElement) {
    if (!tableElement) return [];
    const rows = Array.from(tableElement.querySelectorAll('tbody tr'));
    const headers = Array.from(tableElement.querySelectorAll('thead th'))
        .map(th => th.textContent.trim());
    return rows.map(row => {
        const cells = Array.from(row.querySelectorAll('td'));
        const obj = {};
        headers.forEach((h, i) => {
            obj[h] = cells[i] ? cells[i].textContent.trim() : '';
        });
        return obj;
    }).filter(obj => Object.values(obj).some(v => v && v !== '-' && v !== ''));
}
