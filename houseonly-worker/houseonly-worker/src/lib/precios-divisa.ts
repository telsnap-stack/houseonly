// ── PRECIOS FIJOS EN USD Y GBP, TERMINADOS EN ,99 ───────────────────
//
// Fuera de la UE Shopify convierte el precio base (sin IVA) y redondea a la
// unidad; no deja elegir ,99. Igual que en la UE (lib/eu-prices.ts), el ,99 se
// consigue con un PRECIO FIJO por variante en una lista de precios por moneda:
//
//   precio = base × cambio de Shopify, al ,99 mas cercano
//
// Las listas se buscan POR NOMBRE (`LISTAS`). Mientras no existan, todo esto no
// hace nada: el codigo puede estar en produccion antes de tocar Markets.
//
// EL CAMBIO sale de la tarjeta regalo: Shopify no la redondea, asi que su precio
// en US y GB dividido por el base es el cambio exacto que aplica, con su
// comision dentro. La tarjeta no puede tener precio fijo en estas listas.
//
// Un precio fijo no sigue al cambio: lo recalcula la pasada diaria. Va en su
// propio cron (DIVISA_CRON, 06:30 UTC) y no con las tareas de las 06:00, que
// gastan el mismo cupo de Shopify. Si aun asi falta cupo, espera y reintenta
// (lib/shopify-cupo.ts); los webhooks no esperan.
// Para que los precios no bailen entre 14,99 y 15,99 por unas decimas, el cambio
// aplicado (KV) solo se renueva si se ha movido un 1 % o mas. Si el nuevo se
// aparta mas de un 15 %, no se escribe nada: antes hay que mirarlo.
//
// Al darse de alta un disco o cambiar su precio base lo ponen los mismos
// webhooks que el de la UE, con el cambio ya aplicado.
//
// MONEDA LOCAL: un pais cuya moneda no es la de la lista ve el precio FIJO
// convertido y redondeado por Shopify, no el base convertido (comprobado el
// 2026-12-16 con la lista de la UE: 16,99 € fijos salen a 19,00 USD).
//
// En staging no escribe nunca (`EU_PRICES_DRY`, comparte tienda con prod).

import { shopifyAdminGraphQL } from './shopify-admin';
import { conReintentos, type Consulta } from './shopify-cupo';
import type { EuPricesEnv } from './eu-prices';

/** Identica a la de wrangler.jsonc: se compara tal cual con event.cron. */
export const DIVISA_CRON = '30 6 * * *';

/** Moneda → nombre de su lista en Shopify y pais con el que se lee el cambio. */
export const LISTAS = {
  USD: { nombre: 'USD (,99)', pais: 'US' },
  GBP: { nombre: 'GBP (,99)', pais: 'GB' },
} as const;
export type Divisa = keyof typeof LISTAS;

export const PRECIOS_DIVISA_LAST_RUN_KEY = 'meta:precios_divisa_last_run';
/** Cambio aplicado en los precios fijos de hoy: { USD: 1.0887, GBP: 0.8544 }. */
export const CAMBIO_KEY = 'precios_divisa:cambio';
const TARJETA = 'gift-card';
const LOTE = 250;
const MOVER = 0.01;
const ALARMA = 0.15;

type Cambios = Partial<Record<Divisa, number>>;

/** base × cambio al ,99 mas cercano (empate, hacia arriba). Minimo 0,99. */
export function precioDivisa(base: number | string | null | undefined, cambio: number): number | null {
  const b = Number(base);
  if (!Number.isFinite(b) || b <= 0 || !Number.isFinite(cambio) || cambio <= 0) return null;
  const c = Math.round(b * cambio * 100);
  const arriba = Math.floor(c / 100) * 100 + 99;
  const abajo = arriba - 100;
  return (abajo > 0 && c - abajo < arriba - c ? abajo : arriba) / 100;
}

/** Que cambio usar, dado el que esta aplicado y el de hoy. */
export function eligeCambio(aplicado: number | undefined, hoy: number): { cambio: number; error?: string } {
  if (!aplicado) return { cambio: hoy };
  const salto = Math.abs(hoy / aplicado - 1);
  if (salto > ALARMA) return { cambio: aplicado, error: `el cambio salta de ${aplicado} a ${hoy}: no se escribe` };
  return { cambio: salto >= MOVER ? hoy : aplicado };
}

async function leer(env: EuPricesEnv, query: string, vars: Record<string, unknown> = {}, consulta: Consulta = shopifyAdminGraphQL): Promise<any> {
  const r = await consulta(env, query, vars);
  if (r.errors?.length) throw new Error(`Admin API: ${r.errors[0].message}`);
  return r.data;
}

/** Las listas que ya existen en Shopify, por moneda. */
async function listas(env: EuPricesEnv, consulta?: Consulta): Promise<{ divisa: Divisa; id: string }[]> {
  const nodos = (await leer(env, `query listasDivisa { priceLists(first: 50) { nodes { id name currency } } }`, {}, consulta)).priceLists.nodes;
  return (Object.keys(LISTAS) as Divisa[]).flatMap(divisa => {
    const l = nodos.find((n: any) => n.name === LISTAS[divisa].nombre && n.currency === divisa);
    return l ? [{ divisa, id: l.id as string }] : [];
  });
}

/** Cambio de hoy segun Shopify, con su comision: precio de la tarjeta / base. */
async function cambioDeHoy(env: EuPricesEnv, consulta: Consulta): Promise<Cambios> {
  const campos = (Object.keys(LISTAS) as Divisa[])
    .map(d => `${d}: contextualPricing(context: { country: ${LISTAS[d].pais} }) { price { amount currencyCode } }`).join(' ');
  const p = (await leer(env, `query cambioDivisa($h: String!) { productByIdentifier(identifier: { handle: $h }) { variants(first: 20) { nodes { price ${campos} } } } }`,
    { h: TARJETA }, consulta)).productByIdentifier;
  // La de mas importe: es la que da mas decimales.
  const v = [...(p?.variants?.nodes || [])].sort((a, b) => Number(b.price) - Number(a.price))[0];
  const out: Cambios = {};
  for (const d of Object.keys(LISTAS) as Divisa[]) {
    const precio = v?.[d]?.price;
    const c = Number(precio?.amount) / Number(v?.price);
    if (precio?.currencyCode === d && Number.isFinite(c) && c > 0) out[d] = Math.round(c * 1e4) / 1e4;
  }
  return out;
}

interface Precio { variantId: string; despues: string }

async function escribe(env: EuPricesEnv, listaId: string, divisa: Divisa, precios: Precio[], consulta: Consulta = shopifyAdminGraphQL): Promise<{ escritos: number; errores: string[] }> {
  const errores: string[] = [];
  let escritos = 0;
  for (let i = 0; i < precios.length; i += LOTE) {
    const lote = precios.slice(i, i + LOTE);
    const r = await consulta(env, `
      mutation divisaAdd($priceListId: ID!, $prices: [PriceListPriceInput!]!) {
        priceListFixedPricesAdd(priceListId: $priceListId, prices: $prices) { prices { variant { id } } userErrors { field message } }
      }`, {
      priceListId: listaId,
      prices: lote.map(p => ({ variantId: p.variantId, price: { amount: p.despues, currencyCode: divisa } })),
    });
    const errs = [...(r.errors || []), ...(r.data?.priceListFixedPricesAdd?.userErrors || [])].map((e: any) => e.message);
    if (errs.length) errores.push(...errs.slice(0, 5));
    else escritos += lote.length;
  }
  return { escritos, errores };
}

export interface ResumenDivisa {
  ok: boolean;
  apply: boolean;
  variantes: number;
  listas: Record<string, {
    existe: boolean; cambio?: number; cambio_hoy?: number; pendientes: number; escritos: number;
    muestra: { sku?: string; base: string; antes: string; despues: string }[];
  }>;
  errores: string[];
}

/**
 * Pasada por todo el catalogo. Sin `apply` solo calcula, tambien si las listas
 * aun no existen: sirve para ver los precios antes de crear nada.
 */
export async function syncPreciosDivisa(env: EuPricesEnv, opts: { apply: boolean }, consulta: Consulta = conReintentos()): Promise<ResumenDivisa> {
  const apply = opts.apply && env.EU_PRICES_DRY !== '1';
  const out: ResumenDivisa = { ok: true, apply, variantes: 0, listas: {}, errores: [] };
  const ids = new Map((await listas(env, consulta)).map(l => [l.divisa, l.id]));
  if (apply && !ids.size) return out;

  const hoy = await cambioDeHoy(env, consulta);
  const aplicados = (await env.SYNC_STATE.get<Cambios>(CAMBIO_KEY, 'json')) || {};

  const variantes: any[] = [];
  let cursor: string | null = null;
  do {
    const conn: any = (await leer(env, `
      query variantesDivisa($cursor: String) {
        productVariants(first: 200, after: $cursor) {
          pageInfo { hasNextPage endCursor } nodes { id sku price product { isGiftCard } }
        }
      }`, { cursor }, consulta)).productVariants;
    variantes.push(...conn.nodes.filter((v: any) => !v.product?.isGiftCard));
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);
  out.variantes = variantes.length;

  for (const divisa of Object.keys(LISTAS) as Divisa[]) {
    const id = ids.get(divisa);
    const r: ResumenDivisa['listas'][string] = { existe: !!id, cambio_hoy: hoy[divisa], pendientes: 0, escritos: 0, muestra: [] };
    out.listas[divisa] = r;
    if (apply && !id) continue;
    if (!hoy[divisa]) { out.errores.push(`${divisa}: Shopify no da el cambio`); continue; }
    const { cambio, error } = eligeCambio(aplicados[divisa], hoy[divisa]!);
    r.cambio = cambio;
    if (error) { out.errores.push(`${divisa}: ${error}`); continue; }

    const fijos = new Map<string, string>();
    cursor = null;
    if (id) do {
      const lista: any = (await leer(env, `
        query fijosDivisa($id: ID!, $cursor: String) {
          priceList(id: $id) { prices(first: 250, after: $cursor, originType: FIXED) {
            pageInfo { hasNextPage endCursor } nodes { price { amount } variant { id } }
          } }
        }`, { id, cursor }, consulta)).priceList;
      for (const p of lista.prices.nodes) if (p.variant?.id) fijos.set(p.variant.id, p.price.amount);
      cursor = lista.prices.pageInfo.hasNextPage ? lista.prices.pageInfo.endCursor : null;
    } while (cursor);

    const cambios = variantes.flatMap(v => {
      const objetivo = precioDivisa(v.price, cambio);
      const antes = fijos.get(v.id);
      if (objetivo == null || (antes != null && Number(antes) === objetivo)) return [];
      return [{ variantId: v.id, sku: v.sku || undefined, base: String(v.price), antes: antes ?? '', despues: objetivo.toFixed(2) }];
    });
    r.pendientes = cambios.length;
    r.muestra = (apply ? cambios.slice(0, 10) : cambios).map(({ variantId: _, ...c }) => c);
    if (!apply) continue;
    // El cambio se apunta ANTES de escribir: si la pasada se corta a medias, los
    // webhooks y la siguiente siguen con el mismo y no queda una mezcla.
    if (aplicados[divisa] !== cambio) {
      aplicados[divisa] = cambio;
      await env.SYNC_STATE.put(CAMBIO_KEY, JSON.stringify(aplicados));
    }
    const { escritos, errores } = await escribe(env, id!, divisa, cambios, consulta);
    r.escritos = escritos;
    out.errores.push(...errores.map(e => `${divisa}: ${e}`));
  }
  out.ok = out.errores.length === 0;
  return out;
}

/** Pasada con el resultado guardado en KV (cron diario y endpoint). */
export async function runPreciosDivisa(env: EuPricesEnv, opts: { apply: boolean }): Promise<ResumenDivisa> {
  const at = new Date().toISOString();
  try {
    const r = await syncPreciosDivisa(env, opts);
    if (opts.apply) await env.SYNC_STATE.put(PRECIOS_DIVISA_LAST_RUN_KEY, JSON.stringify({ at, ...r }));
    return r;
  } catch (e: any) {
    if (opts.apply) await env.SYNC_STATE.put(PRECIOS_DIVISA_LAST_RUN_KEY, JSON.stringify({ at, ok: false, error: e?.message || String(e) }));
    throw e;
  }
}

/**
 * Alta o cambio de precio base de UN producto, desde los webhooks. Usa el cambio
 * ya aplicado; sin el (nunca se ha hecho la primera pasada) no hace nada.
 * Nunca lanza: lo que falle lo arregla la pasada diaria.
 */
export async function fijaDivisasDeProducto(env: EuPricesEnv, productId: string): Promise<number> {
  if (env.EU_PRICES_DRY === '1') return 0;
  let escritos = 0;
  try {
    const aplicados = await env.SYNC_STATE.get<Cambios>(CAMBIO_KEY, 'json');
    if (!aplicados) return 0;
    const ls = await listas(env);
    if (!ls.length) return 0;
    const p = (await leer(env, `query productoDivisa($id: ID!) { product(id: $id) { isGiftCard variants(first: 100) { nodes { id price } } } }`,
      { id: `gid://shopify/Product/${productId}` }))?.product;
    if (!p || p.isGiftCard) return 0;
    for (const { divisa, id } of ls) {
      const cambio = aplicados[divisa];
      if (!cambio) continue;
      const precios = p.variants.nodes.flatMap((v: any) => {
        const n = precioDivisa(v.price, cambio);
        return n == null ? [] : [{ variantId: v.id, despues: n.toFixed(2) }];
      });
      const r = await escribe(env, id, divisa, precios);
      escritos += r.escritos;
      if (r.errores.length) throw new Error(r.errores.join('; '));
    }
  } catch (e: any) {
    console.error('precios-divisa webhook', JSON.stringify({ productId, error: e?.message || String(e) }));
  }
  return escritos;
}

/** POST ?action=precios-divisa-sync[&apply=1] — Bearer admin. Sin apply, solo calcula. */
export async function handlePreciosDivisaSync(env: EuPricesEnv, autorizado: boolean, apply: boolean): Promise<Response> {
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), {
    status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
  if (!autorizado) return json({ error: 'unauthorized' }, 401);
  try {
    return json(await runPreciosDivisa(env, { apply }));
  } catch (e: any) {
    return json({ ok: false, error: e?.message || String(e) }, 502);
  }
}
