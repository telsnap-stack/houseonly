// ── SHOPIFY ADMIN API CLIENT ─────────────────────────────────────────
//
// OAuth 2 client credentials grant + token caching, plus the GraphQL
// helpers used across the Worker.
//
// Originally inlined in src/index.ts; extracted to a module for reuse
// between the backorder flow (existing) and the new Fase 3 sync flows.
//
// Token flow:
//   1. POST to /admin/oauth/access_token with grant_type=client_credentials
//   2. Cache the access_token in WISHLIST KV under `shopify_admin_token`
//      (we reuse the existing namespace; no need for a new one)
//   3. On any 401 from a subsequent Admin API call, evict and refresh once
//
// Note on the 2026-04 idempotency directive:
//   As of API version 2026-04, several inventory mutations REQUIRE an
//   `@idempotent(key: $idempotencyKey)` directive in the GraphQL query.
//   Callers of decrementInventoryBySku() must pass a stable key per logical
//   operation (typically the source order ID, e.g. Discogs order ID).

const SHOPIFY_DOMAIN = 'house-only-2.myshopify.com';
const SHOPIFY_API_VERSION = '2026-04';

const TOKEN_KV_KEY = 'shopify_admin_token';
const TOKEN_TTL_MS = 23 * 60 * 60 * 1000;  // refresh after 23h to stay clear of any 24h expiry
const TOKEN_REFRESH_THRESHOLD_MS = 60 * 60 * 1000;  // refresh if <1h until expiry

// ── TYPES ───────────────────────────────────────────────────────────

interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * Subset of Env that this module needs. Keeping it narrow makes the module
 * easier to test in isolation — callers only need to pass what's used.
 */
export interface ShopifyAdminEnv {
  WISHLIST: KVNamespace;
  SHOPIFY_ADMIN_CLIENT_ID: string;
  SHOPIFY_ADMIN_CLIENT_SECRET: string;
}

// ── TOKEN MANAGEMENT ────────────────────────────────────────────────

async function fetchFreshAdminToken(env: ShopifyAdminEnv): Promise<string> {
  if (!env.SHOPIFY_ADMIN_CLIENT_ID || !env.SHOPIFY_ADMIN_CLIENT_SECRET) {
    throw new Error('Shopify admin credentials not configured');
  }
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: env.SHOPIFY_ADMIN_CLIENT_ID,
    client_secret: env.SHOPIFY_ADMIN_CLIENT_SECRET,
  });
  const r = await fetch(`https://${SHOPIFY_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!r.ok) {
    const text = await r.text();
    // Shopify answers this endpoint with a full HTML error PAGE, not JSON. Left
    // raw it buried ~8KB of markup in every audit record and log line, which is
    // how a dead app went unnoticed for four days (2026-09-03 → 09-07): the real
    // message, "Oauth error application_cannot_be_found", was invisible in the
    // noise. Pull out the sentence that matters and throw that.
    const plain = text
      // Drop <style>/<script> BODIES first — tag-stripping alone leaves their
      // contents behind, which dragged a wall of CSS into the message.
      .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const oauth = plain.match(/Oauth error [^.]*/i);
    const detail = (oauth ? oauth[0] : plain).slice(0, 200);
    // Name the cause plainly: these credentials are the Custom App's, and when
    // they stop working EVERY Shopify call fails, so callers surface it as a
    // credentials problem rather than as whatever they happened to be doing.
    throw new Error(`Shopify admin credentials rejected (${r.status}): ${detail}`);
  }
  const data: any = await r.json();
  const token = data?.access_token;
  if (!token) {
    throw new Error(`Shopify token response missing access_token: ${JSON.stringify(data)}`);
  }
  const cached: CachedToken = { token, expiresAt: Date.now() + TOKEN_TTL_MS };
  await env.WISHLIST.put(TOKEN_KV_KEY, JSON.stringify(cached));
  return token;
}

export async function getShopifyAdminToken(
  env: ShopifyAdminEnv,
  force = false,
): Promise<string> {
  if (!force) {
    const raw = await env.WISHLIST.get(TOKEN_KV_KEY);
    if (raw) {
      try {
        const cached: CachedToken = JSON.parse(raw);
        const msUntilExpiry = cached.expiresAt - Date.now();
        if (msUntilExpiry > TOKEN_REFRESH_THRESHOLD_MS && cached.token) {
          return cached.token;
        }
      } catch { /* fall through to refresh */ }
    }
  }
  return await fetchFreshAdminToken(env);
}

// ── GRAPHQL CLIENT ──────────────────────────────────────────────────

/**
 * Execute a GraphQL query against Shopify Admin API.
 * Automatically refreshes the token on 401 and retries once.
 *
 * @param env  Worker env (needs WISHLIST KV + admin credentials)
 * @param query  GraphQL query string
 * @param variables  GraphQL variables
 * @returns The full JSON response (caller checks `data.errors`, `data.data.X.userErrors`, etc.)
 */
export async function shopifyAdminGraphQL(
  env: ShopifyAdminEnv,
  query: string,
  variables?: any,
): Promise<any> {
  const post = (token: string) => fetch(
    `https://${SHOPIFY_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token,
      },
      body: JSON.stringify({ query, variables: variables || {} }),
    },
  );

  let r = await post(await getShopifyAdminToken(env));

  // Token caducado o revocado: HTTP 401. Uno nuevo y se reintenta, una vez.
  if (r.status === 401) r = await post(await getShopifyAdminToken(env, true));

  if (!r.ok) {
    const text = await r.text();
    throw Object.assign(new Error(`Shopify Admin API ${r.status}: ${text}`),
      { status: r.status, retryAfter: r.headers.get('Retry-After') });
  }

  const json: any = await r.json();

  // Scope que falta en el TOKEN, no en la app: un token de client credentials
  // lleva los scopes del momento en que se emitio y dura 24 h (23 h en KV).
  // Tras publicar una version de la app con un scope nuevo, el token guardado
  // sigue sin el y Shopify contesta HTTP 200 con "Access denied ... access
  // scope" en `errors`, asi que la rama del 401 no lo ve (2026-10-10,
  // read_legal_policies). Se pide uno nuevo y se reintenta, una vez, con ESE
  // token —sin releer KV, que no garantiza leer lo que se acaba de escribir—.
  // Como mucho una renovacion por esto cada 5 min: si el scope falta de verdad
  // en la app, cada llamada no puede costar una peticion de token.
  if (esScopeDenegado(json) && !(await env.WISHLIST.get(SCOPE_RETRY_KV_KEY))) {
    await env.WISHLIST.put(SCOPE_RETRY_KV_KEY, '1', { expirationTtl: 300 });
    const fresh = await getShopifyAdminToken(env, true);
    const r2 = await post(fresh);
    if (r2.ok) return await r2.json();
  }

  return json;
}

const SCOPE_RETRY_KV_KEY = 'shopify_admin_token_scope_retry';

/** ¿La respuesta trae un "Access denied ... access scope" de Shopify? */
export function esScopeDenegado(json: any): boolean {
  return Array.isArray(json?.errors) && json.errors.some((e: any) =>
    /access denied/i.test(String(e?.message || '')) && /access scope|required access/i.test(String(e?.message || '')),
  );
}

// ── INVENTORY LOOKUP ────────────────────────────────────────────────

export interface VariantInventoryInfo {
  variantId: string;        // gid://shopify/ProductVariant/...
  inventoryItemId: string;  // gid://shopify/InventoryItem/...
  productId: string;        // gid://shopify/Product/...
  sku: string;
  title?: string;           // product title + variant title (if not "Default Title")
  via?: 'catno_qualifier';  // set only when findVariantByQualifiedCatno resolved it
}

/**
 * Find a Shopify ProductVariant by SKU and return the gids needed for
 * inventory mutations. Returns null if no variant matches.
 *
 * Uses productVariants(query: "sku:XXX") which is indexed and fast.
 */
export async function findVariantBySku(
  env: ShopifyAdminEnv,
  sku: string,
): Promise<VariantInventoryInfo | null> {
  // Escape quotes in SKU for the query string. Shopify search syntax uses
  // double quotes around the value; backslash escapes them.
  const escapedSku = sku.replace(/"/g, '\\"');

  const query = `
    query findVariantBySku($q: String!) {
      productVariants(first: 5, query: $q) {
        edges {
          node {
            id
            sku
            title
            inventoryItem { id }
            product { id title }
          }
        }
      }
    }
  `;

  const result = await shopifyAdminGraphQL(env, query, { q: `sku:"${escapedSku}"` });
  const edges = result?.data?.productVariants?.edges || [];

  // Exact match (Shopify search is loose by default). Case is the one thing we
  // forgive: a Discogs catno cached as "satltd008" never matched the Shopify
  // SKU SATLTD008 and dropped a record from order 147628-C-30 (2026-09-20).
  // An exact-case hit wins; otherwise accept a case-insensitive match only if
  // it is the ONLY one, so two SKUs differing just by case resolve to nothing
  // rather than to the wrong record.
  const upper = sku.toUpperCase();
  const caseless = edges.filter((e: any) =>
    typeof e?.node?.sku === 'string' && e.node.sku.toUpperCase() === upper);
  const exact = caseless.find((e: any) => e.node.sku === sku)
    || (caseless.length === 1 ? caseless[0] : null);
  if (!exact) return null;

  return {
    variantId: exact.node.id,
    inventoryItemId: exact.node.inventoryItem?.id,
    productId: exact.node.product?.id,
    sku: exact.node.sku,
    title: [exact.node.product?.title, exact.node.title]
      .filter((t: any) => t && t !== 'Default Title').join(' '),
  };
}

/**
 * Strip a SKU down to its alphanumerics: "TEMPA 131" -> "TEMPA131",
 * "[QR]V.205.DTON.26" -> "QRV205DTON26". Case is preserved on purpose — a shop
 * with lowercase SKUs would otherwise stop matching.
 */
function normalizeSku(sku: string): string {
  return sku.replace(/[^a-zA-Z0-9]/g, '');
}

/**
 * Find a variant by SKU, retrying once with punctuation and whitespace removed.
 *
 * Discogs catalogue numbers carry separators that Shopify SKUs don't, and when
 * a listing has no external_id we fall back to the raw catno — so the two never
 * meet. It stalled two sales in two days: "[QR]V.205.DTON.26" vs QRV205DTON26
 * (2026-09-07) and "TEMPA 131" vs TEMPA131 (2026-09-08). Each needed a hand-
 * written KV mapping to unstick.
 *
 * This is NOT fuzzy matching. It strips separators from OUR string and asks for
 * that exact SKU; findVariantBySku still requires a character-for-character
 * match on the result, so a near-miss resolves to nothing rather than to the
 * wrong record. Nothing is inferred from Discogs metadata.
 */
export async function findVariantBySkuLoose(
  env: ShopifyAdminEnv,
  sku: string,
): Promise<VariantInventoryInfo | null> {
  const exact = await findVariantBySku(env, sku);
  if (exact?.variantId) return exact;

  const normalized = normalizeSku(sku);
  // Nothing to gain if the SKU had no separators to begin with.
  if (normalized && normalized !== sku) {
    const loose = await findVariantBySku(env, normalized);
    if (loose?.variantId) return loose;
  }

  return await findVariantByQualifiedCatno(env, sku);
}

/**
 * Discogs splits colour/edition pressings into separate releases and writes the
 * edition into the catalogue number itself: the red repress of SJU12R24 is
 * catno "SJU12R24 (RED)", while Shopify has one product, SKU SJU12R24, titled
 * "Afro Gente (Red Vinyl Repress)". Stripping separators gives SJU12R24RED and
 * still misses, so order 147628-C-51 (2026-10-22) never resolved.
 *
 * The qualifier is dropped only when OUR Shopify data confirms it: every word
 * of "(RED)" must appear in the product/variant title of the base SKU. If the
 * shop only has the black SJU12R24, a sale of the red listing resolves to
 * nothing (manual) instead of decrementing the wrong record.
 */
async function findVariantByQualifiedCatno(
  env: ShopifyAdminEnv,
  sku: string,
): Promise<VariantInventoryInfo | null> {
  const m = /^(.*\S)\s*\(([^()]+)\)\s*$/.exec(sku);
  if (!m) return null;
  const [, base, qualifier] = m;
  const words = qualifier.toUpperCase().split(/[^A-Z0-9]+/).filter(w => w.length >= 2);
  if (!words.length) return null;

  const hit = (await findVariantBySku(env, base.trim()))
    || (normalizeSku(base) !== base.trim() ? await findVariantBySku(env, normalizeSku(base)) : null);
  if (!hit?.variantId) return null;

  const titleWords = new Set((hit.title || '').toUpperCase().split(/[^A-Z0-9]+/));
  return words.every(w => titleWords.has(w)) ? { ...hit, via: 'catno_qualifier' } : null;
}

/**
 * Current Shopify stock per variant, for the oversell guard. Returns
 * variantId → available quantity, or null when the variant does not track
 * inventory (nothing to guard) or no longer exists. Throws on API failure so
 * the caller can treat it as transient rather than as "in stock".
 */
export async function getVariantsStock(
  env: ShopifyAdminEnv,
  variantIds: string[],
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const ids = [...new Set(variantIds)];
  if (ids.length === 0) return out;

  const query = `
    query stock($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on ProductVariant { id sku inventoryQuantity inventoryItem { tracked } }
      }
    }
  `;
  const result = await shopifyAdminGraphQL(env, query, { ids });
  if (result?.errors?.length) {
    throw new Error(`Shopify stock query failed: ${JSON.stringify(result.errors).slice(0, 200)}`);
  }
  const nodes: any[] = result?.data?.nodes || [];
  for (const id of ids) {
    const n = nodes.find((x) => x?.id === id);
    if (!n || n.inventoryItem?.tracked === false || typeof n.inventoryQuantity !== 'number') {
      out.set(id, null);
    } else {
      out.set(id, n.inventoryQuantity);
    }
  }
  return out;
}

/**
 * Look up many SKUs in one call. Returns every variant Shopify's search
 * returned, WITHOUT filtering — callers decide what counts as a match (exact,
 * case-insensitive, separator-stripped). Used by the relink pass so a page of
 * 100 Discogs listings costs a handful of Shopify calls, not 100.
 */
export async function searchVariantsBySkus(
  env: ShopifyAdminEnv,
  skus: string[],
): Promise<Array<{ id: string; sku: string; inventoryQuantity: number | null; title: string; status: string }>> {
  const uniq = [...new Set(skus.map((s) => s.trim()).filter(Boolean))];
  const out: Array<{ id: string; sku: string; inventoryQuantity: number | null; title: string; status: string }> = [];
  const query = `
    query skus($q: String!) {
      productVariants(first: 250, query: $q) {
        nodes { id sku inventoryQuantity product { title status } }
      }
    }
  `;
  // Shopify caps search query length; 40 terms per call stays well inside it.
  for (let i = 0; i < uniq.length; i += 40) {
    const q = uniq.slice(i, i + 40)
      .map((s) => `sku:"${s.replace(/"/g, '\\"')}"`)
      .join(' OR ');
    const result = await shopifyAdminGraphQL(env, query, { q });
    for (const n of result?.data?.productVariants?.nodes || []) {
      if (typeof n?.sku !== 'string') continue;
      out.push({
        id: n.id,
        sku: n.sku,
        inventoryQuantity: typeof n.inventoryQuantity === 'number' ? n.inventoryQuantity : null,
        title: n.product?.title || '',
        status: n.product?.status || '',
      });
    }
  }
  return out;
}

// ── LOCATION LOOKUP ─────────────────────────────────────────────────

/**
 * Fetch the primary location ID. houseonly.store has a single warehouse
 * (Fuente del Fresno, Madrid), so we cache the first active location.
 */
export async function getPrimaryLocationId(env: ShopifyAdminEnv): Promise<string> {
  const query = `
    query {
      locations(first: 1, includeInactive: false) {
        edges { node { id name } }
      }
    }
  `;
  const result = await shopifyAdminGraphQL(env, query);
  const id = result?.data?.locations?.edges?.[0]?.node?.id;
  if (!id) throw new Error('No active Shopify location found');
  return id;
}

// ── INVENTORY MUTATION ──────────────────────────────────────────────

export interface InventoryAdjustment {
  inventoryItemId: string;  // gid://shopify/InventoryItem/...
  locationId: string;       // gid://shopify/Location/...
  delta: number;            // negative to decrement
}

/**
 * Adjust inventory quantities by deltas at specific locations.
 *
 * Uses Shopify 2026-04 API which requires an idempotency key. Caller MUST
 * provide a stable key per logical operation (e.g. the Discogs order ID).
 * Re-running with the same key is a no-op, which is exactly what we want
 * when the cron polling retries an order that's already been processed.
 *
 * @param env  Worker env
 * @param adjustments  List of changes
 * @param idempotencyKey  Stable per-operation key (e.g. discogs_order:1234567)
 * @param reason  Shopify reason code (default: "correction")
 * @param referenceDocumentUri  Optional audit trail URI
 */
export async function adjustInventory(
  env: ShopifyAdminEnv,
  adjustments: InventoryAdjustment[],
  idempotencyKey: string,
  reason = 'correction',
  referenceDocumentUri?: string,
): Promise<{ ok: true; groupId?: string } | { ok: false; userErrors: any[] }> {
  if (adjustments.length === 0) {
    return { ok: true };
  }

  const mutation = `
    mutation adjustInventory(
      $input: InventoryAdjustQuantitiesInput!
      $idempotencyKey: String!
    ) {
      inventoryAdjustQuantities(input: $input) @idempotent(key: $idempotencyKey) {
        userErrors { field message code }
        inventoryAdjustmentGroup {
          id
          createdAt
          reason
          changes { name delta }
        }
      }
    }
  `;

  const variables = {
    input: {
      reason,
      name: 'available',
      ...(referenceDocumentUri ? { referenceDocumentUri } : {}),
      changes: adjustments.map(a => ({
        delta: a.delta,
        inventoryItemId: a.inventoryItemId,
        locationId: a.locationId,
        // Must be present per the 2026-04 validator. `null` skips the
        // compare-and-swap check — correct here because the Discogs sync is
        // the source of truth for this decrement (no concurrent-update guard needed).
        changeFromQuantity: null,
      })),
    },
    idempotencyKey,
  };

  const result = await shopifyAdminGraphQL(env, mutation, variables);

  // Top-level GraphQL errors leave `data` null. These must NOT be treated as
  // success — this was the root cause of silent inventory drift: a rejected
  // mutation (e.g. INVALID_AVAILABLE_DOCUMENT) surfaced here, `payload` was
  // undefined, `userErrors` defaulted to [], and the function returned ok:true.
  if (result?.errors?.length) {
    return { ok: false, userErrors: result.errors };
  }

  const payload = result?.data?.inventoryAdjustQuantities;
  const userErrors = payload?.userErrors || [];

  if (userErrors.length > 0) {
    return { ok: false, userErrors };
  }

  // Require positive proof the adjustment actually applied. Without this a null
  // payload silently returned ok:true. If no adjustment group came back, the
  // change did not happen — report failure so the audit shows the truth.
  if (!payload?.inventoryAdjustmentGroup?.id) {
    return {
      ok: false,
      userErrors: [{
        message: 'inventoryAdjustQuantities returned no inventoryAdjustmentGroup',
        raw: result,
      }],
    };
  }

  return {
    ok: true,
    groupId: payload.inventoryAdjustmentGroup.id,
  };
}

// ── WEBHOOK HMAC VALIDATION ─────────────────────────────────────────
//
// Shopify signs every webhook with HMAC-SHA256 using the app's CLIENT
// SECRET (the same SHOPIFY_ADMIN_CLIENT_SECRET we already have for OAuth).
// The signature is sent in the `X-Shopify-Hmac-SHA256` header as base64.
//
// CRITICAL: must be computed on the raw request body (bytes, not parsed
// JSON). In our handler we read the body once as text and pass it here
// AND to JSON.parse() — that ordering preserves the raw bytes.

/**
 * Verify that a webhook request was sent by Shopify.
 *
 * @param rawBody   The raw request body as a string (UTF-8)
 * @param hmacHeader The value of the X-Shopify-Hmac-SHA256 header
 * @param secret    The app's client secret
 * @returns true if the HMAC matches, false otherwise
 */
export async function validateShopifyWebhookHmac(
  rawBody: string,
  hmacHeader: string | null,
  secret: string,
): Promise<boolean> {
  if (!hmacHeader || !secret) return false;

  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const bodyData = encoder.encode(rawBody);

  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  } catch {
    return false;
  }

  const signature = await crypto.subtle.sign('HMAC', key, bodyData);

  // Base64-encode the signature
  const signatureBytes = new Uint8Array(signature);
  let binary = '';
  for (let i = 0; i < signatureBytes.byteLength; i++) {
    binary += String.fromCharCode(signatureBytes[i]);
  }
  const computed = btoa(binary);

  // Constant-time comparison
  return constantTimeEqual(computed, hmacHeader);
}

/**
 * Length-independent constant-time string comparison.
 *
 * We use this for HMAC comparison so an attacker cannot use timing
 * differences to learn anything about the expected value. Standard
 * `===` short-circuits on first difference, which is a timing oracle.
 */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ── WEBHOOK REGISTRATION ────────────────────────────────────────────

export interface WebhookRegistrationResult {
  ok: boolean;
  webhookId?: string;
  topic?: string;
  uri?: string;
  userErrors?: any[];
  error?: string;
}

/**
 * Register a webhook subscription via the GraphQL Admin API.
 * Idempotent-ish: if a subscription with the same topic + uri already
 * exists, Shopify returns a userError (we treat it as success).
 *
 * @param env  Worker env
 * @param topic  Shopify webhook topic (e.g. "ORDERS_CREATE")
 * @param uri    Full HTTPS URL where webhooks should be delivered
 */
export async function registerShopifyWebhook(
  env: ShopifyAdminEnv,
  topic: string,
  uri: string,
): Promise<WebhookRegistrationResult> {
  const mutation = `
    mutation webhookSubscriptionCreate(
      $topic: WebhookSubscriptionTopic!
      $webhookSubscription: WebhookSubscriptionInput!
    ) {
      webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
        webhookSubscription {
          id
          topic
          uri
        }
        userErrors { field message }
      }
    }
  `;

  const variables = {
    topic,
    webhookSubscription: { uri, format: 'JSON' },
  };

  try {
    const result = await shopifyAdminGraphQL(env, mutation, variables);
    const payload = result?.data?.webhookSubscriptionCreate;
    const userErrors = payload?.userErrors || [];
    const webhook = payload?.webhookSubscription;

    if (webhook?.id) {
      return {
        ok: true,
        webhookId: webhook.id,
        topic: webhook.topic,
        uri: webhook.uri,
      };
    }

    return { ok: false, userErrors };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * List existing webhook subscriptions for the app, used by callers that
 * want to check whether a webhook is already registered before creating
 * one (avoids spurious "already exists" userErrors).
 */
export async function listShopifyWebhooks(
  env: ShopifyAdminEnv,
): Promise<Array<{ id: string; topic: string; uri: string }>> {
  const query = `
    query {
      webhookSubscriptions(first: 50) {
        edges {
          node {
            id
            topic
            endpoint {
              __typename
              ... on WebhookHttpEndpoint { callbackUrl }
            }
          }
        }
      }
    }
  `;
  const result = await shopifyAdminGraphQL(env, query);
  const edges = result?.data?.webhookSubscriptions?.edges || [];
  return edges.map((e: any) => ({
    id: e.node.id,
    topic: e.node.topic,
    uri: e.node.endpoint?.callbackUrl || '',
  }));
}

// ── DISCOGS ORDER → SHOPIFY ORDER (Fase 3G) ─────────────────────────
//
// Creates a real, PAID Shopify order for a Discogs marketplace sale so the
// sale is captured in Shopify for Spanish fiscal invoicing (Shoptopus reads
// completed Shopify orders to produce the factura).
//
// Design decisions (confirmed with Eduardo):
//   - Line prices = each variant's CURRENT SHOPIFY PRICE (not the Discogs
//     total). We pass variantId with no price override, so Shopify uses the
//     product's own price. Rationale: the factura must reflect the record's
//     actual selling price in the shop, independent of PayPal/Discogs fees
//     and shipping that the buyer paid on Discogs.
//   - taxExempt: true → NO VAT on these orders (per fiscal instruction).
//     This overrides each product's own `taxable:true` flag at order level.
//   - Real buyer: name/address/email parsed from the Discogs order and set
//     as the Shopify shippingAddress + email so the factura names the buyer.
//   - draftOrderComplete(paymentPending:false) → order is marked PAID and
//     converts to a real order. Completing the draft performs the SINGLE
//     inventory decrement — so the caller must NOT also call adjustInventory.
//   - Tagged `source:discogs`; Discogs order id in note + custom attribute
//     for traceability.

export interface DiscogsBuyer {
  name: string;
  email?: string;
  address1: string;
  address2?: string;
  city: string;
  province?: string;
  zip: string;
  country: string;
  // ISO 3166-1 alpha-2, when the marketplace already gives one (eBay does).
  // Wins over `country`, which Discogs only gives as a free-text name.
  countryCode?: string;
  phone?: string;
}

/**
 * Which marketplace a paid Shopify order comes from. Discogs is the default
 * and its values are the ones the order always carried; eBay (src/lib/ebay.ts)
 * uses the same path so its sales are invoiced the same way.
 */
export interface MarketplaceOrderChannel {
  tag: string;            // order tag, e.g. 'source:discogs'
  sourceName: string;     // Shopify order sourceName
  label: string;          // human name for the order note
  attributeKey: string;   // custom attribute holding the marketplace order id
}
export const DISCOGS_ORDER_CHANNEL: MarketplaceOrderChannel = {
  tag: 'source:discogs', sourceName: 'discogs', label: 'Discogs', attributeKey: 'discogs_order_id',
};
export const EBAY_ORDER_CHANNEL: MarketplaceOrderChannel = {
  tag: 'source:ebay', sourceName: 'ebay', label: 'eBay', attributeKey: 'ebay_order_id',
};

export interface DiscogsOrderLine {
  variantId: string;   // gid://shopify/ProductVariant/...
  quantity: number;
}

export interface CreateDiscogsOrderResult {
  ok: boolean;
  draftOrderId?: string;
  orderId?: string;       // gid://shopify/Order/... after completion
  orderName?: string;     // e.g. "#1007"
  error?: string;
  userErrors?: any[];
}

/**
 * Create a paid Shopify order for a Discogs sale.
 *
 * @param env         Worker env
 * @param discogsOrderId  e.g. "147628-8" (for tags/note/traceability)
 * @param lines       Line items (variantId + quantity)
 * @param buyer       Parsed buyer details from the Discogs order
 * @param channel     Marketplace the sale comes from (default Discogs; eBay
 *                    reuses this so both are invoiced identically)
 */
// Minimal country name → ISO 3166-1 alpha-2 map covering the markets a
// Madrid vinyl shop actually ships to. Extend as needed. Unknown → undefined
// (we then omit countryCode rather than reject the order).
const COUNTRY_NAME_TO_CODE: Record<string, string> = {
  'spain': 'ES', 'españa': 'ES', 'espana': 'ES',
  'italy': 'IT', 'italia': 'IT',
  'france': 'FR', 'germany': 'DE', 'deutschland': 'DE',
  'united kingdom': 'GB', 'uk': 'GB', 'great britain': 'GB', 'england': 'GB',
  'portugal': 'PT', 'netherlands': 'NL', 'holland': 'NL',
  'belgium': 'BE', 'ireland': 'IE', 'austria': 'AT', 'switzerland': 'CH',
  'sweden': 'SE', 'norway': 'NO', 'denmark': 'DK', 'finland': 'FI',
  'poland': 'PL', 'czechia': 'CZ', 'czech republic': 'CZ', 'greece': 'GR',
  'united states': 'US', 'usa': 'US', 'united states of america': 'US',
  'canada': 'CA', 'japan': 'JP', 'australia': 'AU',
};
function countryNameToCode(name: string): string | undefined {
  if (!name) return undefined;
  return COUNTRY_NAME_TO_CODE[name.trim().toLowerCase()];
}

/**
 * Precio BASE de cada variante (el de catalogo, sin mercado): variantId → "17.99".
 *
 * Hace falta porque un draft con direccion de la UE coge el precio del mercado
 * European Union, que desde 2026-12 lleva precios propios con el IVA dentro
 * (lib/eu-prices.ts). Sin fijarlo, una venta de Discogs a Alemania se
 * facturaria a 21,99 exento en vez de a 17,99 (comprobado con
 * draftOrderCalculate el 2026-12-10).
 */
export async function preciosBaseDeVariantes(env: ShopifyAdminEnv, variantIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(variantIds.filter(Boolean))];
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const r = await shopifyAdminGraphQL(env,
    `query preciosBase($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id price } } }`, { ids });
  if (r?.errors?.length) throw new Error(r.errors[0]?.message || 'nodes GraphQL error');
  for (const n of r?.data?.nodes || []) {
    const p = Number(n?.price);
    if (n?.id && Number.isFinite(p) && p >= 0) out.set(n.id, String(n.price));
  }
  return out;
}

/**
 * Las lineas del draft con el precio base fijado (`priceOverride`, en EUR).
 * Devuelve las variantes sin precio en `faltan`: con una sola, el pedido no se
 * crea — mejor reintentar que facturar un importe que no es el de catalogo.
 */
export function lineasConPrecioBase(lines: DiscogsOrderLine[], base: Map<string, string>): { lineItems: any[]; faltan: string[] } {
  const faltan = lines.filter(l => !base.has(l.variantId)).map(l => l.variantId);
  const lineItems = lines.map(l => ({
    variantId: l.variantId,
    quantity: l.quantity,
    priceOverride: { amount: base.get(l.variantId) ?? '0', currencyCode: 'EUR' },
  }));
  return { lineItems, faltan };
}

export async function createDiscogsOrder(
  env: ShopifyAdminEnv,
  discogsOrderId: string,
  lines: DiscogsOrderLine[],
  buyer: DiscogsBuyer,
  channel: MarketplaceOrderChannel = DISCOGS_ORDER_CHANNEL,
): Promise<CreateDiscogsOrderResult> {
  if (lines.length === 0) {
    return { ok: false, error: 'no line items' };
  }

  // ── 1. Create the draft order ─────────────────────────────────
  const createMutation = `
    mutation createDiscogsDraft($input: DraftOrderInput!) {
      draftOrderCreate(input: $input) {
        draftOrder { id }
        userErrors { field message }
      }
    }
  `;

  const shippingAddress: any = {
    firstName: buyer.name,   // Discogs gives one combined name; put it all in firstName
    address1: buyer.address1,
    city: buyer.city,
    zip: buyer.zip,
  };
  // Shopify wants a 2-letter ISO countryCode, but Discogs gives the country
  // NAME ("Spain"). Map it; if unknown, omit countryCode rather than send an
  // invalid value (Shopify would reject the whole order).
  const cc = buyer.countryCode || countryNameToCode(buyer.country);
  if (cc) shippingAddress.countryCode = cc;
  if (buyer.address2) shippingAddress.address2 = buyer.address2;
  // NOTE: provinceCode requires a valid subdivision code we can't reliably
  // derive from Discogs' free-text region, so we fold the region into
  // address2 to preserve it without risking an invalid-code rejection.
  if (buyer.province) {
    shippingAddress.address2 = shippingAddress.address2
      ? `${shippingAddress.address2}, ${buyer.province}`
      : buyer.province;
  }
  if (buyer.phone) shippingAddress.phone = buyer.phone;

  // Precio base de catalogo, fijado en cada linea (ver preciosBaseDeVariantes).
  let lineItems: any[];
  try {
    const fijadas = lineasConPrecioBase(lines, await preciosBaseDeVariantes(env, lines.map(l => l.variantId)));
    if (fijadas.faltan.length) {
      return { ok: false, error: 'no base price for variant', userErrors: fijadas.faltan.map(id => ({ field: ['lineItems'], message: id })) };
    }
    lineItems = fijadas.lineItems;
  } catch (e: any) {
    return { ok: false, error: `base price lookup failed: ${e?.message || e}` };
  }

  const draftInput: any = {
    lineItems,
    // Price from the Shopify catalogue, in EUR — the shop currency.
    //
    // Order #1037 (Discogs 147628-C-22, 2026-09-02) was invoiced at $36.00 USD
    // = EUR 31.06, when the variant lists at EUR 29.99. Passing a
    // shippingAddress makes Shopify assign a Market from the destination
    // (Denmark), price the draft in THAT market's currency and convert back to
    // shop currency, so the catalogue price never got a look in.
    //
    // Pinning presentment to EUR keeps the line at the euro catalogue price —
    // and since 2026-12 each line also carries that price as priceOverride,
    // because the European Union market now has its own (VAT-inclusive) prices.
    // We deliberately do NOT override with what Discogs charged: the invoice
    // records the shop's own price for the record. Shipping is not modelled
    // either — that is a shipping cost, not part of the record's line.
    presentmentCurrencyCode: 'EUR',
    taxExempt: true,                       // NO VAT
    shippingAddress,
    tags: [channel.tag],
    sourceName: channel.sourceName,
    note: `${channel.label} order ${discogsOrderId}`,
    customAttributes: [{ key: channel.attributeKey, value: discogsOrderId }],
  };
  if (buyer.email) draftInput.email = buyer.email;

  const createRes = await shopifyAdminGraphQL(env, createMutation, { input: draftInput });
  if (createRes?.errors?.length) {
    return { ok: false, error: 'draftOrderCreate GraphQL error', userErrors: createRes.errors };
  }
  const createPayload = createRes?.data?.draftOrderCreate;
  const createErrs = createPayload?.userErrors || [];
  if (createErrs.length > 0) {
    return { ok: false, error: 'draftOrderCreate userErrors', userErrors: createErrs };
  }
  const draftOrderId = createPayload?.draftOrder?.id;
  if (!draftOrderId) {
    return { ok: false, error: 'draftOrderCreate returned no draftOrder id', userErrors: [createRes] };
  }

  // ── 2. Complete the draft, marking it PAID ────────────────────
  // paymentPending:false → mark as paid. Completing claims inventory (the
  // single decrement — caller must not adjustInventory separately).
  const completeMutation = `
    mutation completeDiscogsDraft($id: ID!) {
      draftOrderComplete(id: $id, paymentPending: false) {
        draftOrder {
          id
          order { id name }
        }
        userErrors { field message }
      }
    }
  `;

  const completeRes = await shopifyAdminGraphQL(env, completeMutation, { id: draftOrderId });
  if (completeRes?.errors?.length) {
    return { ok: false, draftOrderId, error: 'draftOrderComplete GraphQL error', userErrors: completeRes.errors };
  }
  const completePayload = completeRes?.data?.draftOrderComplete;
  const completeErrs = completePayload?.userErrors || [];
  if (completeErrs.length > 0) {
    return { ok: false, draftOrderId, error: 'draftOrderComplete userErrors', userErrors: completeErrs };
  }
  const order = completePayload?.draftOrder?.order;
  if (!order?.id) {
    return { ok: false, draftOrderId, error: 'draftOrderComplete returned no order', userErrors: [completeRes] };
  }

  return {
    ok: true,
    draftOrderId,
    orderId: order.id,
    orderName: order.name,
  };
}
