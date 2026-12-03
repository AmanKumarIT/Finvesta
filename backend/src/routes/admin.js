const express = require('express');
const router = express.Router();
const adminService = require('../services/AdminService');
const withdrawalService = require('../services/WithdrawalService');
const withdrawalReactivationService = require('../services/WithdrawalReactivationService');
const prisma = require('../config/database');
const roiResetService = require('../services/RoiResetService');
const roiService = require('../services/ROIService');
const specialRoiService = require('../services/SpecialRoiService');
const capService = require('../services/CapService');
const paymentService = require('../services/PaymentService');
const teamTurnoverService = require('../services/TeamTurnoverService');
const analyticsService = require('../services/AnalyticsService');
const promotionService = require('../services/PromotionService');
const graphService = require('../services/GraphService');
const exportService = require('../services/ExportService');
const activationService = require('../services/ActivationService');
const shoppingBillService = require('../services/ShoppingBillService');
const commerceLinkService = require('../services/CommerceLinkService');
const commerceInboxService = require('../services/CommerceInboxService');
const upload = require('../middleware/upload');
const { authMiddleware, adminMiddleware } = require('../middleware/auth');

// All admin routes require auth + admin role
router.use(authMiddleware, adminMiddleware);

// Bounded because `ticket` is persisted into ShoppingBill.correlation_id AND,
// via logTransition, ActivationEvent.correlation_id. Every sibling admin
// free-text field is trimmed and capped; this one was passed through raw, so
// a single request could push megabytes into two audit tables.
function parseTicket(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}

function parseBool(value) {
  return value === 'true' || value === '1' || value === true;
}

// Dashboard stats
router.get('/dashboard', async (req, res, next) => {
  try {
    const stats = await adminService.getDashboardStats();
    res.json(stats);
  } catch (error) {
    next(error);
  }
});

// Analytics

// Headline metrics: daily/weekly/monthly ROI delivered, withdrawals & turnover
// (IST calendar windows with previous-period comparisons).
router.get('/analytics/summary', async (req, res, next) => {
  try {
    const summary = await analyticsService.getSummary();
    res.json(summary);
  } catch (error) {
    next(error);
  }
});

// Team-turnover leaderboard (materialized snapshot), ranked + paginated.
router.get('/analytics/leaderboard', async (req, res, next) => {
  try {
    const { page, limit, search } = req.query;
    const result = await analyticsService.getLeaderboard({
      page: parseInt(page, 10) || 1,
      limit: parseInt(limit, 10) || 50,
      search: search || '',
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Force an immediate leaderboard recompute ("Refresh now").
router.post('/analytics/leaderboard/refresh', async (req, res, next) => {
  try {
    const result = await analyticsService.recomputeLeaderboard();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Users list
router.get('/users', async (req, res, next) => {
  try {
    const { page, limit, search } = req.query;
    const result = await adminService.getUsers({
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 20,
      search: search || '',
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// User referral tree
router.get('/users/:userId/referrals', async (req, res, next) => {
  try {
    const tree = await adminService.getUserReferralTree(req.params.userId);
    res.json(tree);
  } catch (error) {
    next(error);
  }
});

router.get('/users/:userId/team-turnover', async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
      return res.status(400).json({ error: 'Invalid userId' });
    }
    const data = await teamTurnoverService.getTeamTurnover(userId);
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

// Get single user details
router.get('/users/:userId', async (req, res, next) => {
  try {
    const user = await adminService.getUserById(req.params.userId);
    res.json(user);
  } catch (error) {
    next(error);
  }
});

// Reset user password
router.put('/users/:userId/reset-password', async (req, res, next) => {
  try {
    const { newPassword } = req.body;
    const result = await adminService.resetUserPassword(req.params.userId, newPassword);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Update user details
router.put('/users/:userId', async (req, res, next) => {
  try {
    const user = await adminService.updateUser(req.params.userId, req.body);
    res.json(user);
  } catch (error) {
    next(error);
  }
});

// Update user wallet
router.put('/users/:userId/wallet', async (req, res, next) => {
  try {
    const { override_cap, ...walletData } = req.body || {};
    const wallet = await adminService.updateUserWallet(req.params.userId, {
      ...walletData,
      // Normalized here rather than in the service so a form-encoded client's
      // "false" cannot arrive at the 3X guard as a truthy waiver. `reason`
      // rides through untouched in walletData; the service requires it to be
      // non-empty whenever this flag is set.
      override_cap: parseBool(override_cap),
    });
    graphService.clearAdminCache();
    res.json(wallet);
  } catch (error) {
    next(error);
  }
});

// Reverse an admin top-up entered in error: principal out, deposit removed,
// renewal slots it cleared reopened; the uplines keep the referral bonus
// (owner, 15 Oct 2026). Only `source: 'ADMIN'` deposits. A reason is required.
router.post('/deposits/:depositId/reverse', async (req, res, next) => {
  try {
    const result = await adminService.reverseAdminTopup(req.params.depositId, {
      reason: req.body?.reason,
      actorId: req.user.id,
    });
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Delete user
router.delete('/users/:userId', async (req, res, next) => {
  try {
    const result = await adminService.deleteUser(req.params.userId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Promote user to core member
router.post('/users/:userId/promote-core', async (req, res, next) => {
  try {
    const result = await adminService.toggleCoreMember(req.params.userId, true);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Demote user from core member
router.post('/users/:userId/demote-core', async (req, res, next) => {
  try {
    const result = await adminService.toggleCoreMember(req.params.userId, false);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Special ROI program (per user)

// Enable the special ROI program for a user (optionally with custom
// rate_percent / duration_days). Starts a cycle immediately if the user is
// already active; otherwise the daily run starts it on the first eligible day.
router.post('/users/:userId/special-roi', async (req, res, next) => {
  try {
    const { rate_percent, duration_days } = req.body;
    const result = await specialRoiService.enableForUser(req.params.userId, {
      ratePercent: rate_percent,
      durationDays: duration_days,
    });
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Disable the special ROI program: clears the flag + cancels the active cycle.
// The user rejoins the standard 1%/day ROI pool on the next run.
router.delete('/users/:userId/special-roi', async (req, res, next) => {
  try {
    const result = await specialRoiService.disableForUser(req.params.userId);
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Current special-ROI status + cycle progress for a user.
router.get('/users/:userId/special-roi', async (req, res, next) => {
  try {
    const result = await specialRoiService.getUserStatus(req.params.userId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Legacy ROI override (per user)
// Grants (or revokes) this member's FUTURE deposits the pre-cutoff, uncapped
// ROI policy instead of the default 3X cap. Explicit admin action, reason
// mandatory, audited on ActivationEvent. Never affects deposits already
// created, and never inherited by anyone this member refers — see
// CapService.depositCapFields.
// Body: { enable: boolean, reason, ticket? }
router.post('/users/:userId/legacy-roi-override', async (req, res, next) => {
  try {
    const { enable, reason, ticket } = req.body || {};
    const result = await capService.setLegacyRoiOverride(req.params.userId, {
      enable: enable === true || enable === 'true',
      reason,
      actorId: req.user.id,
      correlationId: ticket ? String(ticket) : null,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Current legacy-ROI override status for a user.
router.get('/users/:userId/legacy-roi-override', async (req, res, next) => {
  try {
    const result = await capService.getLegacyRoiStatus(req.params.userId);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Future Nova ₹10,000 top-up exemptions
// List members (searchable) with their income-withdrawal exemption flag.
// Query: page, limit, search, only_exempt=1
router.get('/withdrawal-exemptions', async (req, res, next) => {
  try {
    const { page, limit, search, only_exempt } = req.query;
    res.json(await withdrawalReactivationService.listForAdmin(prisma, {
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 20,
      search: search || '',
      onlyExempt: only_exempt === '1' || only_exempt === 'true',
    }));
  } catch (error) {
    next(error);
  }
});

// Grant / revoke the exemption for one member. Body: { enable: boolean, reason? }
router.post('/users/:userId/withdrawal-exemption', async (req, res, next) => {
  try {
    const { enable, reason } = req.body || {};
    if (![true, false, 'true', 'false'].includes(enable)) {
      return res.status(400).json({ error: 'enable must be true or false' });
    }
    res.json(await withdrawalReactivationService.setExemption(prisma, req.params.userId, {
      enable: enable === true || enable === 'true',
      reason,
      actorId: req.user.id,
    }));
  } catch (error) {
    next(error);
  }
});

// Deposits funded in the last N hours (default 24), across every member —
// backs the "Old RoI" quick-grant list. Read-only.
router.get('/deposits/recent', async (req, res, next) => {
  try {
    const hours = req.query.hours ? Number(req.query.hours) : 24;
    const deposits = await capService.getRecentDeposits({ hours });
    res.json({ deposits });
  } catch (error) {
    next(error);
  }
});

// "Old RoI" — one-click legacy ROI grant, no reason required. Always grants;
// revoking still goes through POST /users/:userId/legacy-roi-override above,
// which requires one. See CapService.quickGrantLegacyRoi.
router.post('/users/:userId/legacy-roi-quick-grant', async (req, res, next) => {
  try {
    const result = await capService.quickGrantLegacyRoi(req.params.userId, {
      actorId: req.user.id,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Withdrawals
// ROI balance reset
// Read-only preview: what WOULD be zeroed, and what would survive. Writes
// nothing, so it is safe to poll from the dashboard.
router.get('/roi-reset/preview', async (req, res, next) => {
  try {
    res.json(await roiResetService.preview());
  } catch (error) {
    next(error);
  }
});

// The audit trail: who held how much, and how much was removed.
router.get('/roi-reset/report', async (req, res, next) => {
  try {
    res.json(await roiResetService.report({ limit: req.query.limit, offset: req.query.offset }));
  } catch (error) {
    next(error);
  }
});

// Execute. Deliberately requires an explicit `confirm: "RESET"` in the body on
// top of admin auth: this permanently removes money from member wallets, and a
// mis-click on a dashboard button must not be enough to trigger it. Idempotent —
// a second call after a completed run does nothing.
router.post('/roi-reset/run', async (req, res, next) => {
  try {
    if ((req.body || {}).confirm !== 'RESET') {
      return res.status(400).json({
        error: 'This permanently zeroes member ROI balances. Send { "confirm": "RESET" } to proceed.',
        preview_endpoint: '/api/admin/roi-reset/preview',
      });
    }
    const result = await roiResetService.run({ dryRun: false });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Is the approval freeze on, and for which wallets? Read-only, so the admin UI
// can say "approvals are paused" instead of surfacing a bare 423 on every click.
router.get('/withdrawals/freeze-state', async (req, res, next) => {
  try {
    res.json(withdrawalService.getFreezeState());
  } catch (error) {
    next(error);
  }
});

router.get('/withdrawals', async (req, res, next) => {
  try {
    const { status, page, limit, search, dateFrom, dateTo, cursor, summary, counts, sort } = req.query;
    const result = await adminService.getAllWithdrawals({
      status,
      sort,
      page,
      limit,
      search,
      dateFrom,
      dateTo,
      cursor,
      includeSummary: parseBool(summary),
      includeStatusCounts: parseBool(counts),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.post('/withdrawals/:id/approve', async (req, res, next) => {
  try {
    const withdrawal = await withdrawalService.approveWithdrawal(req.params.id);
    graphService.clearAdminCache();
    res.json(withdrawal);
  } catch (error) {
    next(error);
  }
});

router.post('/withdrawals/:id/reject', async (req, res, next) => {
  try {
    const withdrawal = await withdrawalService.rejectWithdrawal(req.params.id, req.body?.reason);
    graphService.clearAdminCache();
    res.json(withdrawal);
  } catch (error) {
    next(error);
  }
});

// ROI settings
router.put('/settings/roi', async (req, res, next) => {
  try {
    const { daily_roi_percentage } = req.body;
    if (!daily_roi_percentage) {
      return res.status(400).json({ error: 'daily_roi_percentage is required' });
    }
    const settings = await adminService.updateROIPercentage(parseFloat(daily_roi_percentage));
    res.json(settings);
  } catch (error) {
    next(error);
  }
});

// Transactions
router.get('/transactions', async (req, res, next) => {
  try {
    const { page, limit, type } = req.query;
    const result = await adminService.getAllTransactions({
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 50,
      type,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Retroactive: create Deposit records + direct bonus (5% legacy / 3-2-1% split) for all admin-added principal
// that was never tracked. Safe to run multiple times (idempotent).
router.post('/retroactive-adjustments', async (req, res, next) => {
  try {
    const result = await adminService.processRetroactiveAdjustments();
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Manual ROI trigger
router.post('/roi/run', async (req, res, next) => {
  try {
    const { force } = req.body;
    const result = await roiService.manualRun(force === true);
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Manual Special-ROI run (admin)
router.post('/special-roi/run', async (req, res, next) => {
  try {
    const { force } = req.body;
    const result = await specialRoiService.manualRun(force === true);
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// ROI system status
router.get('/roi/status', async (req, res, next) => {
  try {
    const status = await roiService.getStatus();
    res.json(status);
  } catch (error) {
    next(error);
  }
});

// ROI run history
router.get('/roi/history', async (req, res, next) => {
  try {
    const { limit } = req.query;
    const history = await roiService.getRunHistory(parseInt(limit) || 10);
    res.json(history);
  } catch (error) {
    next(error);
  }
});

// User Financial Details (admin deep-dive)
router.get('/users/:userId/financials', async (req, res, next) => {
  try {
    const details = await adminService.getUserFinancialDetails(req.params.userId);
    res.json(details);
  } catch (error) {
    next(error);
  }
});

// Bill-approval activation
// Design: docs/specs/2026-09-02-manual-bill-activation.md

// Full activation view for one member: derived state, every bill they have
// submitted, and the append-only event history behind the decision.
router.get('/users/:userId/activation', async (req, res, next) => {
  try {
    const view = await activationService.adminView(req.params.userId);
    res.json(view);
  } catch (error) {
    next(error);
  }
});

// Emergency override — scoped to one member, reason mandatory, append-only
// audit. The normal path is an approved shopping bill, NOT this.
// Body: { enable: boolean, reason, ticket? }
router.post('/users/:userId/activation-override', async (req, res, next) => {
  try {
    const { enable, reason, ticket } = req.body || {};
    const state = await activationService.setOverride(req.params.userId, {
      enable: enable === true || enable === 'true',
      reason,
      actorId: req.user.id,
      correlationId: ticket ? String(ticket) : null,
    });
    res.json(state);
  } catch (error) {
    next(error);
  }
});

// Reconciliation hold on/off — same shape, opposite direction.
router.post('/users/:userId/activation-hold', async (req, res, next) => {
  try {
    const { enable, reason, ticket } = req.body || {};
    const state = await activationService.setHold(req.params.userId, {
      enable: enable === true || enable === 'true',
      reason,
      actorId: req.user.id,
      correlationId: ticket ? String(ticket) : null,
    });
    res.json(state);
  } catch (error) {
    next(error);
  }
});

// Revoke a Store link (support workflow; reason mandatory, audited).
router.post('/users/:userId/revoke-commerce-link', async (req, res, next) => {
  try {
    const result = await commerceLinkService.revoke(req.params.userId, {
      reason: req.body?.reason,
      actorId: req.user.id,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Commerce inbox review queue — ?status=FAILED surfaces events needing a human.
router.get('/commerce/inbox', async (req, res, next) => {
  try {
    const rows = await commerceInboxService.listInbox({
      status: req.query.status,
      limit: req.query.limit,
    });
    res.json(rows);
  } catch (error) {
    next(error);
  }
});

// Read-only reconciliation against the Store's authoritative export. Reports
// mismatches; moves no money, rewrites no rows.
router.post('/commerce/reconcile', async (req, res, next) => {
  try {
    const report = await commerceInboxService.reconcile({
      sinceDays: req.body?.sinceDays,
    });
    res.json(report);
  } catch (error) {
    next(error);
  }
});

// Shopping bill review queue
// Approving a bill is what activates a member's ID: it opens their withdrawals
// and starts their sponsor earning from them. Treat it as a money action.

// The queue. ?status=PENDING is the working view; ?search= matches the member's
// name, email, phone or referral code.
router.get('/bills', async (req, res, next) => {
  try {
    res.json(
      await shoppingBillService.listBills({
        status: req.query.status,
        search: req.query.search,
        limit: req.query.limit,
        offset: req.query.offset,
      })
    );
  } catch (error) {
    next(error);
  }
});

// Approve for the amount the admin actually read on the bill.
// Body: { verified_amount, admin_note?, ticket? }
router.post('/bills/:id/approve', async (req, res, next) => {
  try {
    const result = await shoppingBillService.approveBill(req.params.id, {
      verifiedAmount: req.body?.verified_amount,
      adminNote: req.body?.admin_note,
      actorId: req.user.id,
      correlationId: parseTicket(req.body?.ticket),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Reject a pending bill. The reason is mandatory and is shown to the member.
router.post('/bills/:id/reject', async (req, res, next) => {
  try {
    const bill = await shoppingBillService.rejectBill(req.params.id, {
      adminNote: req.body?.admin_note,
      actorId: req.user.id,
      correlationId: parseTicket(req.body?.ticket),
    });
    res.json(bill);
  } catch (error) {
    next(error);
  }
});

// Undo an approval. If this drops the member back under the requirement their
// ID goes inactive again. The sponsor's already-paid 10% is NOT clawed back —
// see the note on ShoppingBillService.revokeBill.
router.post('/bills/:id/revoke', async (req, res, next) => {
  try {
    const result = await shoppingBillService.revokeBill(req.params.id, {
      adminNote: req.body?.admin_note,
      actorId: req.user.id,
      correlationId: parseTicket(req.body?.ticket),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Investment Payments (Manual UPI verification)

// All payment requests, filterable by ?status=
router.get('/investments', async (req, res, next) => {
  try {
    const { status, page, limit, search, dateFrom, dateTo, cursor, summary, counts } = req.query;
    const result = await paymentService.getAllPayments({
      status,
      page,
      limit,
      search,
      dateFrom,
      dateTo,
      cursor,
      includeSummary: parseBool(summary),
      includeStatusCounts: parseBool(counts),
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Approve a payment
router.post('/investments/:id/approve', async (req, res, next) => {
  try {
    const { amount_to_credit, admin_note } = req.body;

    // Validate amount_to_credit if provided
    if (amount_to_credit !== undefined && amount_to_credit !== null) {
      const parsed = Number(amount_to_credit);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100000000) {
        return res.status(400).json({ error: 'amount_to_credit must be a valid positive number (max 10 crore)' });
      }
    }

    // Validate admin_note length
    if (admin_note && typeof admin_note === 'string' && admin_note.length > 500) {
      return res.status(400).json({ error: 'admin_note must be 500 characters or less' });
    }

    const result = await paymentService.approvePayment(
      req.params.id,
      amount_to_credit ? parseFloat(amount_to_credit) : null,
      admin_note
    );
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Reject a payment
router.post('/investments/:id/reject', async (req, res, next) => {
  try {
    const { admin_note } = req.body;
    const result = await paymentService.rejectPayment(req.params.id, admin_note);
    graphService.clearAdminCache();
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// Get payment settings
router.get('/payment-settings', async (req, res, next) => {
  try {
    const settings = await paymentService.getPaymentSettings();
    res.json(settings);
  } catch (error) {
    next(error);
  }
});

// Update payment settings (with optional QR image upload)
router.post('/payment-settings', upload.single('qr_image'), async (req, res, next) => {
  try {
    const data = {};
    if (req.body.upi_id !== undefined) data.upi_id = req.body.upi_id;
    if (req.body.account_holder !== undefined) data.account_holder = req.body.account_holder;
    if (req.body.bank_name !== undefined) data.bank_name = req.body.bank_name;
    if (req.body.bank_branch !== undefined) data.bank_branch = req.body.bank_branch;
    if (req.body.ifsc_code !== undefined) data.ifsc_code = req.body.ifsc_code;
    if (req.body.account_number !== undefined) data.account_number = req.body.account_number;
    // Cloudinary returns full URL in path, local storage uses filename
    if (req.file) data.qr_image_url = req.file.path || `/uploads/${req.file.filename}`;

    const settings = await paymentService.updatePaymentSettings(data);
    res.json(settings);
  } catch (error) {
    next(error);
  }
});

// History exports (CSV / Excel downloads)
// Streams the file, so all validation happens in prepare() before any byte is
// written; once headers are sent we can only abort the socket on error.
router.get('/export/:type', async (req, res, next) => {
  try {
    const { dateFrom, dateTo, status, format } = req.query;
    await exportService.streamExport(res, {
      type: req.params.type,
      dateFrom,
      dateTo,
      status,
      format,
    });
  } catch (error) {
    if (res.headersSent) {
      console.error('Export stream failed mid-flight:', error);
      res.destroy(error);
      return;
    }
    next(error);
  }
});

// Promotions / Advertisements

router.get('/promotions', async (req, res, next) => {
  try {
    const items = await promotionService.list({ includeInactive: true });
    res.json({ success: true, data: items });
  } catch (error) {
    next(error);
  }
});

router.get('/promotions/:id', async (req, res, next) => {
  try {
    const promo = await promotionService.getById(req.params.id);
    if (!promo) return res.status(404).json({ error: 'Promotion not found' });
    res.json({ success: true, data: promo });
  } catch (error) {
    next(error);
  }
});

router.post('/promotions', upload.single('image'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Poster image is required' });
    if (!req.body.title || !req.body.title.trim()) return res.status(400).json({ error: 'Title is required' });

    const image_url = req.file.path || `/uploads/${req.file.filename}`;
    const promo = await promotionService.create({
      title: req.body.title.trim(),
      description: req.body.description,
      image_url,
      link_url: req.body.link_url,
      cta_text: req.body.cta_text,
      is_active: req.body.is_active !== 'false',
      priority: req.body.priority ? parseInt(req.body.priority, 10) : 0,
      starts_at: req.body.starts_at || undefined,
      ends_at: req.body.ends_at || undefined,
    });
    res.status(201).json({ success: true, data: promo });
  } catch (error) {
    next(error);
  }
});

router.patch('/promotions/:id', upload.single('image'), async (req, res, next) => {
  try {
    const data = { ...req.body };
    if (req.file) data.image_url = req.file.path || `/uploads/${req.file.filename}`;
    if (data.is_active !== undefined) data.is_active = data.is_active === 'true' || data.is_active === true;
    const promo = await promotionService.update(req.params.id, data);
    res.json({ success: true, data: promo });
  } catch (error) {
    next(error);
  }
});

router.delete('/promotions/:id', async (req, res, next) => {
  try {
    await promotionService.remove(req.params.id);
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.post('/promotions/:id/reset-views', async (req, res, next) => {
  try {
    const result = await promotionService.resetViews(req.params.id);
    res.json({ success: true, deleted: result.count });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
