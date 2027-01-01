// ── DISCOGS ↔ SHOPIFY SYNC HANDLERS ──────────────────────────────────
//
// Module for Fase 3 of the houseonly.store project: keeping inventory in
// sync between Shopify (primary) and Discogs (secondary) without manual
// intervention.
//
// Endpoints currently implemented:
//   - sync-bootstrap        : populate KV with SKU↔listing_id mapping (Fase 3C)
//   - sync-status           : read-only summary of sync state (Fase 3C/3E)
//   - sync-register-webhook : register Shopify orders/create webhook (Fase 3D)
//   - webhook-shopify-order : delist on Discogs when Shopify sells (Fase 3D)
//   - sync-mode             : view/set Fase 3E mode (dry | live)
//
// Scheduled handler (Fase 3E): pollDiscogsForSales(env)
//   Runs every 15 min via cron (configured in wrangler.jsonc).
//   Polls Discogs for new orders, decrements Shopify inventory.
//   Starts in 'dry' mode (logs only). Switch to 'live' via sync-mode endpoint.

import {
  getInventory,
  updateListingStatus,
  getOrders,
  createListing,
  searchRelease,
  getOrder,
  getListing,
  parseDiscogsShippingAddress,
  type DiscogsListing,
  type DiscogsOrder,
  type DiscogsListingInput,
  type MatchResult,
} from './discogs';
import {
  validateShopifyWebhookHmac,
  registerShopifyWebhook,
  listShopifyWebhooks,
  findVariantBySkuLoose,
  getPrimaryLocationId,
  adjustInventory,
  createDiscogsOrder,
  getVariantsStock,
  searchVariantsBySkus,
  shopifyAdminGraphQL,
  type DiscogsOrderLine,
  type DiscogsBuyer,
  type ShopifyAdminEnv,
} from './shopify-admin';
import { sendSyncAlerts, type SyncAlertSummary } from './sync-alerts';
import {
  loadShopifyDiscogsIndex,
  decideSkip,
  SHOPIFY_INDEX_LOOKBACK_DAYS,
  type ShopifyDiscogsIndex,
  type ShopifyDiscogsOrder,
} from './discogs-skip';
import { withdrawOnEbayForShopifyOrder, enqueueNewProductForEbay, type EbayFullEnv } from './ebay';
import { fijaPreciosDeProducto } from './eu-prices';
import { aplicaStock, getCanalesMode, normCat, catnoAliasValido, type AplicaResult } from './canales';
import { fijaDivisasDeProducto } from './precios-divisa';

export const DISCOGS_USERNAME = 'houseonly';
const SHOPIFY_ORDERS_CREATE_TOPIC = 'ORDERS_CREATE';
const SHOPIFY_PRODUCTS_CREATE_TOPIC = 'PRODUCTS_CREATE';
const SHOPIFY_INVENTORY_LEVELS_UPDATE_TOPIC = 'INVENTORY_LEVELS_UPDATE';

// ── FASE 3.5B: AUTO-LIST CONSTANTS ──────────────────────────────────
// Discogs price = Shopify price × this multiplier (Discogs sells a bit
// higher to account for marketplace fees + the collector channel).
const DISCOGS_PRICE_MULTIPLIER = 1.18;
// Listing condition for new stock — all our vinyl is new/sealed.
const DISCOGS_DEFAULT_CONDITION = 'Near Mint (NM or M-)' as const;
// Weights (grams) for shipping; 2LP heavier than single.
const WEIGHT_SINGLE_LP = 500;
const WEIGHT_DOUBLE_LP = 900;
// Only auto-process products from a known distributor source. DBH was the
// Fase 3.5B first slice; W&S/Kudos/MT added once the pipeline was validated.
// Rubadub (rd) imports off a W&S-style ZIP + invoice, so it matches the same
// way. Deep Jungle (dj) is a direct-from-label order (2026-07 proforma).
// The Discogs matcher uses catno/label/artist/title (not genre), so all
// sources are matchable even though W&S lacks genre at import time.
const ACCEPTED_SOURCE_TAGS = ['source:ws', 'source:kudos', 'source:dbh', 'source:mt', 'source:tv', 'source:rd', 'source:dj', 'source:subwax', 'source:phantom', 'source:inchbyinch', 'source:syncrophone'];

// Status values from Discogs we consider "firm sale" — we reduce Shopify
// inventory when an order reaches one of these. Earlier states ("New Order",
// "Payment Pending") may still cancel; later states already had inventory
// reduced when they hit "Payment Received".
const FIRM_SALE_STATUSES = new Set([
  'Payment Received',
  'In Progress',
  'Shipped',
]);

// ── FASE 3H: POLL WINDOW + IDEMPOTENCY ──────────────────────────────
// Re-scan orders created in the last N days on every run instead of trusting
// a created-timestamp high-water cursor. The old cursor advanced past an order
// the first time it was polled — while it was still pre-firm ("New Order",
// "Payment Pending") — and `created_after` (exclusive) then excluded it
// forever, so once payment landed the order never became a Shopify order (see
// pollDiscogsForSales header). 10 days comfortably covers a buyer paying days
// after ordering.
const POLL_LOOKBACK_DAYS = 10;
// Go-live floor: NEVER process orders created before this instant. The lookback
// window on its own back-processes ALL historical orders in range the first
// time it runs — which created duplicate paid orders (duplicate facturas) for
// Discogs sales already handled manually before Fase 3H. This floor caps how
// far back the window may reach. Anchored just before order 147628-C-2 (the
// first sale we want auto-synced). Override at runtime via KV key
// `meta:sync_go_live_ts` (ISO 8601) — no redeploy needed — e.g. to move it
// forward after go-live.
const DEFAULT_GO_LIVE_CUTOFF = '2026-07-06T12:40:00Z';
// Discogs interprets `created_after` in the SELLER ACCOUNT's local timezone and
// ignores the UTC offset we send — so a "...Z" value is read as local wall-clock,
// silently shifting the boundary by the offset (this excluded order 147628-C-2:
// a 12:40Z cutoff was read as 12:40 Pacific = 19:40Z, dropping a 12:41Z order).
// We therefore render the boundary in the account's own offset. The offset is
// taken from the last Discogs-native timestamp we stored (meta:last_polled_ts,
// which Discogs emits like "...-07:00"), so it self-corrects across DST; this
// fallback only applies before the first poll has stored one.
const ACCOUNT_TZ_OFFSET_FALLBACK = '-07:00';

/**
 * Format an instant (epoch ms) as an ISO 8601 string in a fixed UTC offset,
 * e.g. formatInOffset(<12:40Z>, '-07:00') → '2026-07-06T05:40:00-07:00'.
 * Discogs compares `created_after` against order.created using this wall clock.
 */
function formatInOffset(epochMs: number, offset: string): string {
  const m = offset.match(/^([+-])(\d{2}):(\d{2})$/);
  const sign = m && m[1] === '-' ? -1 : 1;
  const offMs = m ? sign * (Number(m[2]) * 60 + Number(m[3])) * 60000 : 0;
  const wall = new Date(epochMs + offMs).toISOString().slice(0, 19);
  return `${wall}${m ? offset : 'Z'}`;
}
// Safety cap: 20 pages × 50 = 1000 orders per window. Far beyond a vinyl shop's
// real volume; prevents a runaway loop if pagination ever misbehaves.
const MAX_POLL_PAGES = 20;
// lock:order:{id} DURABLE TTL. Taken only once we are about to create a paid
// Shopify order. MUST exceed the lookback window: an order we already turned
// into a Shopify order stays inside the fetch window for POLL_LOOKBACK_DAYS,
// and the lock is the ONLY thing stopping us from creating a second one (a
// duplicate factura). 60d >> 10d leaves a wide safety margin.
const ORDER_LOCK_TTL_SECONDS = 60 * 24 * 60 * 60;
// lock:order:{id} IN-FLIGHT TTL, held while we merely RESOLVE an order (all
// read-only lookups: Discogs getListing/getOrder, Shopify findVariantBySku).
// It deliberately EXPIRES so a transient failure — or an isolate that dies
// mid-run — leaves the order free for the next poll to retry.
//
// This is the fix for the 147628-C-22 incident (2026-09-02): a Discogs 429 on
// getOrder made order creation fail, but the durable 60d lock had already been
// taken, so every later poll counted the order as `skipped_duplicate` and the
// sale was silently lost — no Shopify order, no factura, no alert.
//
// Must be LONGER than one poll run (a 429 costs a 60s retry sleep) and SHORTER
// than the cron interval (15 min), so the very next run may retry.
const ORDER_LOCK_INFLIGHT_TTL_SECONDS = 10 * 60;
// Marker values for the two stages, so KV/audit forensics can tell them apart.
const ORDER_LOCK_INFLIGHT = 'in-flight';
const ORDER_LOCK_COMMITTED = '1';

// Attempts kept per sales-detected record. A stuck sale retries every 15 min,
// so cap it: 50 covers ~12 h of retries without letting the value grow forever.
const ATTEMPT_HISTORY_MAX = 50;

/**
 * Persist one order's audit record. first_detected_at / attempts are carried
 * by the caller so ?action=sync-pending can show how long a sale has been
 * stuck and how many times it has been tried.
 */
async function recordOrderAttempt(
  env: SyncEnv,
  orderId: string,
  audit: any,
  result?: PollResult,
): Promise<void> {
  // One line per attempt, never overwritten. The audit itself only keeps the
  // LAST outcome, so a sale that failed then succeeded (147628-C-30: first
  // seen 16:31, created 17:02) left no trace of why the first try failed.
  const oc = audit.order_creation || {};
  const entry: any = {
    at: audit.processed_at || new Date().toISOString(),
    pass: audit.retry_pass || 'scan',
    ok: Boolean(oc.ok),
  };
  if (oc.dry_run) entry.dry_run = true;
  if (oc.shopify_order_name) entry.shopify_order_name = oc.shopify_order_name;
  if (!oc.ok) entry.error = String(oc.error || 'unknown').slice(0, 300);
  audit.history = [...(Array.isArray(audit.history) ? audit.history : []), entry]
    .slice(-ATTEMPT_HISTORY_MAX);

  await env.SYNC_STATE.put(
    `sales-detected:${orderId}`,
    JSON.stringify(audit),
    { expirationTtl: 30 * 24 * 60 * 60 },
  );
  if (result && !audit.order_creation?.ok) {
    (result.failures ||= []).push({
      order_id: orderId,
      attempts: audit.attempts || 1,
      error: String(audit.order_creation?.error || 'unknown').slice(0, 300),
    });
  }
}

/**
 * The whole poll failed (typically getOrders refused). Count consecutive
 * failures; ?action=sync-pending reports the streak so "is the sync healthy?"
 * is answerable without reading logs.
 */
async function notePollFailure(env: SyncEnv): Promise<void> {
  const streak = Number(await env.SYNC_STATE.get('meta:poll_fail_streak') || '0') + 1;
  await env.SYNC_STATE.put('meta:poll_fail_streak', String(streak));
}

/** Mark an unsynced sale as finished because Discogs no longer calls it firm. */
function closeAudit(audit: any, discogsStatus: string): void {
  audit.status = discogsStatus;
  audit.processed_at = new Date().toISOString();
  audit.order_creation = {
    ok: false,
    will_retry: false,
    closed: true,
    error: `Discogs status is now "${discogsStatus}"; no Shopify order will be created`,
  };
}

// ── SALES THE POLL LEAVES ALONE (2026-10-19) ───────────────────────
// See discogs-skip.ts for the rules. manual:<order_id> is set by hand
// (wrangler kv key put); any value works, a short reason is kindest.
const MANUAL_KEY_PREFIX = 'manual:';
// lock:order value for a sale already in Shopify. Durable TTL like a created
// order: it never needs looking up again while it is inside the window.
const ORDER_LOCK_IN_SHOPIFY = 'shopify-existing';

/** One Shopify read per poll, shared by the parked pass and the scan. */
function shopifyIndexLoader(env: SyncAdminEnv): () => Promise<ShopifyDiscogsIndex> {
  let pending: Promise<ShopifyDiscogsIndex> | null = null;
  return () => (pending ||= loadShopifyDiscogsIndex(
    (q, v) => shopifyAdminGraphQL(env, q, v),
    new Date(Date.now() - SHOPIFY_INDEX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  ));
}

async function readAudit(env: SyncEnv, orderId: string): Promise<any | null> {
  try {
    const raw = await env.SYNC_STATE.get(`sales-detected:${orderId}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

/**
 * manual:<id> is set: close whatever audit exists so neither the parked pass
 * nor the stuck-sale alert touches it again. No lock: the key itself persists.
 */
async function skipManual(env: SyncEnv, orderId: string, note: string, result: PollResult): Promise<void> {
  result.skipped_manual++;
  const audit = await readAudit(env, orderId);
  if (!audit || audit.order_creation?.manual) return;
  audit.processed_at = new Date().toISOString();
  audit.order_creation = {
    ok: false,
    closed: true,
    manual: true,
    will_retry: false,
    error: `handled by hand (${MANUAL_KEY_PREFIX}${orderId}${note ? `: ${note.slice(0, 120)}` : ''}); no Shopify order will be created`,
  };
  await recordOrderAttempt(env, orderId, audit);
}

/** Already a Shopify order: record it as synced and lock it like one. */
async function skipInShopify(
  env: SyncEnv,
  orderId: string,
  audit: any,
  order: ShopifyDiscogsOrder,
  result: PollResult,
): Promise<void> {
  result.skipped_in_shopify++;
  await env.SYNC_STATE.put(`lock:order:${orderId}`, ORDER_LOCK_IN_SHOPIFY, {
    expirationTtl: ORDER_LOCK_TTL_SECONDS,
  });
  audit.order_creation = {
    ok: true,
    already_in_shopify: true,
    shopify_order_id: order.id,
    shopify_order_name: order.name,
  };
  await recordOrderAttempt(env, orderId, audit, result);
}

/**
 * Shopify check for one sale. Returns true when the caller must stop here:
 * either the sale is already in Shopify (recorded as synced) or it cannot be
 * safely decided (recorded as a retryable failure; nothing created).
 */
async function stopIfInShopify(
  env: SyncEnv,
  orderId: string,
  discogsUnits: number,
  audit: any,
  loadIndex: () => Promise<ShopifyDiscogsIndex>,
  result: PollResult,
): Promise<boolean> {
  let index: ShopifyDiscogsIndex;
  try {
    index = await loadIndex();
  } catch (e: any) {
    // Fail closed: if this sale WAS built by hand, creating it now would be a
    // duplicate factura. Waiting 15 minutes costs nothing.
    audit.order_creation = {
      ok: false,
      will_retry: true,
      error: `Shopify order lookup failed: ${e?.message || e}; nothing created`,
    };
    await recordOrderAttempt(env, orderId, audit, result);
    return true;
  }
  const d = decideSkip(orderId, discogsUnits, null, index);
  if (d.kind === 'in-shopify') {
    await skipInShopify(env, orderId, audit, d.order, result);
    return true;
  }
  if (d.kind === 'partial-in-shopify') {
    audit.order_creation = {
      ok: false,
      needs_manual: true,
      will_retry: true,
      shopify_order_name: d.order.name,
      error: `Shopify order ${d.order.name} has ${d.order.units} of ${d.needed} records for this sale; nothing created — fix it by hand`,
    };
    await recordOrderAttempt(env, orderId, audit, result);
    return true;
  }
  return false;
}

async function closeUnsyncedAudit(env: SyncEnv, orderId: string, discogsStatus: string): Promise<void> {
  const raw = await env.SYNC_STATE.get(`sales-detected:${orderId}`);
  if (!raw) return;
  let audit: any;
  try { audit = JSON.parse(raw); } catch { return; }
  if (audit.order_creation?.ok || audit.order_creation?.closed) return;
  closeAudit(audit, discogsStatus);
  await recordOrderAttempt(env, orderId, audit);
}

/**
 * Oversell guard. A Discogs sale for a record with no Shopify stock means the
 * copy already went elsewhere — the listing stayed live after a web-shop sale
 * (147628-C-31, 2026-09-22: BOND12081C shipped with #1040 on 7 Sep, then sold
 * again on Discogs). Creating the order would invoice a record we cannot ship
 * and push stock negative, so we stop and tell Eduardo instead.
 *
 * Returns null when every line is covered, else the reason. Variants that do
 * not track inventory are not guarded. A failed stock read throws: the caller
 * treats it as transient and retries, never as "in stock".
 */
async function oversoldReason(
  env: SyncAdminEnv,
  lines: DiscogsOrderLine[],
  items: any[],
): Promise<string | null> {
  const stock = await getVariantsStock(env, lines.map((l) => l.variantId));
  const need = new Map<string, number>();
  for (const l of lines) need.set(l.variantId, (need.get(l.variantId) || 0) + l.quantity);
  const short: string[] = [];
  for (const [variantId, qty] of need) {
    const have = stock.get(variantId);
    if (have === null || have === undefined) continue;
    if (have < qty) {
      const sku = items.find((i) => i.shopify_variant_id === variantId)?.sku || variantId;
      short.push(`${sku} (Shopify stock ${have})`);
    }
  }
  return short.length
    ? `oversold: ${short.join(', ')}; no order created — cancel on Discogs or restock in Shopify`
    : null;
}

/**
 * Retry sales we ALREADY know about, before (and independently of) the window
 * scan.
 *
 * Why this is separate: the scan opens with getOrders, and when that call is
 * refused the whole poll returns early — so a sale sitting in sales-detected
 * never gets an attempt, even though it needs only ONE call (getOrder, for the
 * buyer address) and its line items are already resolved to Shopify variants.
 * On 2026-09-02 that starved order 147628-C-22 for hours: every run died on the
 * order LIST while the sale itself was one successful call from done.
 *
 * Line items come from the stored audit, so this pass makes no Shopify lookups
 * and no getListing calls — the cheapest possible path to finishing the sale.
 */
async function retryParkedSales(
  env: SyncAdminEnv,
  mode: SyncMode,
  result: PollResult,
  loadShopifyIndex: () => Promise<ShopifyDiscogsIndex>,
): Promise<void> {
  const { keys } = await env.SYNC_STATE.list({ prefix: 'sales-detected:' });

  for (const k of keys) {
    const raw = await env.SYNC_STATE.get(k.name);
    if (!raw) continue;
    let audit: any;
    try { audit = JSON.parse(raw); } catch { continue; }

    if (audit.order_creation?.ok) continue;                    // already synced
    if (audit.order_creation?.will_retry === false) continue;  // deliberate dead end

    const orderIdStr = String(audit.order_id || '').trim();
    if (!orderIdStr) continue;

    // Never step on an order the window scan has already committed to.
    const lockKey = `lock:order:${orderIdStr}`;
    if (await env.SYNC_STATE.get(lockKey) === ORDER_LOCK_COMMITTED) continue;

    const manualNote = await env.SYNC_STATE.get(`${MANUAL_KEY_PREFIX}${orderIdStr}`);
    if (manualNote !== null) {
      await skipManual(env, orderIdStr, manualNote, result);
      continue;
    }

    // Only sales whose items are ALREADY resolved; anything else needs the full
    // resolution path and belongs to the window scan.
    const items = (audit.items || []) as any[];
    if (items.length === 0) continue;
    if (!items.every((i) => i.shopify_variant_id)) continue;
    const resolvedLines: DiscogsOrderLine[] = items.map((i) => ({
      variantId: i.shopify_variant_id as string,
      quantity: i.quantity || 1,
    }));

    result.parked_retried++;
    await env.SYNC_STATE.put(lockKey, ORDER_LOCK_INFLIGHT, {
      expirationTtl: ORDER_LOCK_INFLIGHT_TTL_SECONDS,
    });

    audit.processed_at = new Date().toISOString();
    audit.attempts = (audit.attempts || 0) + 1;
    audit.retry_pass = 'parked';

    // Built by hand in Shopify while it sat parked? Then a restock must not
    // turn it into a second factura.
    const units = items.reduce((n, i) => n + (i.quantity || 1), 0);
    if (await stopIfInShopify(env, orderIdStr, units, audit, loadShopifyIndex, result)) continue;

    // Oversell guard before any Discogs call: a stuck oversold sale must not
    // spend the Discogs budget every 15 minutes.
    try {
      const reason = await oversoldReason(env, resolvedLines, items);
      if (reason) {
        audit.order_creation = { ok: false, oversold: true, needs_manual: true, will_retry: true, error: reason };
        await recordOrderAttempt(env, orderIdStr, audit, result);
        continue;
      }
    } catch (e: any) {
      audit.order_creation = { ok: false, will_retry: true, error: `stock check failed: ${e?.message || e}` };
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    let buyer: DiscogsBuyer;
    try {
      const full = await getOrder(env.DISCOGS_TOKEN, orderIdStr);
      // The stored audit may be hours old: the order can have been cancelled
      // and refunded since (147628-C-31). Only a still-firm order may become
      // a factura.
      if (full.status && !FIRM_SALE_STATUSES.has(full.status)) {
        closeAudit(audit, full.status);
        await recordOrderAttempt(env, orderIdStr, audit, result);
        continue;
      }
      const parsed = parseDiscogsShippingAddress(full.shipping_address);
      buyer = {
        name: parsed.name,
        email: full.buyer?.email,
        address1: parsed.address1,
        address2: parsed.address2,
        city: parsed.city,
        province: parsed.province,
        zip: parsed.zip,
        country: parsed.country,
        phone: parsed.phone,
      };
    } catch (e: any) {
      audit.order_creation = {
        ok: false,
        will_retry: true,
        error: `getOrder failed: ${e?.message || e}`,
      };
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    if (mode === 'dry') {
      audit.order_creation = {
        ok: true,
        dry_run: true,
        would_create_lines: resolvedLines.length,
        buyer_name: buyer.name,
      };
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // Same two-stage lock discipline as the main path: promote BEFORE the call
    // that can create a factura.
    await env.SYNC_STATE.put(lockKey, ORDER_LOCK_COMMITTED, {
      expirationTtl: ORDER_LOCK_TTL_SECONDS,
    });

    const orderResult = await createDiscogsOrder(env, orderIdStr, resolvedLines, buyer);
    if (orderResult.ok) {
      audit.order_creation = {
        ok: true,
        shopify_order_id: orderResult.orderId,
        shopify_order_name: orderResult.orderName,
        draft_order_id: orderResult.draftOrderId,
        lines: resolvedLines.length,
        recovered_by: 'parked-retry',
      };
      result.parked_recovered++;
    } else {
      audit.order_creation = {
        ok: false,
        error: orderResult.error,
        userErrors: orderResult.userErrors,
        draft_order_id: orderResult.draftOrderId,
      };
    }
    await recordOrderAttempt(env, orderIdStr, audit, result);
  }
}

// ── ENV ─────────────────────────────────────────────────────────────

/** Subset of Env that sync handlers need. */
export interface SyncEnv {
  SYNC_STATE: KVNamespace;
  DISCOGS_TOKEN: string;
  BOOTSTRAP_AUTH_SECRET: string;
  SHOPIFY_ADMIN_CLIENT_SECRET: string;
  // Stuck-sale alerts (sync-alerts.ts). Optional so a missing key never
  // breaks the sync itself — the alert is skipped and the poll says why.
  RESEND_API_KEY?: string;
}

/** Combined Env type for handlers that need both sync + Shopify admin access. */
export type SyncAdminEnv = SyncEnv & ShopifyAdminEnv;

// ── KV SCHEMA ───────────────────────────────────────────────────────
//
// Keys:
//   sku:{SKU}                  → JSON {listing_id, status, synced_at}
//   listing:{listing_id}       → JSON {sku, status}
//   meta:bootstrap_last_run    → ISO 8601 timestamp string
//   meta:bootstrap_stats       → JSON {total, mapped, no_sku, errors, pages}
//   meta:last_polled_ts        → ISO 8601 (used by Fase 3E, not Fase 3C)
//   lock:webhook:{order_id}    → "1" with TTL (used by Fase 3D)
//   lock:order:{order_id}      → "1" with TTL (used by Fase 3E)

interface SkuMapping {
  listing_id: number;
  status: string;
  synced_at: string;  // ISO 8601
}

interface ListingMapping {
  sku: string;
  status: string;
}

interface BootstrapStats {
  total: number;
  mapped: number;
  no_sku: number;
  errors: number;
  pages: number;
  duration_ms: number;
  started_at: string;
  finished_at: string;
}

// ── AUTH ────────────────────────────────────────────────────────────

/**
 * Validate a request's Authorization header against BOOTSTRAP_AUTH_SECRET.
 * Returns true if authorized, false otherwise.
 *
 * Format: `Authorization: Bearer <secret>`
 *
 * Using a fixed shared secret (not OAuth) because this endpoint is for the
 * admin (Eduardo) only and is invoked manually via curl. No third parties
 * need to call it.
 */
function isAuthorized(request: Request, env: SyncEnv): boolean {
  if (!env.BOOTSTRAP_AUTH_SECRET) return false;
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  // Constant-time-ish comparison: short circuit on length mismatch is fine
  // here because the secret length is not itself a secret.
  return match[1] === env.BOOTSTRAP_AUTH_SECRET;
}

// ── BOOTSTRAP ────────────────────────────────────────────────────────

/**
 * One-shot endpoint: paginate the user's Discogs inventory and populate
 * SYNC_STATE KV with sku↔listing_id mappings.
 *
 * Idempotent: re-running overwrites existing mappings with fresh data from
 * Discogs. Safe to run multiple times. Each run replaces meta:bootstrap_stats
 * and meta:bootstrap_last_run with the latest results.
 *
 * Listings WITHOUT an external_id (i.e. listings not created by our bulk
 * upload) are counted in no_sku but not stored. This is intentional: we
 * can only sync products that have a SKU connecting them to Shopify.
 *
 * Returns JSON with stats.
 */
export async function handleSyncBootstrap(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (!isAuthorized(request, env)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  if (!env.DISCOGS_TOKEN) {
    return jsonResponse({ error: 'DISCOGS_TOKEN not configured' }, 500);
  }

  const startedAt = new Date().toISOString();
  const startMs = Date.now();

  const stats = {
    total: 0,
    mapped: 0,
    no_sku: 0,
    errors: 0,
    pages: 0,
  };

  // Paginate inventory. Max per_page is 100; for 208 listings = 3 pages.
  // We cap at 50 pages defensively (5000 listings) to avoid runaway loops.
  const MAX_PAGES = 50;
  let page = 1;
  let totalPages = 1;

  try {
    while (page <= totalPages && page <= MAX_PAGES) {
      const result = await getInventory(env.DISCOGS_TOKEN, DISCOGS_USERNAME, page);
      stats.pages = page;
      totalPages = result.pagination.pages;
      stats.total = result.pagination.items;

      for (const listing of result.listings) {
        const processed = await processListing(env, listing);
        if (processed === 'mapped') stats.mapped++;
        else if (processed === 'no_sku') stats.no_sku++;
        else stats.errors++;
      }

      page++;
    }
  } catch (e: any) {
    return jsonResponse({
      error: 'bootstrap failed mid-run',
      message: e?.message || String(e),
      partial_stats: stats,
    }, 502);
  }

  const finishedAt = new Date().toISOString();
  const fullStats: BootstrapStats = {
    ...stats,
    duration_ms: Date.now() - startMs,
    started_at: startedAt,
    finished_at: finishedAt,
  };

  // Store stats and timestamp for later inspection
  await env.SYNC_STATE.put('meta:bootstrap_last_run', finishedAt);
  await env.SYNC_STATE.put('meta:bootstrap_stats', JSON.stringify(fullStats));

  return jsonResponse({
    success: true,
    stats: fullStats,
  });
}

/**
 * Store a single listing's mapping in KV. Returns one of:
 *   - 'mapped'  : SKU found, both forward and reverse keys written
 *   - 'no_sku'  : listing has no external_id, skipped
 *   - 'error'   : write failed
 */
async function processListing(
  env: SyncEnv,
  listing: DiscogsListing,
): Promise<'mapped' | 'no_sku' | 'error'> {
  const sku = (listing.external_id || '').trim();
  if (!sku) return 'no_sku';

  const now = new Date().toISOString();
  const skuMapping: SkuMapping = {
    listing_id: listing.id,
    status: listing.status,
    synced_at: now,
  };
  const listingMapping: ListingMapping = {
    sku,
    status: listing.status,
  };

  try {
    // Two writes per listing. KV is eventually consistent but for our use
    // case (eduardo runs bootstrap, then later we read from KV) the lag is
    // not a problem — bootstrap is a one-shot operation.
    await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify(skuMapping));
    await env.SYNC_STATE.put(`listing:${listing.id}`, JSON.stringify(listingMapping));
    return 'mapped';
  } catch {
    return 'error';
  }
}

// ── STATUS ──────────────────────────────────────────────────────────

/**
 * Read-only endpoint: returns a summary of the current sync state.
 * Useful for monitoring and debugging without poking at KV directly.
 *
 * Not authenticated because the data is not sensitive (only stats, no
 * actual SKU/listing details).
 *
 * Response:
 *   {
 *     bootstrap_last_run: ISO 8601 or null,
 *     bootstrap_stats: BootstrapStats or null,
 *     last_polled_ts: ISO 8601 or null  // Fase 3E
 *   }
 */
export async function handleSyncStatus(
  _request: Request,
  env: SyncEnv,
): Promise<Response> {
  const [lastRun, statsRaw, lastPolled, mode, lastPollResultRaw] = await Promise.all([
    env.SYNC_STATE.get('meta:bootstrap_last_run'),
    env.SYNC_STATE.get('meta:bootstrap_stats'),
    env.SYNC_STATE.get('meta:last_polled_ts'),
    env.SYNC_STATE.get('meta:sync_3e_mode'),
    env.SYNC_STATE.get('meta:last_poll_result'),
  ]);

  let stats: BootstrapStats | null = null;
  if (statsRaw) {
    try { stats = JSON.parse(statsRaw); } catch { /* leave null */ }
  }

  let lastPollResult: any = null;
  if (lastPollResultRaw) {
    try { lastPollResult = JSON.parse(lastPollResultRaw); } catch { /* leave null */ }
  }

  return jsonResponse({
    bootstrap_last_run: lastRun || null,
    bootstrap_stats: stats,
    last_polled_ts: lastPolled || null,
    sync_3e_mode: mode === 'live' ? 'live' : 'dry',
    last_poll_result: lastPollResult,
  });
}

// ── FASE 3D: SHOPIFY ORDER WEBHOOK ──────────────────────────────────
//
// When a customer buys a record on houseonly.store, Shopify sends an
// `orders/create` webhook to this endpoint. We:
//   1. Validate the HMAC signature (rejects spoofed requests)
//   2. Check idempotency via lock:webhook:{order_id}
//   3. For each line item with a SKU, look up the Discogs listing_id in KV
//   4. Mark each listing as Draft on Discogs (hides it from the marketplace)
//
// We use "Draft" rather than DELETE so the listing can be reactivated later
// (e.g. on restock) without re-uploading all the metadata.
//
// CRITICAL constraints:
//   - Must respond 200 OK within 5 seconds or Shopify retries
//   - Failed webhooks retry up to 8 times over 4 hours; subscription gets
//     auto-deleted after 8 failures. We use ctx.waitUntil() to do the slow
//     Discogs API calls in the background, returning 200 immediately
//     after HMAC validation + KV lookups.

interface ShopifyOrderWebhookBody {
  id?: number;
  order_number?: number;
  email?: string;
  source_name?: string;
  note_attributes?: Array<{ name?: string; value?: string }>;
  line_items?: Array<{
    id?: number;
    sku?: string;
    title?: string;
    quantity?: number;
    variant_id?: number;
  }>;
}

/**
 * Handle a Shopify orders/create webhook.
 *
 * @param request  The webhook POST request from Shopify
 * @param env      Worker env (needs SYNC_STATE, DISCOGS_TOKEN, SHOPIFY_ADMIN_CLIENT_SECRET)
 * @param ctx      ExecutionContext for waitUntil() — keep Discogs calls async
 */
export async function handleShopifyOrderWebhook(
  request: Request,
  env: SyncEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  // 1. Read body ONCE as text — both for HMAC validation and JSON parse
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch (e: any) {
    return jsonResponse({ error: 'could not read body', message: e?.message }, 400);
  }

  // 2. HMAC validation
  const hmacHeader = request.headers.get('x-shopify-hmac-sha256');
  const valid = await validateShopifyWebhookHmac(
    rawBody,
    hmacHeader,
    env.SHOPIFY_ADMIN_CLIENT_SECRET,
  );
  if (!valid) {
    // Return 401 so Shopify logs the failure clearly
    return jsonResponse({ error: 'invalid hmac' }, 401);
  }

  // 3. Parse body now that we know it's authentic
  let body: ShopifyOrderWebhookBody;
  try {
    body = JSON.parse(rawBody);
  } catch (e: any) {
    return jsonResponse({ error: 'invalid json', message: e?.message }, 400);
  }

  const orderId = String(body.id ?? body.order_number ?? '');
  if (!orderId) {
    // Acknowledge to prevent retries — there's nothing we can do
    return jsonResponse({ ok: true, processed: 0, reason: 'no order id' });
  }

  // 4. Idempotency: if we already processed this order recently, skip
  const lockKey = `lock:webhook:${orderId}`;
  const existing = await env.SYNC_STATE.get(lockKey);
  if (existing) {
    return jsonResponse({ ok: true, processed: 0, reason: 'duplicate webhook' });
  }
  // Set the lock with a 60s TTL — long enough to dedupe retries, short
  // enough that a real restock + resale won't be falsely deduped
  await env.SYNC_STATE.put(lockKey, '1', { expirationTtl: 60 });

  // 5. Resolve each line_item to its Discogs listing_id via KV
  const lineItems = body.line_items || [];
  const resolved: Array<{ sku: string; listingId: number }> = [];
  const unmapped: string[] = [];

  for (const item of lineItems) {
    const sku = (item.sku || '').trim();
    if (!sku) continue;  // not all line items are vinyl (eg shipping line)
    const mapping = await getSkuMapping(env, sku);
    if (mapping?.listing_id) {
      resolved.push({ sku, listingId: mapping.listing_id });
    } else {
      unmapped.push(sku);
    }
  }

  // Rules B (canales.ts). In live the order no longer delists blindly: every
  // SKU goes through aplicaStock, which reads Shopify's stock after the sale —
  // 0 → withdrawn on Discogs and eBay, >= 1 → stays (a Discogs sale with stock
  // left gets its copy). Any sales channel lands here the same way (web, POS,
  // the Discogs poll, eBay, Amazon through Marketplace Connect). In dry the
  // old path below runs unchanged and aplicaStock only records its plan.
  const canalesMode = await getCanalesMode(env);
  const orderSkus = [...new Set(lineItems.map((i) => (i.sku || '').trim()).filter(Boolean))];
  if (canalesMode !== 'off' && orderSkus.length > 0) {
    ctx.waitUntil((async () => {
      const items: AplicaResult[] = [];
      for (const sku of orderSkus) items.push(await aplicaStock(env as unknown as SyncAdminEnv, sku, `pedido ${orderId}`, { mode: canalesMode }));
      await env.SYNC_STATE.put(`canales-pedido:${orderId}`, JSON.stringify({ orderId, source_name: body.source_name ?? null, at: new Date().toISOString(), items }),
        { expirationTtl: 30 * 24 * 60 * 60 });
    })().catch((e: any) => console.error(JSON.stringify({ event: 'canales_order_failed', order_id: orderId, error: e?.message || String(e) }))));
  }
  if (canalesMode === 'live') {
    return jsonResponse({ ok: true, order_id: orderId, canales: 'live', skus: orderSkus, processed_line_items: lineItems.length });
  }

  // 6. Schedule Discogs API calls in the background so we can return 200
  //    immediately. Shopify needs us to respond in <5 seconds; the Discogs
  //    delist call can take 1-2 seconds per item.
  if (resolved.length > 0) {
    ctx.waitUntil(delistOnDiscogs(env, orderId, resolved));
  }
  // Third channel: end the eBay listing of anything this order sold. Covers
  // Discogs sales too — the poll turns them into Shopify orders, which land
  // here. Independent of the Discogs delist above; see src/lib/ebay.ts.
  ctx.waitUntil(withdrawOnEbayForShopifyOrder(env as unknown as EbayFullEnv, orderId, body)
    .catch((e: any) => console.error(JSON.stringify({ event: 'ebay_withdraw_failed', order_id: orderId, error: e?.message || String(e) }))));

  return jsonResponse({
    ok: true,
    order_id: orderId,
    queued_delists: resolved.length,
    unmapped_skus: unmapped,
    processed_line_items: lineItems.length,
  });
}

/**
 * Background task: delist each item on Discogs.
 * Runs after the webhook response has been sent. Failures are logged but
 * don't cause the webhook to fail (Shopify would retry, but the order
 * already happened — better to manually reconcile than spam retries).
 */
async function delistOnDiscogs(
  env: SyncEnv,
  orderId: string,
  items: Array<{ sku: string; listingId: number }>,
): Promise<void> {
  const log: Array<{ sku: string; listingId: number; ok: boolean; error?: string }> = [];
  for (const { sku, listingId } of items) {
    try {
      await updateListingStatus(env.DISCOGS_TOKEN, listingId, 'Draft');
      log.push({ sku, listingId, ok: true });
      // Update the KV mapping with the new status so future webhooks know
      const fresh = await getSkuMapping(env, sku);
      if (fresh) {
        fresh.status = 'Draft';
        fresh.synced_at = new Date().toISOString();
        await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify(fresh));
      }
    } catch (e: any) {
      log.push({ sku, listingId, ok: false, error: e?.message || String(e) });
    }
  }
  // Stash a record of what happened, for later inspection via sync-status
  // (or just for forensics). Keyed by order_id for traceability.
  await env.SYNC_STATE.put(
    `webhook-result:${orderId}`,
    JSON.stringify({ orderId, processed_at: new Date().toISOString(), items: log }),
    { expirationTtl: 30 * 24 * 60 * 60 },  // 30 days
  );
}

// ── RULES B: inventory_levels/update ────────────────────────────────
//
// Shopify sends {inventory_item_id, location_id, available, updated_at,
// admin_graphql_api_id} on every stock change at a location: a restock, a
// manual edit, a sale. The SKU comes from the inventory item; aplicaStock
// reads the variant's total stock itself, so which location changed does not
// matter. Off / dry behave as in canales.ts (dry only records the plan).

const INVENTORY_ITEM_SKU = `
  query canalesInventoryItem($id: ID!) { inventoryItem(id: $id) { sku } }
`;

export async function handleShopifyInventoryWebhook(
  request: Request,
  env: SyncAdminEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  let rawBody: string;
  try { rawBody = await request.text(); } catch (e: any) {
    return jsonResponse({ error: 'could not read body', message: e?.message }, 400);
  }
  const valid = await validateShopifyWebhookHmac(rawBody, request.headers.get('x-shopify-hmac-sha256'), env.SHOPIFY_ADMIN_CLIENT_SECRET);
  if (!valid) return jsonResponse({ error: 'invalid hmac' }, 401);
  let body: { inventory_item_id?: number; admin_graphql_api_id?: string; available?: number | null };
  try { body = JSON.parse(rawBody); } catch (e: any) {
    return jsonResponse({ error: 'invalid json', message: e?.message }, 400);
  }
  const mode = await getCanalesMode(env);
  if (mode === 'off') return jsonResponse({ ok: true, canales: 'off' });
  const itemId = body.inventory_item_id ? `gid://shopify/InventoryItem/${body.inventory_item_id}` : '';
  if (!itemId) return jsonResponse({ ok: true, processed: 0, reason: 'no inventory_item_id' });
  ctx.waitUntil((async () => {
    const r = await shopifyAdminGraphQL(env, INVENTORY_ITEM_SKU, { id: itemId });
    const sku = String(r?.data?.inventoryItem?.sku || '').trim();
    if (!sku) return;
    await aplicaStock(env, sku, `inventario ${body.inventory_item_id} → ${body.available ?? '?'}`, { mode });
  })().catch((e: any) => console.error(JSON.stringify({ event: 'canales_inventory_failed', inventory_item_id: body.inventory_item_id, error: e?.message || String(e) }))));
  return jsonResponse({ ok: true, canales: mode });
}

// ── FASE 3D: WEBHOOK REGISTRATION ───────────────────────────────────
//
// One-shot admin endpoint to register the Shopify orders/create webhook
// pointing at this Worker's URL. Auth via Bearer (BOOTSTRAP_AUTH_SECRET,
// reused — same admin trust boundary).
//
// Body: { worker_url: "https://...workers.dev" }  (omit ?action=...; we add it)
//
// Returns the webhook ID and any userErrors from Shopify.

interface RegisterWebhookBody {
  worker_url?: string;
  // 'inventory' → inventory_levels/update (rules B). Omitted → orders/create.
  topic?: string;
}

export async function handleRegisterWebhook(
  request: Request,
  env: SyncAdminEnv,
): Promise<Response> {
  // Reuse the bootstrap auth check
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match || match[1] !== env.BOOTSTRAP_AUTH_SECRET) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }

  let body: RegisterWebhookBody = {};
  try {
    body = await request.json();
  } catch { /* allow missing body */ }

  const workerUrl = body.worker_url;
  if (!workerUrl || !workerUrl.startsWith('https://')) {
    return jsonResponse({
      error: 'worker_url required, must start with https://',
      example: { worker_url: 'https://houseonly-worker-staging.emontagut.workers.dev' },
    }, 400);
  }

  const inventory = body.topic === 'inventory';
  const topic = inventory ? SHOPIFY_INVENTORY_LEVELS_UPDATE_TOPIC : SHOPIFY_ORDERS_CREATE_TOPIC;
  const webhookUri = `${workerUrl}/?action=${inventory ? 'webhook-shopify-inventory' : 'webhook-shopify-order'}`;

  // Check existing subscriptions first to avoid duplicate-error noise
  try {
    const existing = await listShopifyWebhooks(env);
    const dup = existing.find(
      w => w.topic === topic && w.uri === webhookUri,
    );
    if (dup) {
      return jsonResponse({
        ok: true,
        already_registered: true,
        webhook_id: dup.id,
        topic: dup.topic,
        uri: dup.uri,
      });
    }
  } catch (e: any) {
    return jsonResponse({
      error: 'could not list existing webhooks',
      message: e?.message || String(e),
    }, 502);
  }

  const result = await registerShopifyWebhook(env, topic, webhookUri);
  if (!result.ok) {
    return jsonResponse({ error: 'registration failed', ...result }, 502);
  }

  return jsonResponse({
    ok: true,
    webhook_id: result.webhookId,
    topic: result.topic,
    uri: result.uri,
  });
}

// ── LOOKUP HELPERS (exported for future use by Fase 3D) ─────────────

/** Look up a SKU's listing mapping. Returns null if not found. */
export async function getSkuMapping(
  env: SyncEnv,
  sku: string,
): Promise<SkuMapping | null> {
  const raw = await env.SYNC_STATE.get(`sku:${sku}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as SkuMapping; } catch { return null; }
}

/** Look up a listing ID's SKU mapping. Returns null if not found. */
export async function getListingMapping(
  env: SyncEnv,
  listingId: number,
): Promise<ListingMapping | null> {
  const raw = await env.SYNC_STATE.get(`listing:${listingId}`);
  if (!raw) return null;
  try { return JSON.parse(raw) as ListingMapping; } catch { return null; }
}

/** KV keys of the aliases of a release / catno (canales.ts, written 2026-12-30 on). */
function aliasKeys(releaseId?: number, catno?: string): string[] {
  const keys: string[] = [];
  if (releaseId) keys.push(`alias:release:${releaseId}`);
  for (const c of String(catno || '').split(/[,;]/).map(normCat)) if (catnoAliasValido(c)) keys.push(`alias:catno:${c}`);
  return keys;
}

/**
 * The SKU a listing was linked to by alias: by release first, then by catno.
 * Null when there is none or two catno aliases disagree.
 */
export async function aliasSkuFor(env: SyncEnv, releaseId?: number, catno?: string): Promise<string | null> {
  const keys = aliasKeys(releaseId, catno);
  const found: string[] = [];
  for (const k of keys) {
    try {
      const m = JSON.parse((await env.SYNC_STATE.get(k)) || 'null');
      if (m?.sku) { if (k.startsWith('alias:release:')) return m.sku; found.push(m.sku); }
    } catch { /* a corrupt alias is no alias */ }
  }
  const uniq = [...new Set(found)];
  return uniq.length === 1 ? uniq[0] : null;
}

// ── FASE 3E: SCHEDULED POLL OF DISCOGS ORDERS ───────────────────────
//
// Runs every 15 min via cron. Detects new firm sales on Discogs and
// reduces the corresponding Shopify inventory.
//
// Modes:
//   - dry  : logs intended adjustments to KV under sales-detected:* but
//            does NOT call adjustInventory. Default mode.
//   - live : also calls adjustInventory(-quantity) on Shopify.
//
// Switch modes via the sync-mode endpoint (no redeploy needed).
//
// Window (Fase 3H fix):
//   We fetch every order created within the last POLL_LOOKBACK_DAYS on each
//   run, rather than trusting a created-timestamp high-water cursor. Reason:
//   the actionable event is a STATUS transition (→ "Payment Received"), which
//   happens AFTER the order's created_at. A high-water cursor advanced past an
//   order the first time it was seen (while still "New Order" / "Payment
//   Pending"); `created_after` (exclusive) then excluded it forever, so it
//   never became a Shopify order once it turned firm. Re-scanning a rolling
//   window fixes that; idempotency (below) prevents duplicate processing.
//   meta:last_polled_ts is still written (newest created seen) but is now
//   observability only — it does NOT gate fetching.
//   The window is floored at a go-live cutoff (DEFAULT_GO_LIVE_CUTOFF, override
//   via meta:sync_go_live_ts) so it never back-processes orders that predate
//   this system — that floor is what stops the first run from creating
//   duplicate facturas for sales already handled manually.
//
// Idempotency (fiscal safety — a duplicate order is a duplicate factura):
//   lock:order:{order_id}, taken in TWO stages so that "don't duplicate" does
//   not silently become "don't retry":
//     1. in-flight (ORDER_LOCK_INFLIGHT_TTL_SECONDS, ~10 min) while we resolve
//        the order through read-only lookups. Expires by design, so a 429, a
//        network blip or a dead isolate leaves the order retryable next poll.
//     2. committed (ORDER_LOCK_TTL_SECONDS, 60d) promoted immediately BEFORE
//        createDiscogsOrder. Its TTL MUST exceed the lookback window: an order
//        we already created stays inside the window for POLL_LOOKBACK_DAYS and
//        this lock is the only thing stopping a second creation. 60d >> 10d.
//   Dry mode never reaches stage 2 — it creates nothing, so it must not lock
//   the order out of the eventual live run.
//
// Audit:
//   sales-detected:{order_id} JSON entry kept 30 days — for forensics.

type SyncMode = 'dry' | 'live';

interface PollResult {
  ok: boolean;
  mode: SyncMode;
  orders_examined: number;
  firm_sales_found: number;
  skipped_duplicate: number;
  shopify_adjustments_attempted: number;
  shopify_adjustments_succeeded: number;
  shopify_adjustments_failed: number;
  unmapped_listings: number;
  variant_not_found: number;
  parked_retried: number;
  parked_recovered: number;
  // Left alone: already a Shopify order / manual:<id> set (discogs-skip.ts).
  skipped_in_shopify: number;
  skipped_manual: number;
  new_cursor: string | null;
  errors?: string[];
  // Why each unsynced sale is unsynced. Without this the run reported
  // ok:true / failed:2 and NOTHING said what "failed" meant — the sync looked
  // healthy for four days while two sales sat stuck (2026-09-03 → 09-07).
  // sync-status stores this whole object, so the reason is one URL away.
  failures?: Array<{ order_id: string; attempts: number; error: string }>;
  // Email to Eduardo for oversold / stuck sales / a failing poll (sync-alerts).
  alerts?: SyncAlertSummary;
}

/**
 * Read current sync mode. Defaults to 'dry' if unset.
 */
async function getSyncMode(env: SyncEnv): Promise<SyncMode> {
  const raw = await env.SYNC_STATE.get('meta:sync_3e_mode');
  return raw === 'live' ? 'live' : 'dry';
}

/**
 * Read current AUTO-LIST mode (Fase 3.5B). Independent of the 3E inventory
 * sync mode — controls whether the products/create webhook actually creates
 * Discogs listings ('live') or just records what it would do ('dry').
 * Defaults to 'dry' so deploying + registering the webhook is safe; nothing
 * gets listed until explicitly switched to live.
 */
async function getAutoListMode(env: SyncEnv): Promise<SyncMode> {
  const raw = await env.SYNC_STATE.get('meta:sync_35_mode');
  return raw === 'live' ? 'live' : 'dry';
}

/**
 * Main entry point for the cron handler. Called every 15 min.
 *
 * @param env Worker env (needs SYNC_STATE, DISCOGS_TOKEN, Shopify admin secrets)
 */
export async function pollDiscogsForSales(env: SyncAdminEnv): Promise<PollResult> {
  const mode = await getSyncMode(env);
  const errors: string[] = [];

  const result: PollResult = {
    ok: true,
    mode,
    orders_examined: 0,
    firm_sales_found: 0,
    skipped_duplicate: 0,
    shopify_adjustments_attempted: 0,
    shopify_adjustments_succeeded: 0,
    shopify_adjustments_failed: 0,
    unmapped_listings: 0,
    variant_not_found: 0,
    parked_retried: 0,
    parked_recovered: 0,
    skipped_in_shopify: 0,
    skipped_manual: 0,
    new_cursor: null,
  };

  const loadShopifyIndex = shopifyIndexLoader(env);

  // ── 0. Finish what we already started ───────────────────────────
  // Runs BEFORE the window scan so a refused getOrders cannot starve a sale
  // that is one call from done. Never allowed to break the scan behind it.
  try {
    await retryParkedSales(env, mode, result, loadShopifyIndex);
  } catch (e: any) {
    errors.push(`retryParkedSales failed: ${e?.message || e}`);
  }

  // ── 1. Fetch every order created within the lookback window ─────
  // NOT a high-water cursor: an order first seen while still pre-firm must be
  // re-examined on later runs so it gets processed once it becomes a firm sale
  // (see the header note). Idempotency (lock:order) stops us re-creating orders
  // we've already handled.
  //
  // The window is floored at the go-live cutoff so it can never reach back into
  // orders that predate this system (which would create duplicate facturas for
  // sales already handled manually). createdAfter = the LATER of (now − N days)
  // and the cutoff; once now−N days passes the cutoff it's a pure rolling
  // window.
  const cutoff = (await env.SYNC_STATE.get('meta:sync_go_live_ts'))
    || DEFAULT_GO_LIVE_CUTOFF;
  const lookbackMs = Date.now() - POLL_LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  const windowStartMs = Math.max(lookbackMs, Date.parse(cutoff));
  // Format in the account's timezone offset, NOT UTC "Z" — Discogs reads
  // created_after as account-local wall-clock (see formatInOffset).
  const lastPolled = await env.SYNC_STATE.get('meta:last_polled_ts');
  const tzMatch = (lastPolled || '').match(/([+-]\d{2}:\d{2})$/);
  const accountOffset = tzMatch ? tzMatch[1] : ACCOUNT_TZ_OFFSET_FALLBACK;
  const windowStart = formatInOffset(windowStartMs, accountOffset);

  // We don't filter by status in the API call — Discogs only accepts one
  // status per call, and we want 3 (Payment Received, In Progress, Shipped).
  // Filtering in code is simpler than 3 API calls. Sorted newest-first and
  // paginated so a busy window (>50 orders) can't hide recent orders on a page
  // we never fetch.
  let orders: DiscogsOrder[] = [];
  try {
    for (let page = 1; page <= MAX_POLL_PAGES; page++) {
      const pageResult = await getOrders(env.DISCOGS_TOKEN, {
        createdAfter: windowStart,
        sort: 'created',
        sortOrder: 'desc',
        page,
      });
      orders.push(...pageResult.orders);
      if (page >= (pageResult.pagination?.pages ?? 1)) break;
    }
    result.orders_examined = orders.length;
  } catch (e: any) {
    const msg = `getOrders failed: ${e?.message || e}`;
    errors.push(msg);
    result.ok = false;
    result.errors = errors;
    // The poll died before it could see any order.
    await notePollFailure(env);
    // Alert anyway: a refused order list is exactly when sales pile up unseen.
    result.alerts = await sendSyncAlerts(env);
    return result;
  }

  // ── 3. Process each order ───────────────────────────────────────
  // newestSeen is written to meta:last_polled_ts purely for observability
  // (sync-status). It does NOT gate fetching — the window above does.
  let newestSeen = '';

  for (const order of orders) {
    if (order.created && order.created > newestSeen) {
      newestSeen = order.created;
    }

    // Filter to firm-sale statuses. An order we were still trying to sync
    // that is no longer firm (cancelled / refunded) gets its audit closed, so
    // neither the parked pass nor the stuck-sale alert keeps chasing it.
    if (!FIRM_SALE_STATUSES.has(order.status)) {
      await closeUnsyncedAudit(env, String(order.id), order.status);
      continue;
    }
    result.firm_sales_found++;

    // Idempotency check: have we already processed this order?
    const orderIdStr = String(order.id);
    const lockKey = `lock:order:${orderIdStr}`;
    const alreadyProcessed = await env.SYNC_STATE.get(lockKey);
    if (alreadyProcessed) {
      result.skipped_duplicate++;
      continue;
    }

    const manualNote = await env.SYNC_STATE.get(`${MANUAL_KEY_PREFIX}${orderIdStr}`);
    if (manualNote !== null) {
      await skipManual(env, orderIdStr, manualNote, result);
      continue;
    }

    // ── LOCK STAGE 1: in-flight ─────────────────────────────────
    // Claim the order for THIS run only. Everything between here and the
    // creation call below is read-only (Discogs + Shopify lookups), so if any
    // of it fails we want the next poll to try again — hence a TTL that
    // expires rather than the durable one. Taking the durable lock here is
    // what silently lost order 147628-C-22 to a transient Discogs 429.
    //
    // Fail-safe direction: if the isolate dies anywhere below, the worst case
    // is a short wait for this marker to expire, never a duplicate factura —
    // the durable lock is taken before anything can create an order.
    await env.SYNC_STATE.put(lockKey, ORDER_LOCK_INFLIGHT, {
      expirationTtl: ORDER_LOCK_INFLIGHT_TTL_SECONDS,
    });

    // Build the audit record for this order. first_detected_at and attempts
    // are carried over from any earlier attempt so the stuck-sale alarm
    // measures from the FIRST sighting, not from this run.
    let prev: any = null;
    try {
      const prevRaw = await env.SYNC_STATE.get(`sales-detected:${orderIdStr}`);
      prev = prevRaw ? JSON.parse(prevRaw) : null;
    } catch { /* a corrupt audit must not stop the sale */ }

    const nowIso = new Date().toISOString();
    const audit: any = {
      order_id: orderIdStr,
      status: order.status,
      created: order.created,
      mode,
      processed_at: nowIso,
      first_detected_at: prev?.first_detected_at || nowIso,
      attempts: (prev?.attempts || 0) + 1,
      // Carried over so recordOrderAttempt can append; see ATTEMPT_HISTORY_MAX.
      history: Array.isArray(prev?.history) ? prev.history : [],
      items: [],
      order_creation: null as any,
    };

    // Before any variant lookup: a sale already in Shopify is done.
    if (await stopIfInShopify(env, orderIdStr, (order.items || []).length, audit, loadShopifyIndex, result)) continue;

    // ── Resolve every item to a Shopify variant (NO inventory calls here) ──
    // Fase 3G: we create ONE paid Shopify order per Discogs order so the sale
    // is captured for Spanish fiscal invoicing. Completing that order performs
    // the SINGLE inventory decrement — so we must NOT call adjustInventory.
    const resolvedLines: DiscogsOrderLine[] = [];
    let hadUnmapped = false;
    // Items that HAVE a SKU but no Shopify variant (lookup failed or no match).
    // Same fiscal rule as unmapped: one such item voids the whole order. Before
    // this, they were dropped and the rest invoiced — 147628-C-30 (2026-09-20)
    // became a one-line #1048 for a two-record sale, then the durable lock
    // stopped anything from ever adding the second line.
    let hadUnresolved = false;

    for (const item of (order.items || [])) {
      const itemAudit: any = {
        listing_id: item.id,
        release_title: item.release?.description,
        quantity: 1,  // Discogs marketplace items are always quantity 1
        sku: null as string | null,
        shopify_variant_id: null as string | null,
        // What Discogs charged. Recorded for reconciliation only — the invoice
        // uses the Shopify catalogue price, not this.
        price: item.price
          ? { amount: String(item.price.value), currencyCode: item.price.currency }
          : null,
        outcome: 'pending',
        error: null as string | null,
      };

      // Resolve listing_id → sku. First the KV mapping (bootstrap / auto-list);
      // if absent, self-heal by asking Discogs for the listing's external_id
      // (the SKU we set at listing time) and cache it. Without this, EVERY sale
      // of a record listed after the last bootstrap fails as unmapped and needs
      // a manual KV write — the recurring "Shopify didn't catch the order" bug.
      let sku = (await getListingMapping(env, item.id))?.sku || null;
      if (!sku) {
        try {
          const listing = await getListing(env.DISCOGS_TOKEN, item.id);
          // SKU link, most reliable first: the external_id we set at listing
          // time, else the release catalog number — this shop's Shopify SKUs
          // ARE the Discogs catno (e.g. DMND010), so a listing created outside
          // our auto-list flow (no external_id) still resolves. Cache whichever
          // we find so future polls skip the lookup.
          // Between the two, the aliases (canales.ts): a listing Eduardo made
          // by hand under another catno resolves to the SKU it was linked to.
          sku = (listing.external_id || '').trim()
            || (await aliasSkuFor(env, listing.release?.id, listing.release?.catalog_number))
            || (listing.release?.catalog_number || '').trim()
            || null;
          if (sku) {
            await env.SYNC_STATE.put(`listing:${item.id}`,
              JSON.stringify({ sku, status: listing.status }));
            await env.SYNC_STATE.put(`sku:${sku}`,
              JSON.stringify({ listing_id: item.id, status: listing.status, synced_at: new Date().toISOString() }));
          }
        } catch (e: any) {
          itemAudit.error = `getListing failed: ${e?.message || e}`;
        }
      }
      if (!sku) {
        itemAudit.outcome = 'unmapped_listing';
        result.unmapped_listings++;
        hadUnmapped = true;  // fiscal safety: one unmapped item voids the whole order
        audit.items.push(itemAudit);
        continue;
      }
      itemAudit.sku = sku;

      // Resolve sku → Shopify variant
      let variant;
      try {
        variant = await findVariantBySkuLoose(env, sku);
      } catch (e: any) {
        itemAudit.outcome = 'shopify_lookup_failed';
        itemAudit.error = e?.message || String(e);
        result.shopify_adjustments_failed++;
        hadUnresolved = true;
        audit.items.push(itemAudit);
        continue;
      }
      if (!variant?.variantId) {
        itemAudit.outcome = 'variant_not_found';
        // Without this the order error was a bare "no resolvable line items".
        itemAudit.error = `no Shopify variant for SKU "${sku}"`;
        result.variant_not_found++;
        hadUnresolved = true;
        audit.items.push(itemAudit);
        continue;
      }
      // Resolved through the normalized fallback: the cached mapping holds a
      // SKU Shopify does not have (a raw Discogs catno). Write the real one
      // back so this listing resolves directly from now on and no one has to
      // repair KV by hand.
      // The qualifier fallback drops "(RED)" on the strength of the Shopify
      // title alone. Every such sale is logged and flagged in the audit so it
      // can be reviewed: a wrong edition here ships the wrong record.
      if (variant.via === 'catno_qualifier') {
        itemAudit.resolved_via = 'catno_qualifier';
        itemAudit.shopify_title = variant.title || '';
        console.warn(JSON.stringify({
          event: 'discogs_sale_resolved_via_catno_qualifier',
          order_id: orderIdStr, listing_id: item.id,
          discogs_sku: sku, shopify_sku: variant.sku, shopify_title: variant.title || '',
        }));
      }
      if (variant.sku && variant.sku !== sku) {
        itemAudit.sku_from_discogs = sku;
        sku = variant.sku;
        itemAudit.sku = sku;
        try {
          await env.SYNC_STATE.put(`listing:${item.id}`,
            JSON.stringify({ sku, status: 'Sold' }));
          await env.SYNC_STATE.put(`sku:${sku}`,
            JSON.stringify({ listing_id: item.id, status: 'Sold', synced_at: new Date().toISOString() }));
        } catch { /* the sale matters more than the cache */ }
      }
      itemAudit.shopify_variant_id = variant.variantId;
      itemAudit.outcome = 'resolved';
      resolvedLines.push({ variantId: variant.variantId, quantity: 1 });
      audit.items.push(itemAudit);
    }

    // Fiscal safety: if ANY item couldn't be mapped to a SKU, do NOT create a
    // partial order (a factura missing a record is worse than none). Skip the
    // whole order and flag it for manual handling.
    if (hadUnmapped) {
      audit.order_creation = {
        ok: false,
        needs_manual: true,
        // The in-flight lock expires, so every later poll retries this order.
        // That is deliberate: once the missing listing:{id} mapping is fixed
        // (by hand or by the self-heal above), the sale recovers on its own.
        will_retry: true,
        error: 'order has unmapped item(s); skipped to avoid partial factura',
      };
      result.shopify_adjustments_failed++;
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // If nothing resolved, record and move on. The in-flight lock expires, so
    // later polls retry — a listing that resolves once its mapping is fixed
    // still turns into an order without manual intervention.
    if (resolvedLines.length === 0) {
      // Say WHY nothing resolved. "no resolvable line items" on its own sent us
      // hunting for a data problem when the cause was dead Shopify credentials.
      const firstErr = (audit.items || [])
        .map((i: any) => i.error)
        .find((e: any) => e);
      audit.order_creation = {
        ok: false,
        needs_manual: true,
        will_retry: true,
        error: firstErr
          ? `no resolvable line items: ${String(firstErr).slice(0, 300)}`
          : 'no resolvable line items',
      };
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // Some items resolved, some did not: never invoice the subset. Same
    // retry contract as unmapped — no durable lock, so once the variant can be
    // found (SKU fixed in Shopify, lookup back up) the next poll creates the
    // whole order.
    if (hadUnresolved) {
      const missing = (audit.items || [])
        .filter((i: any) => i.outcome !== 'resolved')
        .map((i: any) => `${i.sku} (${i.outcome})`)
        .join(', ');
      audit.order_creation = {
        ok: false,
        needs_manual: true,
        will_retry: true,
        error: `order has item(s) with no Shopify variant: ${missing}; skipped to avoid partial factura`,
      };
      result.shopify_adjustments_failed++;
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // ── Oversell guard (before getOrder, so a stuck oversell costs no
    //    Discogs calls). Retries stay on: a restock lets the sale through.
    try {
      const reason = await oversoldReason(env, resolvedLines, audit.items);
      if (reason) {
        audit.order_creation = { ok: false, oversold: true, needs_manual: true, will_retry: true, error: reason };
        result.shopify_adjustments_failed++;
        await recordOrderAttempt(env, orderIdStr, audit, result);
        continue;
      }
    } catch (e: any) {
      audit.order_creation = { ok: false, will_retry: true, error: `stock check failed: ${e?.message || e}` };
      result.shopify_adjustments_failed++;
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // ── Fetch full order for buyer details, parse the shipping address ──
    let buyer: DiscogsBuyer;
    try {
      const full = await getOrder(env.DISCOGS_TOKEN, orderIdStr);
      const parsed = parseDiscogsShippingAddress(full.shipping_address);
      buyer = {
        name: parsed.name,
        email: full.buyer?.email,
        address1: parsed.address1,
        address2: parsed.address2,
        city: parsed.city,
        province: parsed.province,
        zip: parsed.zip,
        country: parsed.country,
        phone: parsed.phone,
      };
    } catch (e: any) {
      // Transient by nature (Discogs 429 / network). The in-flight lock
      // expires, so the next poll retries instead of losing the sale — this is
      // exactly what happened to 147628-C-22 under the old durable lock.
      audit.order_creation = {
        ok: false,
        will_retry: true,
        error: `getOrder failed: ${e?.message || e}`,
      };
      result.shopify_adjustments_failed++;
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    result.shopify_adjustments_attempted++;

    if (mode === 'dry') {
      // No durable lock in dry mode: nothing was created, so the order must
      // stay eligible for the real run. (Committing here used to mean a spell
      // in dry mode permanently locked out every order it rehearsed.)
      audit.order_creation = {
        ok: true,
        dry_run: true,
        would_create_lines: resolvedLines.length,
        buyer_name: buyer.name,
        buyer_country: buyer.country,
      };
      result.shopify_adjustments_succeeded++;
      await recordOrderAttempt(env, orderIdStr, audit, result);
      continue;
    }

    // ── LOCK STAGE 2: commit ────────────────────────────────────
    // From here on a paid Shopify order may exist, so the lock must outlive
    // the fetch window. Promote BEFORE the call, never after: if
    // createDiscogsOrder completes the draft but we lose the response (timeout,
    // isolate eviction), the order is real and this lock is the only thing
    // stopping the next poll from creating a second factura for it.
    await env.SYNC_STATE.put(lockKey, ORDER_LOCK_COMMITTED, {
      expirationTtl: ORDER_LOCK_TTL_SECONDS,
    });

    // ── LIVE: create the paid Shopify order (this decrements inventory once) ──
    const orderResult = await createDiscogsOrder(env, orderIdStr, resolvedLines, buyer);
    if (orderResult.ok) {
      audit.order_creation = {
        ok: true,
        shopify_order_id: orderResult.orderId,
        shopify_order_name: orderResult.orderName,
        draft_order_id: orderResult.draftOrderId,
        lines: resolvedLines.length,
      };
      result.shopify_adjustments_succeeded++;
    } else {
      audit.order_creation = {
        ok: false,
        error: orderResult.error,
        userErrors: orderResult.userErrors,
        draft_order_id: orderResult.draftOrderId,
      };
      result.shopify_adjustments_failed++;
    }

    // Save audit trail (30 day TTL)
    await recordOrderAttempt(env, orderIdStr, audit, result);
  }

  // The poll completed, so whatever was breaking it has passed. Clear the
  // streak — the next outage should be counted from zero.
  await env.SYNC_STATE.put('meta:poll_fail_streak', '0');

  // ── 4. Record newest order seen (observability only; see header) ─
  if (newestSeen) {
    await env.SYNC_STATE.put('meta:last_polled_ts', newestSeen);
    result.new_cursor = newestSeen;
  }

  result.alerts = await sendSyncAlerts(env);

  if (errors.length > 0) result.errors = errors;
  return result;
}

// ── FASE 3E: MODE MANAGEMENT ENDPOINT ──────────────────────────────
//
// GET  ?action=sync-mode   → returns current mode (no auth, non-sensitive)
// POST ?action=sync-mode   → set mode (auth: Bearer BOOTSTRAP_AUTH_SECRET)
//   body: {"mode": "dry"} or {"mode": "live"}

/**
 * GET ?action=sync-pending — every Discogs sale we have SEEN but not turned
 * into a Shopify order, newest first, with why. Auth: Bearer.
 *
 * This exists so the question "is anything stuck?" is one URL, not an
 * archaeology session in KV. It reads the same sales-detected audit records
 * the poll writes.
 */
export async function handleSyncPending(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (!checkBearer(request, env)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }

  const { keys } = await env.SYNC_STATE.list({ prefix: 'sales-detected:' });
  const pending: any[] = [];
  let synced = 0;

  for (const k of keys) {
    const raw = await env.SYNC_STATE.get(k.name);
    if (!raw) continue;
    let a: any;
    try { a = JSON.parse(raw); } catch { continue; }
    if (a.order_creation?.ok) { synced++; continue; }
    pending.push({
      order_id: a.order_id,
      status: a.status,
      created: a.created,
      first_detected_at: a.first_detected_at || a.processed_at,
      last_attempt_at: a.processed_at,
      attempts: a.attempts || 1,
      // false only where the code deliberately gives up; see the audit paths.
      will_retry: a.order_creation?.will_retry !== false,
      needs_manual: Boolean(a.order_creation?.needs_manual),
      manual: Boolean(a.order_creation?.manual),
      error: a.order_creation?.error || null,
      items: (a.items || []).map((i: any) => ({ sku: i.sku, title: i.release_title, outcome: i.outcome })),
    });
  }

  pending.sort((x, y) => String(y.created).localeCompare(String(x.created)));

  const streak = Number(await env.SYNC_STATE.get('meta:poll_fail_streak') || '0');
  return jsonResponse({
    pending_count: pending.length,
    synced_count: synced,
    poll_fail_streak: streak,
    poll_healthy: streak === 0,
    pending,
  });
}

export async function handleSyncMode(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (request.method === 'GET') {
    const mode = await getSyncMode(env);
    return jsonResponse({ mode });
  }

  if (request.method === 'POST') {
    // Auth
    const header = request.headers.get('authorization') || '';
    const match = header.match(/^Bearer\s+(.+)$/i);
    if (!match || match[1] !== env.BOOTSTRAP_AUTH_SECRET) {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }

    let body: { mode?: string } = {};
    try { body = await request.json(); } catch { /* allow missing */ }

    const newMode = body.mode;
    if (newMode !== 'dry' && newMode !== 'live') {
      return jsonResponse({
        error: 'mode must be "dry" or "live"',
        received: newMode,
      }, 400);
    }

    await env.SYNC_STATE.put('meta:sync_3e_mode', newMode);
    return jsonResponse({ ok: true, mode: newMode });
  }

  return jsonResponse({ error: 'method not allowed' }, 405);
}

// ── FASE 3.5B: PRODUCTS/CREATE WEBHOOK → AUTO-LIST ON DISCOGS ────────
//
// When a new product is created in Shopify, Shopify sends a products/create
// webhook here. We:
//   1. Validate HMAC (rejects spoofed requests)
//   2. Idempotency via lock:product-create:{product_id}
//   3. Filter: only products tagged `source:dbh` (Fase 3.5B scope)
//   4. Skip if SKU already mapped (already on Discogs)
//   5. Run the Discogs matcher (searchRelease) in the background
//   6. HIGH (barcode) match + live mode → create a Draft Discogs listing,
//      store sku:/listing: mappings + pending-review with status 'listed'
//   7. Everything else (MED/LOW/NOT_FOUND, or dry mode) → write
//      pending-review:{SKU} for manual approval via the 3.5C dashboard
//
// SAFETY: auto-listing is gated by meta:sync_35_mode (default 'dry'). In dry
// mode the matcher runs and pending-review is written, but createListing is
// NEVER called. Flip to live via ?action=sync35-mode once validated.
//
// Per the CS001 finding: ONLY HIGH (barcode, single candidate) is ever
// auto-listed. MED/LOW always route to manual review, never auto-create.

interface ShopifyProductWebhookBody {
  id?: number;
  title?: string;
  vendor?: string;
  tags?: string;  // comma-separated
  variants?: Array<{
    id?: number;
    sku?: string;
    price?: string;
    barcode?: string;
  }>;
}

// pending-review:{SKU} record shape (consumed by the 3.5C dashboard)
interface PendingReview {
  sku: string;
  title: string;
  artist: string;
  label: string;
  barcode: string;
  shopify_price: number | null;
  discogs_price: number | null;
  weight: number;
  confidence: MatchResult['confidence'];
  match_method: MatchResult['match_method'];
  release_id: number | null;
  candidate_count: number;
  ambiguous: boolean;
  candidates: MatchResult['candidates'];
  status: 'pending' | 'would_list' | 'listed' | 'list_failed' | 'rejected';
  listing_id?: number;
  error?: string;
  mode: SyncMode;
  created_at: string;
}

/** Extract `label:X` value from a comma-separated Shopify tag string. */
function extractLabelTag(tags: string): string {
  const parts = tags.split(',').map(t => t.trim());
  const labelTag = parts.find(t => t.toLowerCase().startsWith('label:'));
  return labelTag ? labelTag.slice('label:'.length).trim() : '';
}

/** Detect a 2LP/double release from title + tags → heavier shipping weight. */
function detectWeight(title: string, tags: string): number {
  const hay = `${title} ${tags}`.toLowerCase();
  // common 2LP signals: "2lp", "2 lp", "2x12", "2 x 12", "double"
  if (/\b2\s*lp\b|\b2\s*x\s*12|\bdouble\b|\b2x12\b/.test(hay)) {
    return WEIGHT_DOUBLE_LP;
  }
  return WEIGHT_SINGLE_LP;
}

/**
 * Handle a Shopify products/create webhook (Fase 3.5B).
 * Validates, filters, dedupes, then runs match + (maybe) auto-list in the
 * background so we respond <5s as Shopify requires.
 */
export async function handleProductCreateWebhook(
  request: Request,
  env: SyncAdminEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  // 1. Read body ONCE as text (HMAC needs raw bytes), then validate
  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch (e: any) {
    return jsonResponse({ error: 'could not read body', message: e?.message }, 400);
  }

  const hmacHeader = request.headers.get('x-shopify-hmac-sha256');
  const valid = await validateShopifyWebhookHmac(
    rawBody,
    hmacHeader,
    env.SHOPIFY_ADMIN_CLIENT_SECRET,
  );
  if (!valid) {
    return jsonResponse({ error: 'invalid hmac' }, 401);
  }

  // Backfill mode: when ?sync=1, run the match synchronously (awaited) and
  // bypass the idempotency lock. Live Shopify webhooks never set this, so they
  // keep the fast-response + background (waitUntil) behaviour. Synchronous
  // processing avoids the 30s waitUntil cancellation that drops slow matches
  // during bulk re-sends — fine here because the caller is our backfill script,
  // not Shopify, so a slower response is acceptable.
  const syncMode = new URL(request.url).searchParams.get('sync') === '1';

  // 2. Parse
  let body: ShopifyProductWebhookBody;
  try {
    body = JSON.parse(rawBody);
  } catch (e: any) {
    return jsonResponse({ error: 'invalid json', message: e?.message }, 400);
  }

  const productId = String(body.id ?? '');
  if (!productId) {
    return jsonResponse({ ok: true, processed: 0, reason: 'no product id' });
  }

  // eBay: every NEW product is queued while the eBay auto-list is live, before
  // any of the Discogs filters below (a product Discogs skips is still an eBay
  // candidate). Not on ?sync=1: those are our backfill scripts re-sending old
  // products — the eBay catalogue backfill is ?action=ebay-backfill.
  let ebay: string | undefined;
  if (!syncMode) {
    try { ebay = await enqueueNewProductForEbay(env as unknown as EbayFullEnv, body); }
    catch (e: any) { ebay = `error: ${e?.message || e}`; }
    // Precio fijo de la UE (lib/eu-prices.ts), USD y GBP (precios-divisa.ts): para cualquier origen, antes de
    // los filtros de Discogs. En segundo plano y sin lanzar nunca.
    ctx.waitUntil(fijaPreciosDeProducto(env, productId).then(() => fijaDivisasDeProducto(env, productId)));
  }

  // 3. Idempotency lock (60s TTL — dedupes Shopify retries). Skipped in sync
  // backfill mode, where re-processing is intentional and idempotent at the
  // pending-review level.
  if (!syncMode) {
    const lockKey = `lock:product-create:${productId}`;
    if (await env.SYNC_STATE.get(lockKey)) {
      return jsonResponse({ ok: true, processed: 0, ebay, reason: 'duplicate webhook' });
    }
    await env.SYNC_STATE.put(lockKey, '1', { expirationTtl: 60 });
  }

  // 4. Filter: only products from a known distributor source
  const tags = body.tags || '';
  const tagList = tags.split(',').map(t => t.trim());
  if (!tagList.some(t => ACCEPTED_SOURCE_TAGS.includes(t))) {
    return jsonResponse({ ok: true, processed: 0, ebay, reason: 'no recognized source tag' });
  }

  // 4b. NEVER list pre-orders on Discogs. A `forthcoming` product has stock 0
  // and no physical copy — listing it would let a Discogs buyer purchase a
  // record we don't hold. This is the SINGLE entry point that feeds both the
  // auto-list path AND the pending-review queue, so guarding here protects
  // both. Graduation is symmetric: when the record physically arrives, the
  // arrival step removes the `forthcoming` tag, and a later products/update
  // (or manual re-trigger) makes it Discogs-eligible again.
  if (tagList.includes('forthcoming')) {
    return jsonResponse({ ok: true, processed: 0, ebay, reason: 'forthcoming pre-order — not listed on Discogs', sku: (((body.variants || [])[0] || {}).sku || '').trim() });
  }

  // 5. Extract identifiers from the first variant
  const variant = (body.variants || [])[0] || {};
  const sku = (variant.sku || '').trim();
  if (!sku) {
    return jsonResponse({ ok: true, processed: 0, ebay, reason: 'no sku' });
  }

  // 6. Duplicate check — already mapped means already on Discogs
  const existing = await getSkuMapping(env, sku);
  if (existing) {
    return jsonResponse({ ok: true, processed: 0, ebay, reason: 'sku already mapped', sku });
  }

  const barcode = (variant.barcode || '').trim();
  const shopifyPrice = variant.price ? parseFloat(variant.price) : null;
  const artist = (body.vendor || '').trim();
  const title = (body.title || '').trim();
  const label = extractLabelTag(tags);
  const weight = detectWeight(title, tags);

  // 7. Run the match (Discogs lookup + maybe create listing). In sync/backfill
  // mode, await it so it completes before we respond (no waitUntil 30s cap). For
  // live Shopify webhooks, background it so we respond fast as Shopify requires.
  const matchArgs = { sku, barcode, artist, title, label, shopifyPrice, weight };
  if (syncMode) {
    await processProductMatch(env, matchArgs);
  } else {
    ctx.waitUntil(processProductMatch(env, matchArgs));
  }

  return jsonResponse({
    ok: true,
    product_id: productId,
    sku,
    queued: true,
    sync: syncMode,
    has_barcode: Boolean(barcode),
    ebay,
  });
}

/**
 * Background: run the matcher, then either auto-list (HIGH + live mode) or
 * write a pending-review record. Writes to pending-review:{SKU} in all cases
 * so the 3.5C dashboard always has a record to show.
 */
async function processProductMatch(
  env: SyncAdminEnv,
  p: {
    sku: string;
    barcode: string;
    artist: string;
    title: string;
    label: string;
    shopifyPrice: number | null;
    weight: number;
  },
): Promise<void> {
  const mode = await getAutoListMode(env);
  const now = new Date().toISOString();
  const discogsPrice = p.shopifyPrice != null
    ? Math.round(p.shopifyPrice * DISCOGS_PRICE_MULTIPLIER * 100) / 100
    : null;

  let match: MatchResult;
  try {
    match = await searchRelease(env.DISCOGS_TOKEN, {
      barcode: p.barcode || undefined,
      catno: p.sku || undefined,
      label: p.label || undefined,
      artist: p.artist || undefined,
      title: p.title || undefined,
    });
  } catch (e: any) {
    await writePendingReview(env, {
      sku: p.sku, title: p.title, artist: p.artist, label: p.label,
      barcode: p.barcode, shopify_price: p.shopifyPrice, discogs_price: discogsPrice,
      weight: p.weight, confidence: 'NOT_FOUND', match_method: 'none',
      release_id: null, candidate_count: 0, ambiguous: false, candidates: [],
      status: 'pending', error: `matcher failed: ${e?.message || e}`,
      mode, created_at: now,
    });
    return;
  }

  const base: PendingReview = {
    sku: p.sku, title: p.title, artist: p.artist, label: p.label,
    barcode: p.barcode, shopify_price: p.shopifyPrice, discogs_price: discogsPrice,
    weight: p.weight,
    confidence: match.confidence,
    match_method: match.match_method,
    release_id: match.release_id,
    candidate_count: match.candidate_count,
    ambiguous: match.ambiguous,
    candidates: match.candidates,
    status: 'pending',
    mode,
    created_at: now,
  };

  // Only HIGH (barcode, single confident match) is eligible to auto-list.
  const eligibleToList =
    match.confidence === 'HIGH' &&
    match.release_id != null &&
    discogsPrice != null;

  if (!eligibleToList) {
    // MED/LOW/NOT_FOUND → manual review queue
    await writePendingReview(env, base);
    return;
  }

  if (mode === 'dry') {
    // Would list, but dry mode — record intent, create nothing
    await writePendingReview(env, { ...base, status: 'would_list' });
    return;
  }

  // LIVE + HIGH → create the Discogs listing (Draft)
  try {
    const input: DiscogsListingInput = {
      release_id: match.release_id!,
      condition: DISCOGS_DEFAULT_CONDITION,
      price: discogsPrice!,
      status: 'Draft',
      external_id: p.sku,
      location: p.sku,
      weight: p.weight,
    };
    const listingId = await createListing(env.DISCOGS_TOKEN, input);

    // Record the sku:/listing: mappings so Fase 3 sync knows about it
    const skuMapping: SkuMapping = { listing_id: listingId, status: 'Draft', synced_at: now };
    const listingMapping: ListingMapping = { sku: p.sku, status: 'Draft' };
    await env.SYNC_STATE.put(`sku:${p.sku}`, JSON.stringify(skuMapping));
    await env.SYNC_STATE.put(`listing:${listingId}`, JSON.stringify(listingMapping));

    await writePendingReview(env, { ...base, status: 'listed', listing_id: listingId });
  } catch (e: any) {
    await writePendingReview(env, {
      ...base, status: 'list_failed', error: e?.message || String(e),
    });
  }
}

/** Persist a pending-review record (90 day TTL — long enough to act on). */
async function writePendingReview(env: SyncEnv, rec: PendingReview): Promise<void> {
  await env.SYNC_STATE.put(
    `pending-review:${rec.sku}`,
    JSON.stringify(rec),
    { expirationTtl: 90 * 24 * 60 * 60 },
  );
}

// ── FASE 3.5B: AUTO-LIST MODE ENDPOINT ──────────────────────────────
//
// GET  ?action=sync35-mode  → returns current auto-list mode
// POST ?action=sync35-mode  → set mode (Bearer BOOTSTRAP_AUTH_SECRET)
//   body: {"mode": "dry"} | {"mode": "live"}

export async function handleAutoListMode(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (request.method === 'GET') {
    const mode = await getAutoListMode(env);
    return jsonResponse({ mode });
  }

  if (request.method === 'POST') {
    const header = request.headers.get('authorization') || '';
    const m = header.match(/^Bearer\s+(.+)$/i);
    if (!m || m[1] !== env.BOOTSTRAP_AUTH_SECRET) {
      return jsonResponse({ error: 'unauthorized' }, 401);
    }
    let body: { mode?: string } = {};
    try { body = await request.json(); } catch { /* allow missing */ }
    if (body.mode !== 'dry' && body.mode !== 'live') {
      return jsonResponse({ error: 'mode must be "dry" or "live"', received: body.mode }, 400);
    }
    await env.SYNC_STATE.put('meta:sync_35_mode', body.mode);
    return jsonResponse({ ok: true, mode: body.mode });
  }

  return jsonResponse({ error: 'method not allowed' }, 405);
}

// ── FASE 3.5C: REVIEW DASHBOARD ENDPOINTS ───────────────────────────
//
// The review queue (pending-review:{SKU} records) is the PRIMARY workflow
// for houseonly, because most underground 12"s lack barcodes and match via
// catno+label (MEDIUM) → manual review rather than HIGH/auto-list.
//
//   GET  ?action=pending-review-list     → all pending records (Bearer)
//   POST ?action=pending-review-approve  → {sku, release_id} create listing
//   POST ?action=pending-review-reject   → {sku} discard
//
// Auth: Bearer BOOTSTRAP_AUTH_SECRET on all three (admin-only).

function checkBearer(request: Request, env: SyncEnv): boolean {
  const header = request.headers.get('authorization') || '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  return Boolean(m && m[1] === env.BOOTSTRAP_AUTH_SECRET);
}

/**
 * List all pending-review records. Paginates the KV `pending-review:` prefix,
 * fetches each value, returns them newest-first. Includes a status filter so
 * the dashboard can show only actionable items if desired (?status=pending).
 */
export async function handlePendingReviewList(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (request.method !== 'GET') return jsonResponse({ error: 'method not allowed' }, 405);
  if (!checkBearer(request, env)) return jsonResponse({ error: 'unauthorized' }, 401);

  const url = new URL(request.url);
  const statusFilter = url.searchParams.get('status'); // optional

  const records: PendingReview[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    pages++;
    const list = await env.SYNC_STATE.list({ prefix: 'pending-review:', cursor });
    for (const key of list.keys) {
      const raw = await env.SYNC_STATE.get(key.name);
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw) as PendingReview;
        if (!statusFilter || rec.status === statusFilter) records.push(rec);
      } catch { /* skip malformed */ }
    }
    cursor = list.list_complete ? undefined : list.cursor;
    if (pages > 20) break; // safety cap
  } while (cursor);

  // newest first
  records.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));

  return jsonResponse({
    count: records.length,
    records,
  });
}

/**
 * Approve a pending record → create the Discogs listing for the chosen
 * release_id. Unlike the auto-list flow, manual approval ALWAYS creates the
 * listing (the dry/live gate only governs *automatic* listing; a human
 * clicking approve is an explicit decision).
 *
 * Body: { sku: string, release_id: number }
 *   release_id lets the dashboard override the matcher's pick — essential for
 *   ambiguous matches where the user selects the correct candidate.
 */
export async function handlePendingReviewApprove(
  request: Request,
  env: SyncAdminEnv,
): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
  if (!checkBearer(request, env)) return jsonResponse({ error: 'unauthorized' }, 401);

  let body: { sku?: string; release_id?: number } = {};
  try { body = await request.json(); } catch { /* */ }
  const sku = (body.sku || '').trim();
  const releaseId = Number(body.release_id);
  if (!sku) return jsonResponse({ error: 'sku required' }, 400);
  if (!Number.isFinite(releaseId) || releaseId <= 0) {
    return jsonResponse({ error: 'valid release_id required' }, 400);
  }

  const raw = await env.SYNC_STATE.get(`pending-review:${sku}`);
  if (!raw) return jsonResponse({ error: 'pending record not found', sku }, 404);
  const rec = JSON.parse(raw) as PendingReview;

  // Guard: don't double-list an already-listed SKU
  const existing = await getSkuMapping(env, sku);
  if (existing) {
    return jsonResponse({ error: 'sku already mapped', sku, listing_id: existing.listing_id }, 409);
  }

  if (rec.discogs_price == null) {
    return jsonResponse({ error: 'no price on record — cannot list', sku }, 400);
  }

  try {
    const input: DiscogsListingInput = {
      release_id: releaseId,
      condition: DISCOGS_DEFAULT_CONDITION,
      price: rec.discogs_price,
      status: 'Draft',
      external_id: sku,
      location: sku,
      weight: rec.weight || WEIGHT_SINGLE_LP,
    };
    const listingId = await createListing(env.DISCOGS_TOKEN, input);

    const now = new Date().toISOString();
    const skuMapping: SkuMapping = { listing_id: listingId, status: 'Draft', synced_at: now };
    const listingMapping: ListingMapping = { sku, status: 'Draft' };
    await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify(skuMapping));
    await env.SYNC_STATE.put(`listing:${listingId}`, JSON.stringify(listingMapping));

    // Update the pending record → listed (short TTL so it ages out of the queue)
    const updated: PendingReview = {
      ...rec, status: 'listed', listing_id: listingId, release_id: releaseId,
    };
    await env.SYNC_STATE.put(`pending-review:${sku}`, JSON.stringify(updated),
      { expirationTtl: 7 * 24 * 60 * 60 });

    return jsonResponse({ ok: true, sku, listing_id: listingId, release_id: releaseId });
  } catch (e: any) {
    return jsonResponse({ error: 'createListing failed', message: e?.message || String(e), sku }, 502);
  }
}

/**
 * Reject a pending record → mark rejected (kept briefly for audit, then ages
 * out). Does not touch Discogs. Body: { sku: string }
 */
export async function handlePendingReviewReject(
  request: Request,
  env: SyncEnv,
): Promise<Response> {
  if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
  if (!checkBearer(request, env)) return jsonResponse({ error: 'unauthorized' }, 401);

  let body: { sku?: string } = {};
  try { body = await request.json(); } catch { /* */ }
  const sku = (body.sku || '').trim();
  if (!sku) return jsonResponse({ error: 'sku required' }, 400);

  const raw = await env.SYNC_STATE.get(`pending-review:${sku}`);
  if (!raw) return jsonResponse({ error: 'pending record not found', sku }, 404);
  const rec = JSON.parse(raw) as PendingReview;

  const updated: PendingReview = { ...rec, status: 'rejected' };
  await env.SYNC_STATE.put(`pending-review:${sku}`, JSON.stringify(updated),
    { expirationTtl: 7 * 24 * 60 * 60 });

  return jsonResponse({ ok: true, sku, status: 'rejected' });
}

// ── INTERNAL: JSON response helper ──────────────────────────────────
//
// Duplicated from index.ts to avoid cyclic imports. Includes CORS headers
// because the Fase 3.5C review-dashboard endpoints are called from the
// browser admin panel (cross-origin: pages.dev → workers.dev), not just curl.

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    },
  });
}

// ── RELINK: repair listing ↔ Shopify SKU mappings ───────────────────
//
// POST ?action=sync-relink&page=N[&status=For%20Sale|Draft][&commit=1]
// Auth: Bearer BOOTSTRAP_AUTH_SECRET. Body (optional): {"approve": {"<listing_id>": "<Shopify SKU>"}}
//
// Why: the Shopify order webhook only takes a record off Discogs when
// sku:{exact Shopify SKU} exists. Listings created outside the auto-list flow
// carry no external_id, so the self-heal cached the raw Discogs catno
// ("BOND 12081") instead of the Shopify SKU (BOND12081C). The web-shop sale of
// #1040 never delisted it and it sold again on Discogs (147628-C-31).
//
// One Discogs inventory page per call (100 listings) so each run stays small;
// scripts/relink-discogs.mjs walks the pages. Dry-run unless commit=1.
//
// Auto-fixed ONLY when exactly one Shopify SKU equals a listing's
// external_id / catno / cached SKU exactly, case-insensitively, or with
// separators removed — the rules the sale path already applies. Anything
// else (e.g. BOND12081 → BOND12081C) is reported with candidates and written
// only if Eduardo approves that listing → SKU pair in the body. Existing keys
// are never deleted, and a SKU already linked to ANOTHER listing is reported,
// never overwritten — unless that other listing is gone on Discogs (Sold or
// deleted) and this one is For Sale: then the SKU moves to it (2026-12-18).
//
// Two more rules (2026-10-22):
//   - A SOLD listing never creates or changes a mapping ('sold', report only).
//     The Sold dry run proposed sku:SJU12R24 → 4190851683 right after that
//     mapping was cleared on purpose (the record is Shopify-only now).
//   - Two or more live listings resolving to the same SKU in one run are all
//     'conflict': which one owns the SKU is a human call (VP014, RMCE021 had
//     two live copies; SOULR055 had two different releases sharing a catno).

// Most links to gone listings checked per inventory page (one Discogs call each).
const RELINK_DEAD_CHECKS_PER_PAGE = 5;

type RelinkOutcome = 'ok' | 'fix' | 'approved' | 'ambiguous' | 'unresolved' | 'conflict' | 'sold';

const normSku = (s: string) => (s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function handleSyncRelink(request: Request, env: SyncAdminEnv): Promise<Response> {
  if (!isAuthorized(request, env)) return jsonResponse({ error: 'unauthorized' }, 401);
  if (!env.DISCOGS_TOKEN) return jsonResponse({ error: 'DISCOGS_TOKEN not configured' }, 500);

  const url = new URL(request.url);
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const status = (url.searchParams.get('status') || 'For Sale') as 'For Sale' | 'Draft';
  const commit = url.searchParams.get('commit') === '1';
  let approve: Record<string, string> = {};
  try {
    const body: any = await request.json();
    if (body && typeof body.approve === 'object') approve = body.approve;
  } catch { /* no body = no approvals */ }

  try {
    return jsonResponse(await relinkPage(env, { page, status, commit, approve }));
  } catch (e: any) {
    return jsonResponse({ error: e?.message || String(e) }, 502);
  }
}

/**
 * One Discogs inventory page through the relink rules. Shared by the manual
 * endpoint above and the cron (runRelinkCron). Throws on a Discogs or Shopify
 * failure; writes only when commit is true.
 */
// Eduardo (2027-01-01): a record tagged discogs:no that he uploads to Discogs by
// hand loses the tag once the relink links it, so eBay and the lists stop
// treating it as Shopify-only. Only the exact tag goes; failures are reported,
// never thrown: the link itself is already written.
export const DISCOGS_NO_LOG_KEY = 'meta:discogs_no_quitada';
export async function quitaDiscogsNo(env: SyncAdminEnv, skus: string[]): Promise<Array<{ sku: string; ok: boolean; motivo?: string }>> {
  const out: Array<{ sku: string; ok: boolean; motivo?: string }> = [];
  const uniq = [...new Set(skus.map((s) => s.trim()).filter(Boolean))];
  for (let i = 0; i < uniq.length; i += 40) {
    const part = uniq.slice(i, i + 40);
    const q = part.map((s) => `sku:"${s.replace(/"/g, '\\"')}"`).join(' OR ');
    const r = await shopifyAdminGraphQL(env, `query($q:String!){ productVariants(first: 100, query: $q){ nodes{ sku product{ id tags } } } }`, { q });
    for (const n of r?.data?.productVariants?.nodes || []) {
      const sku = typeof n?.sku === 'string' ? n.sku.trim() : '';
      if (!part.includes(sku) || !n.product?.id) continue;
      const tags = (n.product.tags || []).filter((t: string) => String(t).trim().toLowerCase() === 'discogs:no');
      if (!tags.length) continue;
      try {
        const m = await shopifyAdminGraphQL(env, `mutation($id: ID!, $tags: [String!]!){ tagsRemove(id: $id, tags: $tags){ node{ id } userErrors{ field message } } }`, { id: n.product.id, tags });
        const errs = [...(m?.errors || []), ...(m?.data?.tagsRemove?.userErrors || [])];
        out.push(errs.length || !m?.data?.tagsRemove?.node
          ? { sku, ok: false, motivo: errs.map((e: any) => e.message).join('; ') || 'Shopify no confirmó tagsRemove' }
          : { sku, ok: true });
      } catch (e: any) {
        out.push({ sku, ok: false, motivo: e?.message || String(e) });
      }
    }
  }
  return out;
}

export async function relinkPage(
  env: SyncAdminEnv,
  { page, status, commit, approve = {} }: { page: number; status: 'For Sale' | 'Draft'; commit: boolean; approve?: Record<string, string> },
) {
  let inv;
  try {
    inv = await getInventory(env.DISCOGS_TOKEN, DISCOGS_USERNAME, page, status);
  } catch (e: any) {
    throw new Error(`getInventory failed: ${e?.message || e}`);
  }

  // Candidates per listing, and one batched Shopify search for all of them.
  // The cached links and the aliases come in bulk reads (100 keys = one KV
  // operation): this runs inside the eBay cron, which has other work to do.
  const kvKeys = new Set<string>();
  for (const l of inv.listings) {
    kvKeys.add(`listing:${l.id}`);
    for (const k of aliasKeys(l.release?.id, l.release?.catalog_number)) kvKeys.add(k);
  }
  const kvVals = new Map<string, any>();
  const keyList = [...kvKeys];
  for (let i = 0; i < keyList.length; i += 100) {
    const part = await (env.SYNC_STATE as any).get(keyList.slice(i, i + 100)) as Map<string, string | null>;
    for (const [k, v] of part) { try { kvVals.set(k, v ? JSON.parse(v) : null); } catch { kvVals.set(k, null); } }
  }
  const aliasOf = (l: DiscogsListing) => {
    const keys = aliasKeys(l.release?.id, l.release?.catalog_number);
    const rel = keys.find((k) => k.startsWith('alias:release:'));
    if (rel && kvVals.get(rel)?.sku) return String(kvVals.get(rel).sku);
    const cat = [...new Set(keys.filter((k) => k.startsWith('alias:catno:')).map((k) => kvVals.get(k)?.sku).filter(Boolean))];
    return cat.length === 1 ? String(cat[0]) : '';
  };
  const rows = inv.listings.map((l) => {
    const cached = String(kvVals.get(`listing:${l.id}`)?.sku || '');
    const alias = aliasOf(l);
    const cands = [...new Set([l.external_id || '', l.release?.catalog_number || '', cached]
      .map((s) => s.trim()).filter(Boolean))];
    return { l, cached, alias, cands };
  });
  const terms = new Set<string>();
  for (const r of rows) {
    for (const c of r.cands) { terms.add(c); terms.add(normSku(c)); }
    if (r.alias) terms.add(r.alias);
  }
  for (const s of Object.values(approve)) terms.add(String(s));
  let variants: Awaited<ReturnType<typeof searchVariantsBySkus>>;
  try {
    variants = await searchVariantsBySkus(env, [...terms]);
  } catch (e: any) {
    throw new Error(`Shopify search failed: ${e?.message || e}`);
  }

  // Rules of the 2026-12-30 cross, in order: external_id equal to a SKU, the
  // cached KV link, the alias (release, then catno), and only then the catno.
  // The first step that gives exactly one SKU wins; before 2026-12-31 all the
  // candidates were pooled, so an external_id and a catno pointing at two
  // editions made the listing ambiguous even with the right SKU in hand.
  const exactOne = (s: string) => {
    if (!s) return undefined;
    const m = variants.filter((v) => v.sku === s);
    return m.length === 1 ? m[0] : undefined;
  };
  const orderedMatch = (r: { l: DiscogsListing; cached: string; alias: string }) =>
    exactOne((r.l.external_id || '').trim()) || exactOne(r.cached) || exactOne(r.alias);

  // Unresolved listings get a prefix search for hints (BOND12081 → BOND12081C).
  const matchFor = (cands: string[]) => {
    const byId = new Map<string, (typeof variants)[number]>();
    for (const v of variants) {
      for (const c of cands) {
        if (v.sku === c || v.sku.toUpperCase() === c.toUpperCase() || normSku(v.sku) === normSku(c)) byId.set(v.id, v);
      }
    }
    return [...byId.values()];
  };

  const report: any[] = [];
  const counts: Record<RelinkOutcome, number> = { ok: 0, fix: 0, approved: 0, ambiguous: 0, unresolved: 0, conflict: 0, sold: 0 };
  const noStock: any[] = [];
  const nuevosForSale: string[] = [];

  // Pass 1: every listing's candidate SKU, before anything is written, so two
  // live listings claiming one SKU are seen together (the per-listing check
  // below only sees mappings already in KV).
  const proposed = rows.map((r) => {
    const { l, cands } = r;
    const approvedSku = approve[String(l.id)];
    if (approvedSku) return variants.find((v) => v.sku === approvedSku)?.sku;
    const o = orderedMatch(r);
    if (o) return o.sku;
    const m = matchFor(cands);
    return m.length === 1 ? m[0].sku : undefined;
  });
  const liveBySku = new Map<string, number[]>();
  rows.forEach(({ l }, i) => {
    const sku = proposed[i];
    if (!sku || l.status === 'Sold') return;
    liveBySku.set(sku, [...(liveBySku.get(sku) || []), l.id]);
  });

  // A SKU linked to a listing that is gone (Sold, or deleted: 404) is re-pointed
  // to the live one (2026-12-18: 41 SKUs still pointed at copies sold or
  // deleted before a manual re-upload, so a web sale could not delist the live
  // listing). One Discogs call per check, a few per page; at a 429 or any other
  // failure the old link stays and the SKU is reported as a conflict.
  const deadReason = new Map<number, string>();
  let deadChecks = 0;
  let deadBlocked = false;
  const deadListing = async (id: number): Promise<boolean> => {
    if (deadReason.has(id)) return true;
    if (deadBlocked || deadChecks >= RELINK_DEAD_CHECKS_PER_PAGE) return false;
    deadChecks++;
    try {
      const old = await getListing(env.DISCOGS_TOKEN, id);
      if (old.status === 'Sold') { deadReason.set(id, 'sold'); return true; }
      // Rules B: the SKU belongs to the live listing. A Draft link (withdrawn at
      // stock 0, or a spare copy) gives way to a For Sale one.
      if (old.status === 'Draft') { deadReason.set(id, 'draft'); return true; }
      return false;
    } catch (e: any) {
      const msg = e?.message || String(e);
      if (/\b404\b/.test(msg)) { deadReason.set(id, 'deleted'); return true; }
      if (/\b429\b/.test(msg)) deadBlocked = true;
      return false;
    }
  };

  for (const r of rows) {
    const { l, cached, cands } = r;
    const approvedSku = approve[String(l.id)];
    let target: (typeof variants)[number] | undefined;
    let outcome: RelinkOutcome;
    let hints: any[] = [];

    if (approvedSku) {
      target = variants.find((v) => v.sku === approvedSku);
      outcome = target ? 'approved' : 'unresolved';
      if (!target) hints = [{ error: `approved SKU "${approvedSku}" not found in Shopify (exact)` }];
    } else if (orderedMatch(r)) {
      target = orderedMatch(r); outcome = 'fix';
    } else {
      const m = matchFor(cands);
      // Catno only when unambiguous: another edition in Shopify whose SKU
      // extends this one (BOND12081 → BOND12081C) makes it a human call.
      let family: any[] = [];
      if (m.length === 1) {
        const k = normSku(m[0].sku);
        try {
          family = k.length >= 4 ? (await shopifyPrefixSearch(env, `sku:${k}*`))
            .filter((v) => v.sku !== m[0].sku && normSku(v.sku).startsWith(k) && normSku(v.sku).length - k.length <= 3) : [];
        } catch { family = []; }
      }
      if (m.length === 1 && family.length) {
        outcome = 'ambiguous';
        hints = [m[0], ...family].map((v: any) => ({ sku: v.sku, stock: v.inventoryQuantity, title: v.title }));
      } else if (m.length === 1) { target = m[0]; outcome = 'fix'; }
      else if (m.length > 1) { outcome = 'ambiguous'; hints = m.map((v) => ({ sku: v.sku, stock: v.inventoryQuantity, title: v.title })); }
      else {
        outcome = 'unresolved';
        const prefixes = [...new Set(cands.map(normSku).filter((s) => s.length >= 4))];
        if (prefixes.length) {
          try {
            const q = prefixes.map((p) => `sku:${p}*`).join(' OR ');
            const r = await shopifyPrefixSearch(env, q);
            hints = r.filter((v) => prefixes.some((p) => normSku(v.sku).startsWith(p)))
              .map((v) => ({ sku: v.sku, stock: v.inventoryQuantity, title: v.title }));
          } catch { /* hints are best effort */ }
        }
      }
    }

    if (target) {
      const current = await getSkuMapping(env, target.sku);
      const siblings = (liveBySku.get(target.sku) || []).filter((id) => id !== l.id);
      if (cached === target.sku && current?.listing_id === l.id) {
        outcome = 'ok';
      } else if (l.status === 'Sold') {
        // Report only: a sold copy must never claim (or re-claim) the SKU.
        outcome = 'sold';
        hints = [{ sku: target.sku, would_link: false, sku_linked_to: current?.listing_id ?? null }];
      } else if (siblings.length > 0) {
        outcome = 'conflict';
        hints = [{ sku: target.sku, other_live_listings: siblings, already_linked_to: current?.listing_id ?? null }];
      } else if (current?.listing_id && current.listing_id !== l.id
        && !(l.status === 'For Sale' && (await deadListing(current.listing_id)))) {
        outcome = 'conflict';
        hints = [{ sku: target.sku, already_linked_to: current.listing_id }];
      } else {
        if (current?.listing_id && current.listing_id !== l.id) {
          hints = [{ sku: target.sku, replaces: current.listing_id, was: deadReason.get(current.listing_id) }];
        }
        if (commit) {
          const now = new Date().toISOString();
          await env.SYNC_STATE.put(`listing:${l.id}`, JSON.stringify({ sku: target.sku, status: l.status }));
          await env.SYNC_STATE.put(`sku:${target.sku}`, JSON.stringify({ listing_id: l.id, status: l.status, synced_at: now }));
          if (l.status === 'For Sale') nuevosForSale.push(target.sku);
        }
      }
      if (l.status === 'For Sale' && target.inventoryQuantity !== null && target.inventoryQuantity <= 0) {
        noStock.push({ listing_id: l.id, sku: target.sku, stock: target.inventoryQuantity, title: target.title });
      }
    }

    counts[outcome]++;
    if (outcome !== 'ok') {
      report.push({
        listing_id: l.id,
        status: l.status,
        release: l.release?.description,
        catno: l.release?.catalog_number || null,
        external_id: l.external_id || null,
        cached_sku: cached || null,
        outcome,
        shopify_sku: target?.sku || null,
        shopify_stock: target?.inventoryQuantity ?? null,
        hints: hints.length ? hints : undefined,
      });
    }
  }

  let discogsNo: Array<{ sku: string; ok: boolean; motivo?: string }> = [];
  if (nuevosForSale.length) {
    try { discogsNo = await quitaDiscogsNo(env, nuevosForSale); }
    catch (e: any) { discogsNo = nuevosForSale.map((sku) => ({ sku, ok: false, motivo: e?.message || String(e) })); }
  }

  return {
    page,
    pages: inv.pagination.pages,
    items: inv.pagination.items,
    status,
    committed: commit,
    counts,
    // Live on Discogs while Shopify has none: sell it there and it cannot ship.
    for_sale_without_stock: noStock,
    // discogs:no removed from the records linked on this page (only those that had it).
    discogs_no_quitada: discogsNo,
    listings: report,
  };
}

// ── RELINK ON THE CRON ──────────────────────────────────────────────
//
// Until 2026-10-26 the relink above only ran by hand (scripts/relink-discogs.mjs),
// and bootstrap only maps listings that carry an external_id — so a listing
// created by hand on Discogs got its sku: mapping only once it SOLD (the poll's
// self-heal). The eBay channel prices from the linked Discogs listing, and the
// Shopify→Discogs delist needs the same mapping, so it now walks the inventory
// one page per cron run: For Sale pages, then Draft, then around again
// (878 + 14 listings on 2026-10-26 ≈ 10 runs per full pass).
//
// Same rules as `commit=1` with no approvals: only an unambiguous exact match
// is written; ambiguous / conflict / sold / unresolved are left for the manual
// endpoint. One Discogs call per run. Kill switch: meta:relink_cron_mode = off.

const RELINK_CURSOR_KEY = 'meta:relink_cron_cursor';
const RELINK_LAST_RUN_KEY = 'meta:relink_cron_last_run';
const RELINK_MODE_KEY = 'meta:relink_cron_mode';
const RELINK_STATUSES: Array<'For Sale' | 'Draft'> = ['For Sale', 'Draft'];

export async function runRelinkCron(env: SyncAdminEnv, opts: { discogs429?: boolean } = {}): Promise<any> {
  if ((await env.SYNC_STATE.get(RELINK_MODE_KEY)) === 'off') return { skipped: 'off' };
  if (!env.DISCOGS_TOKEN) return { skipped: 'no DISCOGS_TOKEN' };
  if (opts.discogs429) {
    // The eBay pass just before this, in the same :03 slot, got a 429 from
    // Discogs: a page now would only burn the 6 × 20 s retries. Same page next run.
    const summary = { at: new Date().toISOString(), ok: true, skipped: 'discogs_429' };
    await env.SYNC_STATE.put(RELINK_LAST_RUN_KEY, JSON.stringify(summary));
    return summary;
  }
  let cur = { status: 'For Sale' as 'For Sale' | 'Draft', page: 1 };
  try {
    const raw = await env.SYNC_STATE.get(RELINK_CURSOR_KEY);
    if (raw) cur = { ...cur, ...JSON.parse(raw) };
  } catch { /* restart from the top */ }

  const at = new Date().toISOString();
  let summary: any;
  let next = cur;
  try {
    const r = await relinkPage(env, { page: cur.page, status: cur.status, commit: true });
    const i = RELINK_STATUSES.indexOf(cur.status);
    next = cur.page < (r.pages || 1)
      ? { status: cur.status, page: cur.page + 1 }
      : { status: RELINK_STATUSES[(i + 1) % RELINK_STATUSES.length], page: 1 };
    summary = { at, ok: true, status: cur.status, page: cur.page, pages: r.pages, counts: r.counts };
    if (r.discogs_no_quitada.length) {
      summary.discogs_no_quitada = r.discogs_no_quitada;
      // A running record, newest first, so the removals stay visible after the next page overwrites the summary.
      let log: any[] = [];
      try { log = JSON.parse((await env.SYNC_STATE.get(DISCOGS_NO_LOG_KEY)) || '[]'); } catch { log = []; }
      await env.SYNC_STATE.put(DISCOGS_NO_LOG_KEY, JSON.stringify([...r.discogs_no_quitada.map((x) => ({ at, ...x })), ...log].slice(0, 300)));
    }
  } catch (e: any) {
    // Same page next run (a 429 is the usual cause).
    summary = { at, ok: false, status: cur.status, page: cur.page, error: e?.message || String(e) };
  }
  await env.SYNC_STATE.put(RELINK_CURSOR_KEY, JSON.stringify(next));
  await env.SYNC_STATE.put(RELINK_LAST_RUN_KEY, JSON.stringify(summary));
  return summary;
}

async function shopifyPrefixSearch(env: SyncAdminEnv, q: string) {
  const query = `
    query skus($q: String!) {
      productVariants(first: 50, query: $q) {
        nodes { id sku inventoryQuantity product { title } }
      }
    }
  `;
  const res = await shopifyAdminGraphQL(env, query, { q });
  return ((res?.data?.productVariants?.nodes || []) as any[])
    .filter((n) => typeof n?.sku === 'string')
    .map((n) => ({ sku: n.sku as string, inventoryQuantity: typeof n.inventoryQuantity === 'number' ? n.inventoryQuantity : null, title: n.product?.title || '' }));
}
