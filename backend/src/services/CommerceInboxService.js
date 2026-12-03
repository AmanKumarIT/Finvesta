const prisma = require('../config/database');
const { signRequest } = require('../utils/commerceHmac');

// Commerce event inbox — the TFG half of the Store→TFG event pipe
// The Store publishes PER-ORDER QUALIFICATION SNAPSHOTS, not deltas: each
// event carries the order's CURRENT net qualifying merchandise value and a
// monotonic per-order sequence number. That shape makes every failure mode
// boring:
//   duplicate delivery   → inbox PK (event id) answers 200 duplicate:true
//   out-of-order arrival → order_seq comparison ignores the stale one
//   retry after timeout  → same snapshot upserted to the same values
//   missed event         → the next snapshot carries the full truth anyway
//
// Events for a Store account with no ACTIVE link are receipted as
// FAILED:no_link and acknowledged 200 — the Store re-emits a backfill snapshot
// for every eligible order right after a link is created, so nothing is lost
// and nothing needs retrying.
//
// The receipt and the projection write happen in ONE local transaction. No
// remote call ever happens in here — ROI and withdrawal correctness never
// depend on the Store being up.
//
// THIS DECIDES NOTHING ANY MORE. It used to recompute qualification and flip
// members ACTIVE/SUSPENDED; that was removed on 2026-09-02. Activation comes
// from an admin-approved shopping bill and from nothing else (see
// ShoppingBillService). What survives here is shopping HISTORY.

const EVENT_TYPE = 'order.qualification.v1';

function badPayload(field) {
  const err = new Error(`Invalid event payload: ${field}`);
  err.status = 400;
  err.code = 'EVENT_SCHEMA_INVALID';
  err.isOperational = true;
  return err;
}

class CommerceInboxService {
  /**
   * Validate + apply one signed, parsed event. Returns the HTTP-shaped result
   * the route serialises. Throws only for schema violations (→ 400).
   */
  async applyEvent(event, { headerEventId }) {
    // Schema validation (strict — a money-bearing payload is never guessed at)
    if (!event || typeof event !== 'object') throw badPayload('body');
    const id = String(event.event_id || '');
    if (!id || id !== headerEventId) throw badPayload('event_id (must match x-tfg-event-id)');
    if (event.event_type !== EVENT_TYPE) throw badPayload('event_type');
    const orderId = String(event.order_id || '');
    if (!orderId) throw badPayload('order_id');
    const orderSeq = Number(event.order_seq);
    if (!Number.isInteger(orderSeq) || orderSeq < 0) throw badPayload('order_seq');
    const ecomUserId = String(event.ecom_user_id || '');
    if (!ecomUserId) throw badPayload('ecom_user_id');
    const netPaise = Number(event.net_eligible_paise);
    if (!Number.isInteger(netPaise) || netPaise < 0) throw badPayload('net_eligible_paise');
    const orderState = String(event.order_state || '');
    if (!orderState) throw badPayload('order_state');
    const orderCreatedAt = new Date(event.order_created_at || NaN);
    if (Number.isNaN(orderCreatedAt.getTime())) throw badPayload('order_created_at');

    // One atomic transaction: receipt + projection + recompute
    // The receipt create rides INSIDE the same transaction as the apply, so a
    // crash at any point persists either everything or nothing — a retry of
    // the same event id can never be answered "duplicate" for work that was
    // never done. A genuine duplicate delivery hits the receipt PK (P2002),
    // aborts the transaction untouched, and is acknowledged below.
    let outcome;
    try {
      outcome = await prisma.$transaction(async (tx) => {
        await tx.commerceInboxEvent.create({
          data: {
            id,
            producer: String(event.producer || 'tfg-ecommerce'),
            event_type: event.event_type,
            schema_ver: Number(event.schema_ver) || 1,
            order_id: orderId,
            order_seq: orderSeq,
            payload: event,
          },
        });

        const link = await tx.ecommerceLink.findUnique({
          where: { ecom_user_id: ecomUserId },
          select: { user_id: true, status: true },
        });
        if (!link || link.status !== 'ACTIVE') {
          await tx.commerceInboxEvent.update({
            where: { id },
            data: { status: 'FAILED', error: 'no_link', processed_at: new Date() },
          });
          return { applied: false, reason: 'no_link' };
        }
        const userId = link.user_id;

        const existing = await tx.commerceOrderProjection.findUnique({
          where: { order_id: orderId },
          select: { order_seq: true, user_id: true },
        });
        if (existing && existing.order_seq > orderSeq) {
          await tx.commerceInboxEvent.update({
            where: { id },
            data: { status: 'IGNORED_STALE', processed_at: new Date() },
          });
          return { applied: false, reason: 'stale' };
        }
        if (existing && existing.user_id !== userId) {
          // An order can never move between members; a re-attributed order is
          // a conflict for a human, not something to overwrite quietly.
          await tx.commerceInboxEvent.update({
            where: { id },
            data: { status: 'FAILED', error: 'user_mismatch', processed_at: new Date() },
          });
          return { applied: false, reason: 'user_mismatch' };
        }

        await tx.commerceOrderProjection.upsert({
          where: { order_id: orderId },
          create: {
            order_id: orderId,
            user_id: userId,
            ecom_user_id: ecomUserId,
            order_seq: orderSeq,
            net_eligible_paise: netPaise,
            order_state: orderState,
            channel: event.channel ? String(event.channel) : null,
            order_created_at: orderCreatedAt,
          },
          update: {
            order_seq: orderSeq,
            net_eligible_paise: netPaise,
            order_state: orderState,
            channel: event.channel ? String(event.channel) : null,
          },
        });

        // NO ACTIVATION HERE, DELIBERATELY (owner decision, 2026-09-02).
        // This used to recompute qualification and flip the member ACTIVE, and
        // that is exactly what broke: an order only ever counted once an admin
        // had marked it DELIVERED, so a member who paid online sat inactive
        // with a paid order and nothing to show for it. Activation now comes
        // from an admin-approved shopping bill and from nothing else — see
        // ShoppingBillService. This inbox records what was bought, and records
        // only that.
        await tx.commerceInboxEvent.update({
          where: { id },
          data: { status: 'APPLIED', processed_at: new Date() },
        });

        return { applied: true, net_paise: netPaise };
      });
    } catch (e) {
      // A duplicate delivery: the receipt PK fired, the transaction aborted
      // with zero writes, and the original processing (whatever its outcome)
      // stands. Acknowledge idempotently.
      if (e.code === 'P2002') {
        return { http: 200, body: { ok: true, duplicate: true } };
      }
      // Anything else rolled the WHOLE transaction back — receipt included —
      // so the Store's retry of this event id genuinely reprocesses. 5xx.
      throw e;
    }

    if (outcome.applied) {
      console.log(
        `[COMMERCE_INBOX] applied event=${id} order=${orderId} seq=${orderSeq} net=${outcome.net_paise}p`
      );
    } else {
      console.warn(`[COMMERCE_INBOX] event=${id} order=${orderId} not applied: ${outcome.reason}`);
    }
    return { http: 200, body: { ok: true, applied: outcome.applied, reason: outcome.reason } };
  }

  /** Admin review queue over the receipts. */
  async listInbox({ status, limit = 50 }) {
    return prisma.commerceInboxEvent.findMany({
      where: status ? { status } : {},
      orderBy: { received_at: 'desc' },
      take: Math.min(Number(limit) || 50, 200),
    });
  }

  /**
   * Reconciliation: pull the Store's authoritative per-order export (signed
   * request) and diff it against local projections. READ-ONLY — reports
   * mismatches, moves no money, rewrites no rows. Fixes happen by asking the
   * Store to re-emit the order's snapshot, which the inbox applies normally.
   */
  async reconcile({ sinceDays = 35 } = {}) {
    const base = String(process.env.STORE_API_URL || '').replace(/\/$/, '');
    if (!base) {
      throw Object.assign(
        new Error('STORE_API_URL is not configured'),
        { status: 503, code: 'RECONCILE_UNCONFIGURED', isOperational: true }
      );
    }
    const path = '/api/tfg/qualification-export';
    const url = `${base}${path}?sinceDays=${Number(sinceDays) || 35}`;
    const headers = signRequest('GET', path, Buffer.alloc(0));

    const res = await fetch(url, { headers });
    if (!res.ok) {
      throw Object.assign(
        new Error(`Store export responded ${res.status}`),
        { status: 502, code: 'RECONCILE_UPSTREAM_ERROR', isOperational: true }
      );
    }
    const remote = await res.json();
    const rows = Array.isArray(remote.orders) ? remote.orders : [];

    const mismatches = [];
    let matched = 0;
    for (const r of rows) {
      const local = await prisma.commerceOrderProjection.findUnique({
        where: { order_id: String(r.order_id) },
      });
      if (!local) {
        if (Number(r.net_eligible_paise) > 0) {
          mismatches.push({ order_id: r.order_id, kind: 'missing_local', remote_net: r.net_eligible_paise });
        }
        continue;
      }
      if (local.net_eligible_paise !== Number(r.net_eligible_paise)) {
        mismatches.push({
          order_id: r.order_id,
          kind: 'amount_mismatch',
          local_net: local.net_eligible_paise,
          remote_net: r.net_eligible_paise,
          local_seq: local.order_seq,
          remote_seq: r.order_seq,
        });
        continue;
      }
      matched += 1;
    }

    const report = {
      checked: rows.length,
      matched,
      mismatch_count: mismatches.length,
      mismatches: mismatches.slice(0, 100),
      generated_at: new Date().toISOString(),
    };
    if (mismatches.length > 0) {
      console.warn(`[COMMERCE_RECONCILE] ${mismatches.length} mismatch(es) across ${rows.length} orders`);
    }
    return report;
  }
}

module.exports = new CommerceInboxService();
