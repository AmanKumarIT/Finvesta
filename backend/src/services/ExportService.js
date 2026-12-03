const ExcelJS = require('exceljs');
const { EXPORT_EXCLUDED_EMAILS } = require('../config/exportExclusions');
const prisma = require('../config/database');

// Hard ceiling so a runaway query can never exhaust memory/disk on the host.
// If an export hits this, a truncation notice is appended as the last row.
const MAX_EXPORT_ROWS = 200000;
const BATCH_SIZE = 500;

// Every type that credits a sponsor. Was DIRECT_BONUS + L1-L3 only, so the
// referral-income sheet silently omitted L4-L11 and the activation commission.
// (Now L1-L21 plus DIRECT_BONUS_L2 / _L3, all via the one central list.)
const commissionService = require('./CommissionService');
const REFERRAL_INCOME_TYPES = commissionService.getSponsorIncomeTypes();

const IST_DATETIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

const IST_DATE_ONLY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });

function formatIst(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return IST_DATETIME.format(date);
}

function istDateSlug(value) {
  return IST_DATE_ONLY.format(new Date(value)); // YYYY-MM-DD
}

function toNumber(value) {
  if (value === null || value === undefined) return 0;
  const num = Number(value);
  return Number.isFinite(num) ? num : 0;
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function parseDateParam(value, fieldName) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw badRequest(`Invalid ${fieldName}`);
  }
  return date;
}

function dateRangeWhere(from, to) {
  if (!from && !to) return {};
  return {
    created_at: {
      ...(from ? { gte: from } : {}),
      ...(to ? { lte: to } : {}),
    },
  };
}

const USER_SELECT = { select: { full_name: true, email: true, phone: true } };

// Each export type: Prisma model, columns (header/value/money flag), and a
// where-builder over the shared filters. Money columns get a totals row.
const EXPORT_TYPES = {
  withdrawals: {
    sheetName: 'Withdrawals',
    model: 'withdrawal',
    statusValues: ['PENDING', 'APPROVED', 'REJECTED'],
    normalizeStatus: (s) => String(s).toUpperCase(),
    buildWhere: ({ from, to, status }) => ({
      ...dateRangeWhere(from, to),
      ...(status ? { status } : {}),
    }),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Withdrawal ID', width: 38, value: (r) => r.id },
      { header: 'Requested On', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Phone', width: 16, value: (r) => r.user?.phone || '' },
      { header: 'Wallet', width: 12, value: (r) => r.wallet_type || '' },
      { header: 'Requested Amount', width: 18, money: true, value: (r) => toNumber(r.requested_amount) },
      { header: 'Admin Charge', width: 14, money: true, value: (r) => toNumber(r.admin_charge) },
      { header: 'Net Payable', width: 16, money: true, value: (r) => toNumber(r.net_amount) },
      { header: 'UPI ID', width: 24, value: (r) => r.upi_id || '' },
      { header: 'Status', width: 12, value: (r) => r.status },
      { header: 'Processed On', width: 22, value: (r) => formatIst(r.processed_at) },
      // A principal cut made in the admin wallet editor is booked as an
      // approved principal withdrawal (15 Oct 2026); this tells them apart.
      // Appended LAST so the admin's existing column letters do not move.
      { header: 'Source', width: 16, value: (r) => (r.source === 'ADMIN' ? 'Admin deduction' : 'Member request') },
    ],
  },
  investments: {
    sheetName: 'Investment Requests',
    model: 'investmentPayment',
    statusValues: ['pending', 'approved', 'rejected'],
    normalizeStatus: (s) => String(s).toLowerCase(),
    buildWhere: ({ from, to, status }) => ({
      ...dateRangeWhere(from, to),
      ...(status ? { status } : {}),
    }),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Request ID', width: 38, value: (r) => r.id },
      { header: 'Submitted On', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Phone', width: 16, value: (r) => r.user?.phone || '' },
      { header: 'Amount Entered', width: 16, money: true, value: (r) => toNumber(r.amount_entered) },
      { header: 'Amount Credited', width: 16, money: true, value: (r) => toNumber(r.amount_credited) },
      { header: 'Status', width: 12, value: (r) => String(r.status || '').toUpperCase() },
      { header: 'Admin Note', width: 30, value: (r) => r.admin_note || '' },
      { header: 'Last Updated', width: 22, value: (r) => formatIst(r.updated_at) },
    ],
  },
  deposits: {
    sheetName: 'Principal Deposits',
    model: 'deposit',
    buildWhere: ({ from, to }) => dateRangeWhere(from, to),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Deposit ID', width: 38, value: (r) => r.id },
      { header: 'Credited On', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Phone', width: 16, value: (r) => r.user?.phone || '' },
      { header: 'Amount', width: 16, money: true, value: (r) => toNumber(r.amount) },
      { header: 'Source', width: 18, value: (r) => r.source || '' },
      { header: 'Earning ROI', width: 12, value: (r) => (r.is_active ? 'Yes' : 'No') },
      { header: 'Lock Start', width: 22, value: (r) => formatIst(r.lock_start) },
      { header: 'Lock End', width: 22, value: (r) => formatIst(r.lock_end) },
      { header: 'Last ROI On', width: 22, value: (r) => formatIst(r.last_roi_at) },
    ],
  },
  transactions: {
    sheetName: 'Transactions',
    model: 'transaction',
    buildWhere: ({ from, to }) => dateRangeWhere(from, to),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Transaction ID', width: 38, value: (r) => r.id },
      { header: 'Date', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Wallet', width: 14, value: (r) => r.wallet_type || '' },
      { header: 'Type', width: 22, value: (r) => r.type || '' },
      { header: 'Amount', width: 16, money: true, value: (r) => toNumber(r.amount) },
      { header: 'Description', width: 40, value: (r) => r.description || '' },
      { header: 'Reference ID', width: 38, value: (r) => r.reference_id || '' },
    ],
  },
  roi: {
    sheetName: 'ROI Payouts',
    model: 'transaction',
    buildWhere: ({ from, to }) => ({
      type: 'ROI',
      ...dateRangeWhere(from, to),
    }),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Transaction ID', width: 38, value: (r) => r.id },
      { header: 'Date', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Amount', width: 16, money: true, value: (r) => toNumber(r.amount) },
      { header: 'Description', width: 40, value: (r) => r.description || '' },
    ],
  },
  referrals: {
    sheetName: 'Referral Income',
    model: 'transaction',
    buildWhere: ({ from, to }) => ({
      type: { in: REFERRAL_INCOME_TYPES },
      ...dateRangeWhere(from, to),
    }),
    include: { user: USER_SELECT },
    columns: [
      { header: 'Transaction ID', width: 38, value: (r) => r.id },
      { header: 'Date', width: 22, value: (r) => formatIst(r.created_at) },
      { header: 'User', width: 24, value: (r) => r.user?.full_name || '' },
      { header: 'Email', width: 28, value: (r) => r.user?.email || '' },
      { header: 'Type', width: 20, value: (r) => r.type || '' },
      { header: 'Amount', width: 16, money: true, value: (r) => toNumber(r.amount) },
      { header: 'Description', width: 40, value: (r) => r.description || '' },
    ],
  },
};

function csvCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return value.toFixed(2);
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

class ExportService {
  listTypes() {
    return Object.keys(EXPORT_TYPES);
  }

  // Validates filters and returns everything the route needs to stream.
  // Must throw (not write) on any bad input so the route can still send JSON.
  prepare({ type, dateFrom, dateTo, status, format }) {
    const config = EXPORT_TYPES[type];
    if (!config) {
      throw badRequest(`Unknown export type "${type}". Valid: ${this.listTypes().join(', ')}`);
    }

    const normalizedFormat = String(format || 'xlsx').toLowerCase();
    if (!['xlsx', 'csv'].includes(normalizedFormat)) {
      throw badRequest('format must be xlsx or csv');
    }

    const from = parseDateParam(dateFrom, 'dateFrom');
    const to = parseDateParam(dateTo, 'dateTo');
    if (from && to && from > to) {
      throw badRequest('dateFrom must be before dateTo');
    }

    let normalizedStatus = null;
    if (status && status !== 'all' && status !== 'ALL') {
      if (!config.statusValues) {
        throw badRequest(`Export type "${type}" does not support a status filter`);
      }
      normalizedStatus = config.normalizeStatus(status);
      if (!config.statusValues.includes(normalizedStatus)) {
        throw badRequest(`Invalid status "${status}" for ${type}`);
      }
    }

    const rangeSlug = from || to
      ? `${from ? istDateSlug(from) : 'start'}_to_${to ? istDateSlug(to) : istDateSlug(new Date())}`
      : 'all_time';
    const statusSlug = normalizedStatus ? `_${normalizedStatus.toLowerCase()}` : '';
    const filename = `TFG_${type}${statusSlug}_${rangeSlug}.${normalizedFormat}`;

    return {
      config,
      format: normalizedFormat,
      filename,
      where: config.buildWhere({ from, to, status: normalizedStatus }),
    };
  }

  // Hidden members = Legacy ROI override members + the owner-listed accounts.
  // Their OWN rows are dropped by the relation filter below. But a sponsor's
  // direct bonus / activation commission row belongs to the sponsor, and its
  // description names the hidden buyer and their deposit amount, so those
  // rows must go too (owner decision 2026-09-22: the income itself is still
  // paid; it just does not appear in any admin download). Every DIRECT_BONUS(_L2/_L3)
  // references the buyer's Deposit.id; every SHOPPING_ACTIVATION_BONUS
  // references the buyer's User.id.
  async hiddenSourceFilter(model) {
    if (model !== 'transaction') return null;
    const hidden = await prisma.user.findMany({
      where: { OR: [{ legacy_roi_override: true }, { email: { in: EXPORT_EXCLUDED_EMAILS } }] },
      select: { id: true },
    });
    if (hidden.length === 0) return null;
    const hiddenIds = hidden.map((u) => u.id);
    const deposits = await prisma.deposit.findMany({
      where: { user_id: { in: hiddenIds } },
      select: { id: true },
    });
    return {
      NOT: {
        OR: [
          // Every hop of the direct bonus — DIRECT_BONUS and, for deposits
          // funded from 2 Oct 2026, DIRECT_BONUS_L2 / _L3 — references
          // the hidden buyer's Deposit.id and names them, so all go.
          { type: { in: [...commissionService.getDirectBonusTypes()] }, reference_id: { in: deposits.map((d) => d.id) } },
          { type: 'SHOPPING_ACTIVATION_BONUS', reference_id: { in: hiddenIds } },
        ],
      },
    };
  }

  async *iterateRows(config, where) {
    let cursor = null;
    let count = 0;
    const sourceFilter = await this.hiddenSourceFilter(config.model);
    for (;;) {
      const rows = await prisma[config.model].findMany({
        // Enforce at the query boundary for every format, page and total:
        // no Legacy ROI override members, none of the owner-listed accounts,
        // and no sponsor bonus rows that were earned on a hidden member.
        where: {
          AND: [
            where,
            { user: { legacy_roi_override: false } },
            { user: { email: { notIn: EXPORT_EXCLUDED_EMAILS } } },
            ...(sourceFilter ? [sourceFilter] : []),
          ],
        },
        include: config.include,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: BATCH_SIZE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) return;
      for (const row of rows) {
        yield row;
        count += 1;
        if (count >= MAX_EXPORT_ROWS) {
          yield { __truncated: true };
          return;
        }
      }
      if (rows.length < BATCH_SIZE) return;
      cursor = rows[rows.length - 1].id;
    }
  }

  async streamCsv(res, config, where) {
    // UTF-8 BOM so Excel / WPS Office detect the encoding and parse columns.
    res.write(Buffer.from([0xef, 0xbb, 0xbf]));
    res.write(config.columns.map((c) => csvCell(c.header)).join(',') + '\r\n');

    const totals = config.columns.map(() => 0);
    let truncated = false;

    for await (const row of this.iterateRows(config, where)) {
      if (row.__truncated) {
        truncated = true;
        break;
      }
      const cells = config.columns.map((col, i) => {
        const value = col.value(row);
        if (col.money) totals[i] += value;
        return csvCell(value);
      });
      res.write(cells.join(',') + '\r\n');
    }

    if (config.columns.some((c) => c.money)) {
      const totalRow = config.columns.map((col, i) => {
        if (col.money) return totals[i].toFixed(2);
        return i === 0 ? 'TOTAL' : '';
      });
      res.write(totalRow.join(',') + '\r\n');
    }
    if (truncated) {
      res.write(csvCell(`NOTE: export truncated at ${MAX_EXPORT_ROWS} rows — narrow the date range for the rest`) + '\r\n');
    }
    res.end();
  }

  async streamXlsx(res, config, where) {
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
    const sheet = workbook.addWorksheet(config.sheetName, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    sheet.columns = config.columns.map((c) => ({ header: c.header, width: c.width }));
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF5B21B6' } };
    headerRow.commit();

    const totals = config.columns.map(() => 0);
    let truncated = false;

    for await (const row of this.iterateRows(config, where)) {
      if (row.__truncated) {
        truncated = true;
        break;
      }
      const values = config.columns.map((col, i) => {
        const value = col.value(row);
        if (col.money) totals[i] += value;
        return value;
      });
      const excelRow = sheet.addRow(values);
      config.columns.forEach((col, i) => {
        if (col.money) excelRow.getCell(i + 1).numFmt = '#,##0.00';
      });
      excelRow.commit();
    }

    if (config.columns.some((c) => c.money)) {
      const totalValues = config.columns.map((col, i) => {
        if (col.money) return totals[i];
        return i === 0 ? 'TOTAL' : '';
      });
      const totalRow = sheet.addRow(totalValues);
      totalRow.font = { bold: true };
      config.columns.forEach((col, i) => {
        if (col.money) totalRow.getCell(i + 1).numFmt = '#,##0.00';
      });
      totalRow.commit();
    }
    if (truncated) {
      const noteRow = sheet.addRow([`NOTE: export truncated at ${MAX_EXPORT_ROWS} rows — narrow the date range for the rest`]);
      noteRow.font = { bold: true, color: { argb: 'FFB91C1C' } };
      noteRow.commit();
    }

    await workbook.commit();
  }

  async streamExport(res, params) {
    const { config, format, filename, where } = this.prepare(params);

    res.setHeader(
      'Content-Type',
      format === 'csv'
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.setHeader('Cache-Control', 'no-store');

    if (format === 'csv') {
      await this.streamCsv(res, config, where);
    } else {
      await this.streamXlsx(res, config, where);
    }
  }
}

module.exports = new ExportService();
