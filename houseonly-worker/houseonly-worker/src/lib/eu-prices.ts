// ── PRECIOS DE LA UE: IVA INCLUIDO Y TERMINADOS EN ,99 ──────────────
//
// El precio base de Shopify va SIN IVA y es el que usan Discogs, eBay y los
// importers. El mercado "European Union" tiene "Dynamic tax display": a un
// comprador de la UE Shopify le enseña y le cobra base × 1,21 con el IVA
// dentro (microempresa UE: 21 % español para los 27). Eso da 21,77, 41,13…
//
// Eduardo quiere esos precios terminados en ,99, al mas cercano (2026-12-10):
// 21,77 → 21,99; 12,09 → 11,99; 41,13 → 40,99. Como no se puede redondear con
// un porcentaje, cada variante lleva un PRECIO FIJO en la lista de precios del
// catalogo del mercado UE (`EU_PRICE_LIST_ID`). Un precio fijo se enseña tal
// cual, con el IVA dentro; fuera de la UE nadie lo ve: alli sigue el base.
//
// Una variante sin precio fijo NO queda mal: cae en base × 1,21 sin redondear.
// Aun asi se ve mal (14,99 -> 18,14), asi que el precio se pone en tres sitios:
//   1. products/create (handleProductCreateWebhook, sync.ts): al darse de alta.
//   2. products/update (?action=webhook-shopify-product-update): al cambiar el
//      precio base o añadir una variante.
//   3. Red de seguridad: pasada diaria (DAILY_CRON, antes del feed de Google)
//      por todo el catalogo, con tope de escrituras (MAX_POR_PASADA).
// A mano: POST ?action=eu-prices-sync (dry por defecto, `&apply=1` escribe).
//
// STAGING ESCRIBE EN LA MISMA TIENDA QUE PROD: alli `EU_PRICES_DRY=1`
// (wrangler.jsonc) deja los tres caminos en dry, aunque se pida `&apply=1`.
//
// No entran: tarjetas regalo ni variantes no gravadas (`taxable: false`): su
// precio no lleva IVA y no hay nada que sumar.
//
// OJO, pedidos de marketplace: un draft `taxExempt` a una direccion de la UE
// coge el precio FIJO del mercado (21,99), no el base (comprobado con
// draftOrderCalculate el 2026-12-10). createDiscogsOrder fija el precio base
// con `priceOverride` para que la factura de Discogs/eBay no cambie.

import { shopifyAdminGraphQL, validateShopifyWebhookHmac, type ShopifyAdminEnv } from './shopify-admin';
import { fijaDivisasDeProducto } from './precios-divisa';

export interface EuPricesEnv extends ShopifyAdminEnv {
  SYNC_STATE: KVNamespace;
  /** '1' = no escribir nunca (staging comparte tienda con prod). */
  EU_PRICES_DRY?: string;
}

/** Lista de precios del catalogo "Unión Europea" (mercado European Union). */
export const EU_PRICE_LIST_ID = 'gid://shopify/PriceList/52283179392';
/** Pais con el que se pregunta el precio del mercado (todos los de la UE comparten precio). */
export const EU_PRICE_COUNTRY = 'ES';
/** IVA español en centesimas: base × 121 / 100. */
const IVA_X100 = 121;
export const EU_PRICES_LAST_RUN_KEY = 'meta:eu_prices_last_run';
/** Tope de la mutacion priceListFixedPricesAdd. */
const LOTE = 250;
/** Escrituras por pasada del cron: lo que falte sigue en la siguiente. */
export const MAX_POR_PASADA = 500;
/** Ultimo fallo de los webhooks de precio (lo arregla la pasada diaria). */
export const EU_PRICES_WEBHOOK_ERROR_KEY = 'meta:eu_prices_webhook_error';
/**
 * Precios base ya resueltos, para que products/update salga SIN llamar a Shopify
 * cuando el aviso no es por el precio. El mapa entero lo escribe cada pasada por
 * el catalogo; `...:{productId}`, el webhook. Manda el mas reciente.
 */
export const EU_PRICES_BASE_KEY = 'eu_prices:base';
const BASE_PRODUCTO_TTL = 30 * 24 * 60 * 60;

/**
 * Precio para la UE: base × 1,21 y al ,99 MAS CERCANO (empate, hacia arriba).
 * Devuelve null si el base no es un precio valido. Nunca baja de 0,99.
 */
export function precioUE(base: number | string | null | undefined): number | null {
  const b = Number(base);
  if (!Number.isFinite(b) || b <= 0) return null;
  const centimos = Math.round(Math.round(b * 100) * IVA_X100 / 100);
  const arriba = Math.floor(centimos / 100) * 100 + 99;
  const abajo = arriba - 100;
  const elegido = abajo > 0 && centimos - abajo < arriba - centimos ? abajo : arriba;
  return elegido / 100;
}

export interface VarianteEu {
  id: string;
  sku?: string | null;
  price: string;
  taxable: boolean;
  product: { isGiftCard: boolean; status?: string } | null;
  contextualPricing?: { price?: { amount?: string; currencyCode?: string } | null } | null;
}

export interface CambioEu { variantId: string; sku?: string; status?: string; base: string; antes: string; despues: string }

/**
 * El precio fijo que le falta (o le sobra) a una variante; null si ya esta bien
 * o no entra. `actual` es lo que hay hoy: el precio fijo de la lista (null = no
 * tiene) o, si no se pasa, el precio que ve un comprador de la UE.
 */
export function cambioDeVariante(
  v: VarianteEu,
  actual: number | string | null | undefined = v?.contextualPricing?.price?.amount,
): CambioEu | null {
  if (!v?.id || v.product?.isGiftCard || v.taxable === false) return null;
  const objetivo = precioUE(v.price);
  if (objetivo == null) return null;
  const hoy = actual == null ? NaN : Number(actual);
  if (Number.isFinite(hoy) && Math.round(hoy * 100) === Math.round(objetivo * 100)) return null;
  return {
    variantId: v.id,
    sku: v.sku || undefined,
    status: v.product?.status,
    base: String(v.price),
    antes: Number.isFinite(hoy) ? hoy.toFixed(2) : '',
    despues: objetivo.toFixed(2),
  };
}

const FIXED_QUERY = `
  query euFixedPrices($id: ID!, $cursor: String) {
    priceList(id: $id) {
      prices(first: 250, after: $cursor, originType: FIXED) {
        pageInfo { hasNextPage endCursor }
        nodes { price { amount } variant { id } }
      }
    }
  }
`;

const VARIANTS_QUERY = `
  query euPrices($cursor: String) {
    productVariants(first: 200, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { id sku price taxable product { isGiftCard status } }
    }
  }
`;

const PRODUCT_QUERY = `
  query euPricesProduct($id: ID!) {
    product(id: $id) {
      isGiftCard status
      variants(first: 100) {
        nodes {
          id sku price taxable
          contextualPricing(context: { country: ${EU_PRICE_COUNTRY} }) { price { amount currencyCode } }
        }
      }
    }
  }
`;

// Segun la doc, "replaces any existing fixed prices for those variants": sirve
// igual para crear que para corregir.
const ADD_MUTATION = `
  mutation euPricesAdd($priceListId: ID!, $prices: [PriceListPriceInput!]!) {
    priceListFixedPricesAdd(priceListId: $priceListId, prices: $prices) {
      prices { variant { id } }
      userErrors { field message }
    }
  }
`;

/** `v`: id numerico de variante → precio base en centimos. */
interface BasesVistas { at: number; v: Record<string, number> }
const idNumerico = (gid: string) => String(gid).split('/').pop()!;
const centimos = (p: unknown) => Math.round(Number(p) * 100);

/** ¿Trae el aviso los mismos precios base que ya se dejaron resueltos? Solo lee KV. */
async function baseSinCambios(env: EuPricesEnv, productId: string, variantes: unknown): Promise<boolean> {
  if (!Array.isArray(variantes) || !variantes.length) return false;
  const [uno, todos] = await Promise.all([
    env.SYNC_STATE.get<BasesVistas>(`${EU_PRICES_BASE_KEY}:${productId}`, 'json'),
    env.SYNC_STATE.get<BasesVistas>(EU_PRICES_BASE_KEY, 'json'),
  ]);
  const vistas = uno && (!todos || uno.at >= todos.at) ? uno : todos;
  return !!vistas && variantes.every((x: any) => x?.price != null && vistas.v[String(x.id)] === centimos(x.price));
}

const soloDry = (env: EuPricesEnv) => env.EU_PRICES_DRY === '1';

async function leer(env: EuPricesEnv, query: string, vars: Record<string, unknown>): Promise<any> {
  const r = await shopifyAdminGraphQL(env, query, vars);
  if (r.errors?.length) throw new Error(`Admin API: ${r.errors[0].message}`);
  return r.data;
}

/** Escribe los precios fijos por lotes. Un lote con error no cuenta como escrito. */
async function escribeFijos(env: EuPricesEnv, cambios: CambioEu[]): Promise<{ escritos: number; errores: string[] }> {
  const errores: string[] = [];
  let escritos = 0;
  for (let i = 0; i < cambios.length; i += LOTE) {
    const lote = cambios.slice(i, i + LOTE);
    const r = await shopifyAdminGraphQL(env, ADD_MUTATION, {
      priceListId: EU_PRICE_LIST_ID,
      prices: lote.map(c => ({ variantId: c.variantId, price: { amount: c.despues, currencyCode: 'EUR' } })),
    });
    const errs = [
      ...(r.errors || []).map((e: any) => e.message),
      ...(r.data?.priceListFixedPricesAdd?.userErrors || []).map((e: any) => e.message),
    ];
    if (errs.length) errores.push(...errs.slice(0, 5));
    else escritos += lote.length;
  }
  return { escritos, errores };
}

export interface EuPricesResumen {
  ok: boolean;
  apply: boolean;
  variantes: number;
  pendientes: number;
  /** De los pendientes: no tienen precio fijo / lo tienen distinto de la regla. */
  sin_fijo: number;
  desfasados: number;
  escritos: number;
  /** Dry: la lista entera. Con apply: los 10 primeros. */
  cambios: CambioEu[];
  errores: string[];
}

/**
 * Recorre todas las variantes y pone el precio fijo de la UE a las que no lo
 * tienen o lo tienen distinto de la regla. Con `apply: false` solo cuenta.
 * `max` limita las escrituras; primero van los productos activos.
 */
export async function syncEuPrices(env: EuPricesEnv, opts: { apply: boolean; max?: number }): Promise<EuPricesResumen> {
  const apply = opts.apply && !soloDry(env);
  const at = Date.now();
  const bases: BasesVistas = { at, v: {} };

  // Contra la lista de precios y no contra el precio que ve el comprador: base
  // 4,95 da 5,99 sin precio fijo y pareceria que esta puesto.
  const fijos = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const lista: any = (await leer(env, FIXED_QUERY, { id: EU_PRICE_LIST_ID, cursor }))?.priceList;
    if (!lista) throw new Error(`no existe la lista de precios ${EU_PRICE_LIST_ID}`);
    for (const p of lista.prices.nodes) if (p.variant?.id) fijos.set(p.variant.id, p.price.amount);
    cursor = lista.prices.pageInfo.hasNextPage ? lista.prices.pageInfo.endCursor : null;
  } while (cursor);

  const cambios: CambioEu[] = [];
  let variantes = 0;
  do {
    const conn: any = (await leer(env, VARIANTS_QUERY, { cursor })).productVariants;
    for (const v of conn.nodes as VarianteEu[]) {
      variantes++;
      const c = cambioDeVariante(v, fijos.get(v.id) ?? null);
      if (c) cambios.push(c);
      else bases.v[idNumerico(v.id)] = centimos(v.price);
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  cambios.sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE'));

  const { escritos, errores } = apply
    ? await escribeFijos(env, cambios.slice(0, opts.max ?? cambios.length))
    : { escritos: 0, errores: [] as string[] };
  // Lo escrito en esta pasada no entra en el mapa hasta la siguiente: su primer
  // aviso cuesta una lectura y ya esta.
  await env.SYNC_STATE.put(EU_PRICES_BASE_KEY, JSON.stringify(bases)).catch(() => {});
  const sinFijo = cambios.filter(c => !c.antes).length;
  return {
    ok: errores.length === 0,
    apply,
    variantes,
    pendientes: cambios.length,
    sin_fijo: sinFijo,
    desfasados: cambios.length - sinFijo,
    escritos,
    cambios: apply ? cambios.slice(0, 10) : cambios,
    errores,
  };
}

/** Pasada completa con el resultado guardado en KV (cron diario y endpoint). */
export async function runEuPrices(env: EuPricesEnv, opts: { apply: boolean; max?: number }): Promise<EuPricesResumen> {
  const at = new Date().toISOString();
  try {
    const r = await syncEuPrices(env, opts);
    if (opts.apply) await env.SYNC_STATE.put(EU_PRICES_LAST_RUN_KEY, JSON.stringify({ at, ...r, cambios: r.cambios.slice(0, 10) }));
    return r;
  } catch (e: any) {
    const error = e?.message || String(e);
    if (opts.apply) await env.SYNC_STATE.put(EU_PRICES_LAST_RUN_KEY, JSON.stringify({ at, ok: false, error }));
    throw e;
  }
}

/** POST ?action=eu-prices-sync[&apply=1] — Bearer admin. Sin apply, solo cuenta. */
export async function handleEuPricesSync(env: EuPricesEnv, autorizado: boolean, apply: boolean): Promise<Response> {
  if (!autorizado) return json({ error: 'unauthorized' }, 401);
  try {
    return json(await runEuPrices(env, { apply }));
  } catch (e: any) {
    return json({ ok: false, error: e?.message || String(e) }, 502);
  }
}

const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), {
  status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
});

export interface EuPricesProducto { ok: boolean; apply: boolean; escritos: number; cambios: CambioEu[]; error?: string }

/**
 * Los webhooks de producto: deja bien el precio de la UE de UN producto.
 *
 * Relee el precio base en Shopify en vez de usar el del aviso: Shopify no
 * garantiza el orden de los webhooks y uno atrasado traeria el precio viejo.
 * Si ya esta bien no escribe nada. Tras escribir vuelve a mirar, por si
 * el base cambio entre la lectura y la escritura.
 *
 * Corte de bucle: al acabar se apunta el precio base resuelto, TAMBIEN si tras
 * escribir el precio de la UE sigue sin cuadrar (p. ej. el catalogo de la UE
 * desactivado). Si la propia escritura disparase otro products/update, traeria
 * el mismo precio base y saldria en baseSinCambios. Un fallo antes de escribir
 * no se apunta: asi lo reintenta el siguiente aviso.
 *
 * Nunca lanza: corre en waitUntil y lo que falle lo arregla la pasada diaria.
 */
export async function fijaPreciosDeProducto(env: EuPricesEnv, productId: string): Promise<EuPricesProducto> {
  const apply = !soloDry(env);
  const out: EuPricesProducto = { ok: true, apply, escritos: 0, cambios: [] };
  const bases: BasesVistas = { at: 0, v: {} };
  const apunta = () => env.SYNC_STATE.put(`${EU_PRICES_BASE_KEY}:${productId}`, JSON.stringify(bases), { expirationTtl: BASE_PRODUCTO_TTL })
    .catch(() => {});
  try {
    for (let vuelta = 0; vuelta < 3; vuelta++) {
      bases.at = Date.now();
      const p = (await leer(env, PRODUCT_QUERY, { id: `gid://shopify/Product/${productId}` }))?.product;
      const variantes = (p?.variants?.nodes || []) as VarianteEu[];
      bases.v = Object.fromEntries(variantes.map(v => [idNumerico(v.id), centimos(v.price)]));
      const pendientes = variantes
        .map(v => cambioDeVariante({ ...v, product: { isGiftCard: p.isGiftCard, status: p.status } }))
        .filter((c): c is CambioEu => c != null);
      if (!pendientes.length) { await apunta(); break; }
      if (vuelta === 2) throw new Error('el precio de la UE sigue distinto tras escribirlo dos veces');
      out.cambios.push(...pendientes);
      if (!apply) break;
      const r = await escribeFijos(env, pendientes);
      out.escritos += r.escritos;
      if (r.errores.length) throw new Error(r.errores.join('; '));
    }
    if (out.cambios.length) console.log('eu-prices webhook', JSON.stringify({ productId, ...out }));
  } catch (e: any) {
    out.ok = false;
    out.error = e?.message || String(e);
    if (out.escritos) await apunta();
    console.error('eu-prices webhook', JSON.stringify({ productId, ...out }));
    await env.SYNC_STATE.put(EU_PRICES_WEBHOOK_ERROR_KEY,
      JSON.stringify({ at: new Date().toISOString(), productId, error: out.error })).catch(() => {});
  }
  return out;
}

/**
 * POST ?action=webhook-shopify-product-update — topic products/update.
 * Solo toca el precio de la UE: ni Discogs ni eBay pasan por aqui. Si el precio
 * base es el que ya se dejo resuelto (aviso por venta, stock, tags…) sale aqui
 * mismo, sin llamar a Shopify.
 *
 * Contesta 200 enseguida y trabaja en segundo plano: Shopify corta a los 5 s y
 * borra la suscripcion tras 8 fallos seguidos. `&sync=1` espera y devuelve el
 * resultado (pruebas a mano).
 */
export async function handleProductUpdateWebhook(
  request: Request,
  env: EuPricesEnv,
  ctx: { waitUntil(p: Promise<unknown>): void },
): Promise<Response> {
  const raw = await request.text();
  if (!(await validateShopifyWebhookHmac(raw, request.headers.get('x-shopify-hmac-sha256'), env.SHOPIFY_ADMIN_CLIENT_SECRET))) {
    return json({ error: 'invalid hmac' }, 401);
  }
  let body: any;
  try { body = JSON.parse(raw); } catch { return json({ error: 'invalid json' }, 400); }
  const id = String(body?.id ?? '');
  if (!/^\d+$/.test(id)) return json({ ok: true, reason: 'no product id' });
  if (await baseSinCambios(env, id, body.variants).catch(() => false)) {
    return json({ ok: true, product_id: id, reason: 'base price unchanged' });
  }
  if (new URL(request.url).searchParams.get('sync') === '1') return json(await fijaPreciosDeProducto(env, id));
  ctx.waitUntil(fijaPreciosDeProducto(env, id).then(() => fijaDivisasDeProducto(env, id)));
  return json({ ok: true, product_id: id, queued: true });
}
