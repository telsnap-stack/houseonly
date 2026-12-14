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
// Por eso esto es una pasada diaria (DAILY_CRON, antes del feed de Google) y no
// algo de lo que dependa la venta. A mano: POST ?action=eu-prices-sync
// (dry por defecto, `&apply=1` para escribir).
//
// No entran: tarjetas regalo ni variantes no gravadas (`taxable: false`): su
// precio no lleva IVA y no hay nada que sumar.
//
// OJO, pedidos de marketplace: un draft `taxExempt` a una direccion de la UE
// coge el precio FIJO del mercado (21,99), no el base (comprobado con
// draftOrderCalculate el 2026-12-10). createDiscogsOrder fija el precio base
// con `priceOverride` para que la factura de Discogs/eBay no cambie.

import { shopifyAdminGraphQL, type ShopifyAdminEnv } from './shopify-admin';

export interface EuPricesEnv extends ShopifyAdminEnv {
  SYNC_STATE: KVNamespace;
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
  price: string;
  taxable: boolean;
  product: { isGiftCard: boolean; status?: string } | null;
  contextualPricing?: { price?: { amount?: string; currencyCode?: string } | null } | null;
}

export interface CambioEu { variantId: string; base: string; antes: string; despues: string }

/** El precio fijo que le falta (o le sobra) a una variante; null si ya esta bien o no entra. */
export function cambioDeVariante(v: VarianteEu): CambioEu | null {
  if (!v?.id || v.product?.isGiftCard || v.taxable === false) return null;
  const objetivo = precioUE(v.price);
  if (objetivo == null) return null;
  const actual = Number(v.contextualPricing?.price?.amount);
  if (Number.isFinite(actual) && Math.round(actual * 100) === Math.round(objetivo * 100)) return null;
  return {
    variantId: v.id,
    base: String(v.price),
    antes: Number.isFinite(actual) ? actual.toFixed(2) : '',
    despues: objetivo.toFixed(2),
  };
}

const VARIANTS_QUERY = `
  query euPrices($cursor: String) {
    productVariants(first: 200, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id price taxable
        product { isGiftCard status }
        contextualPricing(context: { country: ${EU_PRICE_COUNTRY} }) { price { amount currencyCode } }
      }
    }
  }
`;

const ADD_MUTATION = `
  mutation euPricesAdd($priceListId: ID!, $prices: [PriceListPriceInput!]!) {
    priceListFixedPricesAdd(priceListId: $priceListId, prices: $prices) {
      prices { variant { id } }
      userErrors { field message }
    }
  }
`;

export interface EuPricesResumen {
  ok: boolean;
  apply: boolean;
  variantes: number;
  pendientes: number;
  escritos: number;
  muestra: CambioEu[];
  errores: string[];
}

/**
 * Recorre todas las variantes y pone el precio fijo de la UE a las que no lo
 * tienen bien. Con `apply: false` solo cuenta.
 */
export async function syncEuPrices(env: EuPricesEnv, opts: { apply: boolean }): Promise<EuPricesResumen> {
  const cambios: CambioEu[] = [];
  let variantes = 0;
  let cursor: string | null = null;
  for (let page = 0; page < 60; page++) {           // 60 x 200: un tope, no un limite esperado
    const r = await shopifyAdminGraphQL(env, VARIANTS_QUERY, { cursor });
    if (r.errors?.length) throw new Error(`Admin API: ${r.errors[0].message}`);
    const conn = r.data?.productVariants;
    for (const v of (conn?.nodes || []) as VarianteEu[]) {
      variantes++;
      const c = cambioDeVariante(v);
      if (c) cambios.push(c);
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }

  const errores: string[] = [];
  let escritos = 0;
  if (opts.apply) {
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
  }
  return {
    ok: errores.length === 0,
    apply: opts.apply,
    variantes,
    pendientes: cambios.length,
    escritos,
    muestra: cambios.slice(0, 10),
    errores,
  };
}

/** Pasada completa con el resultado guardado en KV (cron diario y endpoint). */
export async function runEuPrices(env: EuPricesEnv, opts: { apply: boolean }): Promise<EuPricesResumen> {
  const at = new Date().toISOString();
  try {
    const r = await syncEuPrices(env, opts);
    if (opts.apply) await env.SYNC_STATE.put(EU_PRICES_LAST_RUN_KEY, JSON.stringify({ at, ...r, muestra: r.muestra.slice(0, 3) }));
    return r;
  } catch (e: any) {
    const error = e?.message || String(e);
    if (opts.apply) await env.SYNC_STATE.put(EU_PRICES_LAST_RUN_KEY, JSON.stringify({ at, ok: false, error }));
    throw e;
  }
}

/** POST ?action=eu-prices-sync[&apply=1] — Bearer admin. Sin apply, solo cuenta. */
export async function handleEuPricesSync(env: EuPricesEnv, autorizado: boolean, apply: boolean): Promise<Response> {
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), {
    status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
  if (!autorizado) return json({ error: 'unauthorized' }, 401);
  try {
    return json(await runEuPrices(env, { apply }));
  } catch (e: any) {
    return json({ ok: false, error: e?.message || String(e) }, 502);
  }
}
