// ── DISCOGS API CLIENT ───────────────────────────────────────────────
//
// Wraps the Discogs API v2.0 with the auth and rate-limit handling we need
// for Fase 3 (sync) and Fase 3.5 (auto-listing).
//
// Auth: Personal Access Token, passed as header `Authorization: Discogs token=XXX`.
// Token is read from env.DISCOGS_TOKEN (wrangler secret).
//
// Rate limit: 60 req/min authenticated. We don't enforce this client-side
// because the Worker's natural concurrency is low (one webhook at a time,
// one cron every 5 min). On 429 we sleep 60s and retry once.
//
// User-Agent: per Discogs ToS, must identify the application.

const DISCOGS_BASE = 'https://api.discogs.com';
const USER_AGENT = 'HouseOnlyWorker/1.0 +https://houseonly.store';

// ── FIXED-IP PROXY (2026-10-29) ─────────────────────────────────────
// Discogs counts its limit per source IP, and Cloudflare's egress IP is
// shared: our calls kept getting 429 with almost nothing of ours spent.
// With DISCOGS_PROXY_URL + DISCOGS_PROXY_KEY set, calls go through our own
// server (Hetzner discogs-proxy, Caddy → api.discogs.com) with its own IP.
// If the proxy can't be reached or answers 403/502/503/504, the call goes
// direct, as before. Set once per invocation from the entry points.
let proxy: { url: string; key: string } | null = null;

export function configureDiscogsProxy(env: { DISCOGS_PROXY_URL?: string; DISCOGS_PROXY_KEY?: string }): void {
  const url = (env.DISCOGS_PROXY_URL || '').replace(/\/+$/, '');
  proxy = url && env.DISCOGS_PROXY_KEY ? { url, key: env.DISCOGS_PROXY_KEY } : null;
}

const PROXY_DOWN = new Set([403, 502, 503, 504]);

async function fetchViaProxy(url: string, init: RequestInit, headers: Record<string, string>): Promise<Response> {
  if (proxy && url.startsWith(DISCOGS_BASE)) {
    try {
      const r = await fetch(proxy.url + url.slice(DISCOGS_BASE.length), { ...init, headers: { ...headers, 'X-Proxy-Key': proxy.key } });
      if (!PROXY_DOWN.has(r.status)) return r;
      console.warn(JSON.stringify({ tag: 'discogs_proxy_fallback', status: r.status }));
    } catch (e: any) {
      console.warn(JSON.stringify({ tag: 'discogs_proxy_fallback', error: String(e?.message || e).slice(0, 120) }));
    }
  }
  return fetch(url, { ...init, headers });
}

// ── TYPES ───────────────────────────────────────────────────────────

export type DiscogsCondition =
  | 'Mint (M)'
  | 'Near Mint (NM or M-)'
  | 'Very Good Plus (VG+)'
  | 'Very Good (VG)'
  | 'Good Plus (G+)'
  | 'Good (G)'
  | 'Fair (F)'
  | 'Poor (P)';

export type DiscogsSleeveCondition =
  | DiscogsCondition
  | 'Generic'
  | 'Not Graded'
  | 'No Cover';

export type DiscogsListingStatus = 'For Sale' | 'Draft';

export interface DiscogsListingInput {
  release_id: number;
  condition: DiscogsCondition;
  sleeve_condition?: DiscogsSleeveCondition;
  price: number;
  comments?: string;
  allow_offers?: boolean;
  status?: DiscogsListingStatus;
  external_id?: string;
  location?: string;
  weight?: number;
  format_quantity?: number;
}

export interface DiscogsListing {
  id: number;
  // Read side only: Discogs also returns 'Sold' (inventory ?status=Sold, seen
  // in prod 2026-10-22). Not part of DiscogsListingStatus, which is what we may
  // SET when creating or editing a listing.
  status: DiscogsListingStatus | 'Sold';
  price: { currency: string; value: number };
  release: {
    id: number;
    catalog_number: string;
    description: string;
  };
  external_id?: string;
  location?: string;
  // Media / sleeve grades as Discogs spells them ("Near Mint (NM or M-)").
  // eBay listings reuse them when the record is already linked (ebay.ts).
  condition?: string;
  sleeve_condition?: string;
  uri: string;
  // Read side, for the exact copy of a Sold listing (canales.ts).
  comments?: string;
  allow_offers?: boolean;
  weight?: number | string;
  format_quantity?: number | string;
  posted?: string;
}

export interface DiscogsOrderItem {
  id: number;
  release: {
    id: number;
    description: string;
  };
  price: { currency: string; value: number };
  // Note: external_id and location come back as part of the listing, not the
  // order item. We need to fetch the listing separately to get the SKU.
}

export interface DiscogsOrder {
  id: string;  // format: "1234567-1"
  status: string;  // "New Order", "Buyer contacted", "Payment Received", etc.
  created: string;  // ISO 8601
  items: DiscogsOrderItem[];
  // Present on the single-order endpoint (getOrder). Discogs returns the
  // shipping address as ONE free-text block (name/street/city-region-zip/
  // country + trailing "Phone:"/"Paypal address:" lines), NOT structured
  // fields — so we parse it (see parseDiscogsShippingAddress).
  shipping_address?: string;
  buyer?: {
    id?: number;
    username?: string;
    email?: string;
    resource_url?: string;
  };
}

/**
 * Structured buyer details parsed out of a Discogs order's free-text
 * shipping_address block. Fields map onto Shopify's MailingAddressInput.
 */
export interface ParsedShippingAddress {
  name: string;
  address1: string;
  address2: string;
  city: string;
  province: string;   // free-text region (Shopify has no matching free-text field; caller folds into address2)
  zip: string;
  country: string;    // full country NAME (caller maps to ISO countryCode)
  phone: string;
}

/**
 * Parse Discogs' concatenated shipping_address string into structured fields.
 *
 * Discogs only ever returns a single newline-delimited block, e.g.:
 *   "LUIS MANUEL FERNANDEZ ROCA\nrua finca Permuy, 1,3ºB\nNarón, a coruña, 15570\nSpain\n\nPhone: 629016695"
 * Layout (observed across ES/IT/US orders):
 *   line 0            = full name
 *   line 1..k-2       = street (address1, extra lines → address2)
 *   line k-1          = "City, Region, ZIP" (comma-separated; zip = the part with digits)
 *   line k            = Country
 *   trailing          = "Phone: ..." / "Paypal address: ..." (stripped)
 *
 * Best-effort: correct for the common EU "name/street/city,region,zip/country"
 * format. Unusual layouts may misfile a field; country + name + zip are the
 * most robust. Never throws — returns empty strings on missing pieces.
 */
export function parseDiscogsShippingAddress(raw?: string): ParsedShippingAddress {
  const out: ParsedShippingAddress = {
    name: '', address1: '', address2: '', city: '', province: '', zip: '', country: '', phone: '',
  };
  if (!raw) return out;

  const phoneMatch = raw.match(/Phone:\s*(.+)/i);
  if (phoneMatch) out.phone = phoneMatch[1].trim();

  const lines = raw.split('\n')
    .map(l => l.trim())
    .filter(l => l && !/^Phone:/i.test(l) && !/^Paypal address:/i.test(l));

  if (lines.length === 0) return out;

  out.name = lines[0];
  out.country = lines.length > 1 ? lines[lines.length - 1] : '';

  const cityLineIdx = lines.length - 2;
  const cityLine = cityLineIdx >= 1 ? lines[cityLineIdx] : '';

  const streetLines = lines.slice(1, Math.max(1, cityLineIdx));
  out.address1 = streetLines[0] || '';
  out.address2 = streetLines.slice(1).join(', ');

  if (cityLine) {
    const parts = cityLine.split(',').map(p => p.trim()).filter(Boolean);
    let zipIdx = -1;
    for (let i = parts.length - 1; i >= 0; i--) {
      if (/\d/.test(parts[i])) { zipIdx = i; break; }
    }
    if (zipIdx >= 0) { out.zip = parts[zipIdx]; parts.splice(zipIdx, 1); }
    out.city = parts[0] || '';
    out.province = parts.slice(1).join(', ');
  }
  return out;
}

export interface DiscogsApiError {
  message: string;
  status?: number;
}

// ── INTERNAL FETCH HELPER ───────────────────────────────────────────

// A 429 is not a dead end: Discogs' budget is a rolling 60-second window, and
// we measured it fluctuating (used 76, then 63 a minute later) while an
// external consumer saturated the account. Retrying ONCE was a coin flip — two
// shots every 15 minutes, then give up, which is why sales sat unsynced for
// hours. Keep trying across a couple of windows instead; a cron has ~15 min of
// wall clock and we are spending it on the one call that matters.
const DISCOGS_429_MAX_ATTEMPTS = 6;
// Shorter than the 60s window on purpose: the window slides, so probing every
// 20s catches the moment usage dips under the limit instead of waiting out a
// whole window each time.
const DISCOGS_429_BACKOFF_MS = 20_000;

async function discogsFetch(
  token: string,
  path: string,
  init?: RequestInit & { _attempt?: number },
): Promise<Response> {
  const url = path.startsWith('http') ? path : `${DISCOGS_BASE}${path}`;
  const headers: Record<string, string> = {
    'Authorization': `Discogs token=${token}`,
    'User-Agent': USER_AGENT,
    'Accept': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };

  const r = await fetchViaProxy(url, init || {}, headers);

  // Rate limited: wait and retry once
  const attempt = init?._attempt ?? 0;

  if (r.status === 429) {
    // ── 429 FORENSICS (2026-09-02) ────────────────────────────────
    // We were 429ing on every cron while making ~3 calls per 15 min — about
    // 0.2/min against a documented 60/min authenticated budget. That mismatch
    // is the whole question, and it lives in these headers:
    //
    //   x-discogs-ratelimit           the ceiling being applied to US.
    //                                 60 = our token is recognised and its
    //                                 budget really is exhausted (something
    //                                 else is spending it).
    //                                 25 = Discogs is treating us as ANONYMOUS
    //                                 and counting per source IP — i.e. the
    //                                 token isn't landing, and we're sharing a
    //                                 bucket with every other Worker on the
    //                                 same Cloudflare egress IP.
    //   x-discogs-ratelimit-used      how much of it is spent.
    //
    // token_len distinguishes "secret missing/empty" from "secret present but
    // rejected". NEVER log the token itself.
    console.warn(JSON.stringify({
      tag: 'discogs_429',
      path: path.split('?')[0],
      attempt: attempt + 1,
      of: DISCOGS_429_MAX_ATTEMPTS,
      limit: r.headers.get('x-discogs-ratelimit'),
      used: r.headers.get('x-discogs-ratelimit-used'),
      remaining: r.headers.get('x-discogs-ratelimit-remaining'),
      retry_after: r.headers.get('retry-after'),
      token_present: Boolean(token),
      token_len: (token || '').length,
    }));
  }

  if (r.status === 429 && attempt + 1 < DISCOGS_429_MAX_ATTEMPTS) {
    // Honour Retry-After when Discogs sends one; it has been null in practice,
    // so fall back to probing the sliding window.
    const retryAfter = parseInt(r.headers.get('retry-after') || '', 10);
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter * 1000
      : DISCOGS_429_BACKOFF_MS;
    await new Promise(resolve => setTimeout(resolve, waitMs));
    return discogsFetch(token, path, { ...init, _attempt: attempt + 1 });
  }

  return r;
}

// ── INVENTORY (used for bootstrap mapping) ──────────────────────────

export interface InventoryPage {
  pagination: {
    page: number;
    pages: number;
    per_page: number;
    items: number;
  };
  listings: DiscogsListing[];
}

/**
 * Fetch one page of the authenticated user's inventory.
 * Used by Fase 3C bootstrap to build the SKU → listing_id mapping in KV.
 *
 * @param token Discogs personal access token
 * @param username Discogs username (e.g. "houseonly")
 * @param page 1-indexed page number
 * @param status Optional filter: only listings with this status
 * @param opts sort (e.g. 'listed' + 'asc': new listings land on the last page);
 *             retry429 false = fail on the first 429 instead of waiting it out
 */
export async function getInventory(
  token: string,
  username: string,
  page = 1,
  status?: DiscogsListingStatus,
  opts: { sort?: string; sortOrder?: 'asc' | 'desc'; retry429?: boolean } = {},
): Promise<InventoryPage> {
  const params = new URLSearchParams({
    page: String(page),
    per_page: '100',
  });
  if (status) params.set('status', status);
  if (opts.sort) params.set('sort', opts.sort);
  if (opts.sortOrder) params.set('sort_order', opts.sortOrder);

  const r = await discogsFetch(
    token,
    `/users/${encodeURIComponent(username)}/inventory?${params}`,
    opts.retry429 === false ? { _attempt: DISCOGS_429_MAX_ATTEMPTS - 1 } : undefined,
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs getInventory failed: ${r.status} ${text.slice(0, 200)}`);
  }

  return await r.json() as InventoryPage;
}

// ── LISTING MANAGEMENT ──────────────────────────────────────────────

/**
 * Update a listing's status (e.g. mark For Sale → Draft when sold on Shopify).
 * Per Discogs API: POST /marketplace/listings/{listing_id} with the changed fields.
 *
 * @param token Discogs personal access token
 * @param listingId Numeric listing ID
 * @param status New status
 */
export async function updateListingStatus(
  token: string,
  listingId: number,
  status: DiscogsListingStatus,
): Promise<void> {
  const r = await discogsFetch(
    token,
    `/marketplace/listings/${listingId}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    },
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs updateListingStatus failed: ${r.status} ${text.slice(0, 200)}`);
  }
}

/**
 * Create a new marketplace listing.
 * Used by Fase 3.5 auto-listing flow when a new product is imported into Shopify.
 *
 * Discogs returns 201 with the new listing's resource_url; we parse the ID from there.
 *
 * @param token Discogs personal access token
 * @param input Listing fields
 * @returns The new listing's numeric ID
 */
export async function createListing(
  token: string,
  input: DiscogsListingInput,
): Promise<number> {
  const r = await discogsFetch(
    token,
    `/marketplace/listings`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs createListing failed: ${r.status} ${text.slice(0, 200)}`);
  }

  const data: any = await r.json();
  const resourceUrl: string = data?.resource_url || '';
  const match = resourceUrl.match(/\/listings\/(\d+)/);
  if (!match) {
    throw new Error(`Discogs createListing: no listing ID in response: ${resourceUrl}`);
  }
  return parseInt(match[1], 10);
}

/**
 * Permanently delete a listing.
 * Generally we prefer to mark Draft instead, but Fase 3.5 may need this
 * for rejected pendings.
 */
export async function deleteListing(
  token: string,
  listingId: number,
): Promise<void> {
  const r = await discogsFetch(
    token,
    `/marketplace/listings/${listingId}`,
    { method: 'DELETE' },
  );

  if (!r.ok && r.status !== 404) {
    const text = await r.text();
    throw new Error(`Discogs deleteListing failed: ${r.status} ${text.slice(0, 200)}`);
  }
}

// ── ORDERS (polling for Fase 3E) ────────────────────────────────────

export interface OrdersPage {
  pagination: {
    page: number;
    pages: number;
    per_page: number;
    items: number;
  };
  orders: DiscogsOrder[];
}

/**
 * Fetch orders, paginated and filterable by status and creation timestamp.
 * Used by Fase 3E scheduled handler to detect new sales.
 *
 * @param token Discogs personal access token
 * @param opts Filter options
 */
export async function getOrders(
  token: string,
  opts: {
    status?: string;  // e.g. "New Order"
    createdAfter?: string;  // ISO 8601
    sort?: 'id' | 'created' | 'modified';
    sortOrder?: 'asc' | 'desc';
    page?: number;
  } = {},
): Promise<OrdersPage> {
  const params = new URLSearchParams({
    page: String(opts.page || 1),
    per_page: '50',
    sort: opts.sort || 'created',
    sort_order: opts.sortOrder || 'asc',
  });
  if (opts.status) params.set('status', opts.status);
  if (opts.createdAfter) params.set('created_after', opts.createdAfter);

  const r = await discogsFetch(
    token,
    `/marketplace/orders?${params}`,
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs getOrders failed: ${r.status} ${text.slice(0, 200)}`);
  }

  return await r.json() as OrdersPage;
}

/**
 * Fetch one order's full details, including line items with release info.
 * The items in /marketplace/orders are summarised; this endpoint returns more.
 */
export async function getOrder(
  token: string,
  orderId: string,
): Promise<DiscogsOrder> {
  const r = await discogsFetch(
    token,
    `/marketplace/orders/${encodeURIComponent(orderId)}`,
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs getOrder failed: ${r.status} ${text.slice(0, 200)}`);
  }

  return await r.json() as DiscogsOrder;
}

/**
 * Get one listing's full details. Useful when an order item only gives us
 * the listing ID and we need external_id (SKU) for Shopify sync.
 */
export async function getListing(
  token: string,
  listingId: number,
): Promise<DiscogsListing> {
  const r = await discogsFetch(
    token,
    `/marketplace/listings/${listingId}`,
  );

  if (!r.ok) {
    const text = await r.text();
    throw new Error(`Discogs getListing failed: ${r.status} ${text.slice(0, 200)}`);
  }

  return await r.json() as DiscogsListing;
}

// ── RELEASE SEARCH / MATCHING (Fase 3.5B) ───────────────────────────
//
// Real-time port of the Fase 1+2 batch matcher (backfill_discogs_ids.py),
// which achieved a ~95.5% match rate over 334 products. Given a new
// Shopify product, find the best Discogs release_id and classify how
// confident we are in the match.
//
// Confidence is derived from the MATCH METHOD, not a fuzzy score — this
// mirrors the batch script exactly:
//   barcode hit            → HIGH   (unique identifier, near-certain)
//   catno + label hit      → MEDIUM (reliable, but may have variants)
//   catno alone hit        → MEDIUM (catnos are fairly unique)
//   artist + title hit     → LOW    (last resort; many false positives)
//   nothing                → NOT_FOUND
//
// Per the batch-script learning: searching by LABEL alongside catno is
// more reliable than artist+catno, because Shopify Tags carry clean
// `label:X` values whereas Vendor (artist) is noisier.
//
// Endpoint: GET /database/search with params barcode|catno|artist|
// release_title, type=release, per_page=10.

export type MatchConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'NOT_FOUND';

export type MatchMethod =
  | 'barcode'
  | 'catno+label'
  | 'catno'
  | 'artist+title'
  | 'none';

export interface ReleaseCandidate {
  release_id: number;
  title: string;       // Discogs "Artist - Title" style string
  catno: string;
  year?: number;
  thumb?: string;      // small cover image, handy for the review dashboard
  resource_url?: string;
}

export interface MatchResult {
  confidence: MatchConfidence;
  match_method: MatchMethod;
  release_id: number | null;     // auto-selected ONLY when exactly 1 candidate; null otherwise
  candidate_count: number;       // how many candidates the winning method returned
  ambiguous: boolean;            // true when >1 candidate — the dashboard must show a picker
  candidates: ReleaseCandidate[]; // up to 10, for manual review / picker
  tried: MatchMethod[];          // which methods were attempted, in order
}

export interface MatchInput {
  barcode?: string;   // EAN/UPC if present
  catno?: string;     // catalogue number (often == SKU)
  label?: string;     // clean label name, e.g. from Shopify tag `label:X`
  artist?: string;    // Shopify Vendor
  title?: string;     // Shopify product title
}

interface DiscogsSearchResponse {
  pagination?: { items: number; pages: number };
  results?: Array<{
    id: number;
    title?: string;
    catno?: string;
    year?: string | number;
    thumb?: string;
    cover_image?: string;
    resource_url?: string;
    format?: string[];
  }>;
}

/**
 * Run one /database/search query and return normalized candidates.
 * Always type=release. Returns [] on no hits or any non-2xx (caller decides
 * how to treat — a failed query just means "this method found nothing").
 */
async function runSearch(
  token: string,
  params: Record<string, string>,
): Promise<ReleaseCandidate[]> {
  const qs = new URLSearchParams({
    ...params,
    type: 'release',
    per_page: '10',
  });
  const r = await discogsFetch(token, `/database/search?${qs}`);
  if (!r.ok) return [];

  const data = await r.json() as DiscogsSearchResponse;
  const results = data.results || [];
  return results.map(res => ({
    release_id: res.id,
    title: res.title || '',
    catno: res.catno || '',
    year: res.year ? parseInt(String(res.year), 10) || undefined : undefined,
    thumb: res.thumb || res.cover_image || undefined,
    resource_url: res.resource_url || undefined,
  })).filter(c => Number.isFinite(c.release_id) && c.release_id > 0);
}

/**
 * Find the best Discogs release for a Shopify product, with a confidence tier.
 *
 * Cascade (stops at first method that yields ≥1 candidate):
 *   1. barcode        → HIGH
 *   2. catno + label  → MEDIUM
 *   3. catno          → MEDIUM
 *   4. artist + title → LOW
 *
 * The chosen release_id is always the FIRST candidate of the winning method
 * (same as the batch script). All candidates are returned so the review
 * dashboard (Fase 3.5C) can show alternatives for MED/LOW matches.
 *
 * @param token Discogs personal access token
 * @param input Product identifiers
 */
export async function searchRelease(
  token: string,
  input: MatchInput,
): Promise<MatchResult> {
  const tried: MatchMethod[] = [];
  const barcode = (input.barcode || '').trim();
  const catno   = (input.catno || '').trim();
  const label   = (input.label || '').trim();
  const artist  = (input.artist || '').trim();
  const title   = (input.title || '').trim();

  const make = (
    confidence: MatchConfidence,
    method: MatchMethod,
    candidates: ReleaseCandidate[],
  ): MatchResult => ({
    confidence,
    match_method: method,
    // Only auto-select a release when there's exactly ONE candidate. With
    // multiple candidates (e.g. a generic catno like "CS001" shared by many
    // unrelated releases), we MUST NOT guess — null the release_id and let
    // the review dashboard present the candidates as a picker. This prevents
    // the matcher from confidently returning a wrong release.
    release_id: candidates.length === 1 ? candidates[0].release_id : null,
    candidate_count: candidates.length,
    ambiguous: candidates.length > 1,
    candidates,
    tried,
  });

  // 1. Barcode → HIGH
  if (barcode) {
    tried.push('barcode');
    const hits = await runSearch(token, { barcode });
    if (hits.length) return make('HIGH', 'barcode', hits);
  }

  // 2. catno + label → MEDIUM
  if (catno && label) {
    tried.push('catno+label');
    const hits = await runSearch(token, { catno, label });
    if (hits.length) return make('MEDIUM', 'catno+label', hits);
  }

  // 3. catno alone → LOW
  //    Downgraded from MEDIUM after the CS001 finding (May 2026): a generic
  //    catalog number with no label constraint frequently returns many
  //    unrelated releases (10 candidates for "CS001", all different records).
  //    This tier is a weak signal — treat as LOW and rely on the candidate
  //    picker for human disambiguation. Never auto-list from here.
  if (catno) {
    tried.push('catno');
    const hits = await runSearch(token, { catno });
    if (hits.length) return make('LOW', 'catno', hits);
  }

  // 4. artist + title → LOW
  if (artist && title) {
    tried.push('artist+title');
    const hits = await runSearch(token, { artist, release_title: title });
    if (hits.length) return make('LOW', 'artist+title', hits);
  }

  // Nothing matched
  return make('NOT_FOUND', 'none', []);
}
