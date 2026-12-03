/**
 * @file API surface for the manual shopping-bill activation gate.
 *
 * Accounts registered on/after 1 Sept 2026 IST are INACTIVE until an admin has
 * approved uploaded shopping bills totalling the required amount. Inactive
 * costs two things: the member cannot withdraw from any wallet, and their
 * sponsor earns nothing from them until it activates (at which point the
 * referral bonus on their deposits is paid: 3% / 2% / 1% up three uplines on
 * money invested from 2 Oct 2026 whatever the join date, 5% to the sponsor on
 * money invested before then). Every
 * consumer — dashboard card, member
 * activation page, wallet block panel, admin queue, admin per-member panel —
 * goes through this module so the endpoints live in one place.
 *
 * All money crosses this boundary as rupee STRINGS ("2000.00"). Formatting and
 * validation live in ./model/bills.js so they can be tested without a browser.
 */
import api from '../../lib/api';

// Member

/** GET /activation/status — the whole gate state for the logged-in member. */
export async function fetchActivationStatus() {
  const res = await api.get('/activation/status');
  return res.data;
}

/** GET /activation/bills — the member's own submissions, newest first. */
export async function fetchMemberBills() {
  const res = await api.get('/activation/bills');
  return res.data;
}

/**
 * POST /activation/bill — multipart. The file field is `bill`; `amount` is
 * required, the rest optional. The caller compresses the photo first
 * (lib/compressImage) — this only assembles and sends it.
 *
 * @param {{ file: File, amount: string, billNumber?: string, shopName?: string, billDate?: string }} draft
 */
export async function uploadBill({ file, amount, billNumber, shopName, billDate }) {
  const form = new FormData();
  form.append('bill', file);
  form.append('amount', String(amount));
  if (billNumber?.trim()) form.append('bill_number', billNumber.trim());
  if (shopName?.trim()) form.append('shop_name', shopName.trim());
  if (billDate) form.append('bill_date', billDate);

  const res = await api.post('/activation/bill', form, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return res.data;
}

// Admin

/** GET /admin/bills — the review queue, filtered by status and free-text search. */
export async function fetchAdminBills({ status, search, limit = 50, offset = 0, signal } = {}) {
  const res = await api.get('/admin/bills', {
    params: {
      status: status || undefined,
      search: search || undefined,
      limit,
      offset,
    },
    signal,
  });
  return res.data;
}

/**
 * POST /admin/bills/:id/approve — `verifiedAmount` is what the admin READ on
 * the document, never what the member claimed: it is the figure that reaches
 * the activation threshold and pays the sponsor's 10%.
 */
export async function approveBill(billId, { verifiedAmount, adminNote, ticket }) {
  const body = { verified_amount: verifiedAmount };
  if (adminNote?.trim()) body.admin_note = adminNote.trim();
  if (ticket?.trim()) body.ticket = ticket.trim();
  const res = await api.post(`/admin/bills/${billId}/approve`, body);
  return res.data;
}

/** POST /admin/bills/:id/reject — the note is mandatory and is shown to the member. */
export async function rejectBill(billId, { adminNote, ticket }) {
  const body = { admin_note: adminNote?.trim() };
  if (ticket?.trim()) body.ticket = ticket.trim();
  const res = await api.post(`/admin/bills/${billId}/reject`, body);
  return res.data;
}

/** POST /admin/bills/:id/revoke — undo an approval; can drop the ID back to inactive. */
export async function revokeBill(billId, { adminNote, ticket }) {
  const body = { admin_note: adminNote?.trim() };
  if (ticket?.trim()) body.ticket = ticket.trim();
  const res = await api.post(`/admin/bills/${billId}/revoke`, body);
  return res.data;
}

/** GET /admin/users/:userId/activation → { state, bills, events }. */
export async function fetchAdminUserActivation(userId) {
  const res = await api.get(`/admin/users/${userId}/activation`);
  return res.data;
}

/** POST /admin/users/:userId/activation-override — reason mandatory, audited. */
export async function setActivationOverride(userId, { enable, reason, ticket }) {
  const body = { enable, reason };
  if (ticket) body.ticket = ticket;
  const res = await api.post(`/admin/users/${userId}/activation-override`, body);
  return res.data;
}

/** POST /admin/users/:userId/activation-hold — same shape, opposite direction. */
export async function setActivationHold(userId, { enable, reason, ticket }) {
  const body = { enable, reason };
  if (ticket) body.ticket = ticket;
  const res = await api.post(`/admin/users/${userId}/activation-hold`, body);
  return res.data;
}
