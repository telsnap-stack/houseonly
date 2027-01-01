// ── CANALES: reglas B (Eduardo, 2026-12-30) ─────────────────────────
//
// Shopify manda. Por SKU:
//   - stock >= 1 (producto ACTIVE) → a la venta en todos los canales, sin mínimo:
//       Discogs: Draft → For Sale; Sold → copia exacta del mismo anuncio (un
//       Sold no se puede reactivar: 422 "This listing cannot be modified");
//       sin anuncio → no se toca Discogs, va a "pendiente de subir".
//       eBay: un registro retirado por venta en otro canal vuelve a la cola.
//   - stock 0 → retirado: Discogs For Sale → Draft; eBay listed → se termina.
//   - Un solo anuncio vivo por SKU: si hay dos For Sale del mismo release se
//     queda el más reciente; si son releases distintos (otra edición) no se
//     toca y se reporta.
//   - Nunca se escribe el stock de Shopify, nunca se crea un anuncio con el
//     matcher, nunca se toca un eBay `excluded` ni `withdrawn_by_ebay`.
//
// Quién lo aplica:
//   - aplicaStock(env, sku): un SKU, con datos en vivo. Lo llaman el webhook
//     orders/create (en live sustituye al delist incondicional), el webhook
//     inventory_levels/update y el barrido.
//   - runBarridoCanales(env): todo el catálogo, desde el snapshot de Discogs,
//     los enlaces de KV y todas las variantes de Shopify. Guarda el plan en
//     meta:canales_barrido_last; en live ejecuta unas pocas acciones por pasada.
//
// Interruptor: meta:canales_mode = off | dry | live. Por defecto dry: calcula
// y guarda el plan, no escribe nada en Discogs ni en eBay, y el webhook de
// pedidos sigue con su comportamiento de antes.
//
// Emparejamiento anuncio → SKU (el mismo del cruce del 30-12, en este orden):
//   1. external_id igual a un SKU de Shopify;
//   2. el enlace de KV (listing:<id>, o un sku: que apunte al anuncio);
//   3. alias:release:<release_id>  (alias guardados el 30-12 y después);
//   4. alias:catno:<CATNO normalizado>;
//   5. catno inequívoco: un solo SKU de Shopify, sin otras ediciones del mismo
//      catno en Shopify (prefijos), sin marca de edición en el título y sin
//      varios releases con ese catno en el inventario.

import { getListing, createListing, updateListingStatus, type DiscogsListing, type DiscogsListingInput, type DiscogsCondition, type DiscogsSleeveCondition } from './discogs';
import { shopifyAdminGraphQL, type ShopifyAdminEnv } from './shopify-admin';
import { loadSnapshot, type DiscogsSnapshot } from './discogs-snapshot';
import { ebayFollowStock, listItemMetas, type EbayFullEnv, type EbayItemStatus } from './ebay';

export type CanalesMode = 'off' | 'dry' | 'live';
export const CANALES_MODE_KEY = 'meta:canales_mode';
export const BARRIDO_LAST_KEY = 'meta:canales_barrido_last';
export const BARRIDO_FAIL_KEY = 'meta:canales_barrido_error';
export const PENDIENTE_PREFIX = 'pendiente-discogs:';
const PLAN_PREFIX = 'canales-plan:';
const LOCK_PREFIX = 'lock:canales:';
const PLAN_TTL_S = 7 * 24 * 60 * 60;
// Acciones en vivo por pasada del barrido (cada una relee Discogs antes de escribir).
export const BARRIDO_MAX_ACCIONES = 10;

export interface CanalesEnv extends ShopifyAdminEnv {
  SYNC_STATE: KVNamespace;
  DISCOGS_TOKEN?: string;
}

export async function getCanalesMode(env: { SYNC_STATE: KVNamespace }): Promise<CanalesMode> {
  const raw = await env.SYNC_STATE.get(CANALES_MODE_KEY);
  return raw === 'live' ? 'live' : raw === 'off' ? 'off' : 'dry';
}

// ── normalización y alias ───────────────────────────────────────────

/** La del cruce: mayúsculas, sin espacios, guiones, barras, puntos ni guiones bajos. */
export const normCat = (s: string | undefined | null) => String(s || '').toUpperCase().replace(/[\s\-_./]/g, '');
/** Un catno corto, numérico o "none" no sirve de alias: lo comparten muchos discos. */
export const catnoAliasValido = (c: string) => c.length >= 5 && !/^\d+$/.test(c) && c !== 'NONE';
const catnosDe = (cat: string | undefined) => String(cat || '').split(/[,;]/).map(normCat).filter(Boolean);

const EDICION = /\b(colou?r(ed)?|marbled?|splatter|transparent|clear|translucent|red|blue|green|yellow|pink|purple|orange|white|gold|silver|grey|repress|re-?press|reissue|remaster(ed)?|edition|ltd|limited|picture disc|rsd)\b/i;

// ── copia exacta de un anuncio vendido ──────────────────────────────

/** Mismo release, estado, funda, precio, comentarios, ofertas, peso y formato; external_id = SKU. */
export function copiaExacta(old: DiscogsListing, sku: string): DiscogsListingInput {
  const n = (x: unknown) => { const v = Number(x); return Number.isFinite(v) && v > 0 ? v : undefined; };
  const input: DiscogsListingInput = {
    release_id: old.release.id,
    condition: old.condition as DiscogsCondition,
    price: old.price.value,
    comments: old.comments || '',
    allow_offers: Boolean(old.allow_offers),
    status: 'For Sale',
    external_id: sku,
    location: old.location || sku,
  };
  if (old.sleeve_condition) input.sleeve_condition = old.sleeve_condition as DiscogsSleeveCondition;
  const w = n(old.weight); if (w) input.weight = w;
  const f = n(old.format_quantity); if (f) input.format_quantity = f;
  return input;
}

// ── datos del plan ──────────────────────────────────────────────────

export interface Variante { sku: string; stock: number; status: string; title: string }
export interface Anuncio { id: number; status: string; rel?: number; cat?: string; ext?: string; posted?: string }
export interface Enlaces {
  skuPorListing: Record<string, string>;   // listing:<id> y sku: invertido
  aliasRelease: Record<string, string>;    // release_id → SKU
  aliasCatno: Record<string, string>;      // CATNO normalizado → SKU
}
export interface Emparejado { sku: string | null; via: string; duda?: string; cand?: string[] }

export const disponible = (v: Variante | undefined) => Boolean(v && v.status === 'ACTIVE' && v.stock >= 1);

/** Índices sobre las variantes, para emparejar muchos anuncios. */
export function indiceVariantes(variantes: Variante[]) {
  const bySku = new Map<string, Variante>();
  const byK = new Map<string, Variante[]>();
  for (const v of variantes) {
    const sku = (v.sku || '').trim();
    if (!sku) continue;
    bySku.set(sku, v);
    const k = normCat(sku);
    byK.set(k, [...(byK.get(k) || []), v]);
  }
  return { bySku, byK, allK: [...byK.keys()] };
}
type Indice = ReturnType<typeof indiceVariantes>;

export function emparejaAnuncio(l: Anuncio, idx: Indice, enl: Enlaces, relsPorCatno: Map<string, Set<number>>): Emparejado {
  const ext = (l.ext || '').trim();
  if (ext && idx.bySku.has(ext)) return { sku: ext, via: 'external_id' };
  const kv = enl.skuPorListing[String(l.id)];
  if (kv && idx.bySku.has(kv)) return { sku: kv, via: 'kv' };
  const ar = l.rel ? enl.aliasRelease[String(l.rel)] : undefined;
  if (ar && idx.bySku.has(ar)) return { sku: ar, via: 'alias_release' };
  const cats = catnosDe(l.cat);
  const ac = [...new Set(cats.filter(catnoAliasValido).map((c) => enl.aliasCatno[c]).filter((s) => s && idx.bySku.has(s)))];
  if (ac.length === 1) return { sku: ac[0], via: 'alias_catno' };
  const skus = [...new Set(cats.flatMap((c) => (idx.byK.get(c) || []).map((v) => v.sku.trim())))];
  if (!skus.length) return { sku: null, via: 'sin_candidato' };
  if (skus.length > 1) return { sku: null, via: 'catno', duda: `catno de varios SKU: ${skus.join(', ')}`, cand: skus };
  const sku = skus[0];
  const v = idx.bySku.get(sku)!;
  const k = normCat(sku);
  const dudas: string[] = [];
  const fam = idx.allK.filter((o) => o !== k && (o.startsWith(k) || k.startsWith(o)) && Math.abs(o.length - k.length) <= 3);
  if (fam.length) dudas.push(`otras ediciones en Shopify: ${fam.slice(0, 3).join(', ')}`);
  if (EDICION.test(v.title) || EDICION.test(sku)) dudas.push('marca de edicion en titulo/SKU');
  const rels = relsPorCatno.get(k);
  if (rels && rels.size > 1) dudas.push(`ese catno tiene ${rels.size} releases distintos en el inventario`);
  if (dudas.length) return { sku: null, via: 'catno', duda: dudas.join('; '), cand: [sku] };
  return { sku, via: 'catno' };
}

export interface PlanBarrido {
  reactivar: Array<{ sku: string; listing: number; stock: number }>;
  copiar: Array<{ sku: string; from: number; stock: number }>;
  retirar: Array<{ sku: string; listing: number; stock: number; status: string }>;
  duplicados: Array<{ sku: string; keep: number; retirar: number[]; stock: number }>;
  ediciones: Array<{ sku: string; listings: number[]; motivo: string }>;
  pendientes: Array<{ sku: string; stock: number }>;
  sin_producto_activo: Array<{ sku: string; listing: number; status: string; stock: number }>;
  ebay_reincluir: Array<{ sku: string; stock: number }>;
  ebay_retirar: Array<{ sku: string; stock: number }>;
  ebay_vendido_con_stock: Array<{ sku: string; stock: number }>;
}

const reciente = (a: Anuncio[]) => [...a].sort((x, y) => (Date.parse(y.posted || '') || 0) - (Date.parse(x.posted || '') || 0) || y.id - x.id);

/** El plan de todo el catálogo. Puro: no lee ni escribe nada. */
export function planBarrido(variantes: Variante[], anuncios: Anuncio[], enl: Enlaces, ebay: Record<string, EbayItemStatus | string> = {}): PlanBarrido {
  const idx = indiceVariantes(variantes);
  const relsPorCatno = new Map<string, Set<number>>();
  for (const l of anuncios) for (const c of catnosDe(l.cat)) if (l.rel) relsPorCatno.set(c, (relsPorCatno.get(c) || new Set()).add(l.rel));
  const M = new Map(anuncios.map((l) => [l.id, emparejaAnuncio(l, idx, enl, relsPorCatno)]));
  const porSku = new Map<string, Anuncio[]>();
  for (const l of anuncios) { const s = M.get(l.id)!.sku; if (s) porSku.set(s, [...(porSku.get(s) || []), l]); }

  const plan: PlanBarrido = { reactivar: [], copiar: [], retirar: [], duplicados: [], ediciones: [], pendientes: [], sin_producto_activo: [], ebay_reincluir: [], ebay_retirar: [], ebay_vendido_con_stock: [] };
  const tocados = new Set<number>();

  for (const v of idx.bySku.values()) {
    if (!disponible(v)) continue;
    const sku = v.sku.trim();
    const ls = porSku.get(sku) || [];
    const fs = ls.filter((l) => l.status === 'For Sale');
    const dr = ls.filter((l) => l.status === 'Draft');
    const so = ls.filter((l) => l.status === 'Sold');
    if (ebay[sku] === 'withdrawn') plan.ebay_reincluir.push({ sku, stock: v.stock });
    if (ebay[sku] === 'sold') plan.ebay_vendido_con_stock.push({ sku, stock: v.stock });
    if (fs.length >= 2) {
      fs.forEach((l) => tocados.add(l.id));
      if (new Set(fs.map((l) => l.rel)).size > 1) { plan.ediciones.push({ sku, listings: fs.map((l) => l.id), motivo: 'dos anuncios For Sale de releases distintos' }); continue; }
      const [keep, ...rest] = reciente(fs);
      plan.duplicados.push({ sku, keep: keep.id, retirar: rest.map((l) => l.id), stock: v.stock });
      continue;
    }
    if (fs.length === 1) { tocados.add(fs[0].id); continue; }
    if (dr.length) { const d = reciente(dr)[0]; tocados.add(d.id); plan.reactivar.push({ sku, listing: d.id, stock: v.stock }); continue; }
    if (so.length) { plan.copiar.push({ sku, from: reciente(so)[0].id, stock: v.stock }); continue; }
    const dudosos = anuncios.filter((l) => l.status !== 'Sold' && (M.get(l.id)!.cand || []).includes(sku));
    if (dudosos.length) { dudosos.forEach((l) => tocados.add(l.id)); plan.ediciones.push({ sku, listings: dudosos.map((l) => l.id), motivo: dudosos.map((l) => M.get(l.id)!.duda).join(' / ') }); continue; }
    plan.pendientes.push({ sku, stock: v.stock });
  }

  for (const l of anuncios) {
    if (l.status !== 'For Sale' || tocados.has(l.id)) continue;
    const m = M.get(l.id)!;
    if (!m.sku) continue;   // sin producto en Shopify o dudoso: lo ve el informe de listas, aquí no se toca
    const v = idx.bySku.get(m.sku)!;
    if (v.stock <= 0) plan.retirar.push({ sku: m.sku, listing: l.id, stock: v.stock, status: v.status });
    else plan.sin_producto_activo.push({ sku: m.sku, listing: l.id, status: v.status, stock: v.stock });
  }

  for (const [sku, st] of Object.entries(ebay)) {
    if (st !== 'listed') continue;
    const v = idx.bySku.get(sku);
    if (v && v.stock <= 0) plan.ebay_retirar.push({ sku, stock: v.stock });
  }
  return plan;
}

// ── un SKU, en vivo ─────────────────────────────────────────────────

const VARIANT_BY_SKU = `
  query canalesVariant($q: String!) {
    productVariants(first: 5, query: $q) {
      nodes { sku inventoryQuantity product { status title } }
    }
  }
`;

export async function varianteExacta(env: CanalesEnv, sku: string): Promise<Variante | null | 'repetido'> {
  const r = await shopifyAdminGraphQL(env, VARIANT_BY_SKU, { q: `sku:"${sku.replace(/"/g, '\\"')}"` });
  if (r?.errors?.length) throw new Error(`Shopify: ${r.errors[0]?.message || 'query failed'}`);
  const hits = ((r?.data?.productVariants?.nodes || []) as any[]).filter((n) => (n?.sku || '').trim() === sku);
  if (hits.length > 1) return 'repetido';
  if (!hits.length) return null;
  const n = hits[0];
  return { sku, stock: typeof n.inventoryQuantity === 'number' ? n.inventoryQuantity : 0, status: n.product?.status || '', title: n.product?.title || '' };
}

export interface AplicaResult {
  sku: string;
  mode: CanalesMode;
  motivo: string;
  stock?: number;
  status?: string;
  discogs: string;            // ok | reactivado | copiado | retirado | pendiente | would_* | sin_variante | …
  listing_id?: number;
  nuevo_listing_id?: number;
  ebay?: string;
  error?: string;
}

async function readJson<T>(env: { SYNC_STATE: KVNamespace }, key: string): Promise<T | null> {
  try { return JSON.parse((await env.SYNC_STATE.get(key)) || 'null') as T | null; } catch { return null; }
}

/**
 * Reglas B para un SKU. En dry lee Shopify y el enlace de KV (no gasta cupo de
 * Discogs: el estado es el de KV) y guarda el plan en canales-plan:<sku>.
 * En live relee el anuncio en Discogs antes de escribir. Nunca lanza: un error
 * vuelve en `error`.
 */
export async function aplicaStock(env: CanalesEnv, sku: string, motivo: string, opts: { mode?: CanalesMode } = {}): Promise<AplicaResult> {
  const mode = opts.mode || await getCanalesMode(env);
  const out: AplicaResult = { sku, mode, motivo, discogs: 'ok' };
  if (mode === 'off') { out.discogs = 'off'; return out; }
  const live = mode === 'live';
  const lockKey = LOCK_PREFIX + sku;
  if (live) {
    // Dos avisos casi a la vez (pedido + inventario) no deben copiar dos veces.
    if (await env.SYNC_STATE.get(lockKey)) { out.discogs = 'ocupado'; return out; }
    await env.SYNC_STATE.put(lockKey, motivo, { expirationTtl: 60 });
  }
  try {
    const v = await varianteExacta(env, sku);
    if (v === 'repetido') { out.discogs = 'sku_repetido_en_shopify'; return out; }
    if (!v) { out.discogs = 'sin_variante'; return out; }
    out.stock = v.stock; out.status = v.status;
    const hay = disponible(v);
    const link = await readJson<{ listing_id?: number; status?: string; synced_at?: string }>(env, `sku:${sku}`);
    out.listing_id = link?.listing_id;
    const now = new Date().toISOString();

    if (hay && !link?.listing_id) {
      out.discogs = live ? 'pendiente' : 'would_pendiente';
      if (live) await env.SYNC_STATE.put(PENDIENTE_PREFIX + sku, JSON.stringify({ at: now, stock: v.stock, motivo }));
    } else if (link?.listing_id && (hay || v.stock <= 0)) {
      if (!live) {
        const st = link.status || '';
        out.discogs = hay
          ? (st === 'Draft' ? 'would_reactivar' : st === 'Sold' ? 'would_copiar' : 'ok')
          : (st === 'For Sale' ? 'would_retirar' : 'ok');
      } else {
        if (!env.DISCOGS_TOKEN) throw new Error('DISCOGS_TOKEN not configured');
        let l: DiscogsListing | null = null;
        try { l = await getListing(env.DISCOGS_TOKEN, link.listing_id); } catch (e: any) {
          if (/\b404\b/.test(e?.message || '')) out.discogs = 'anuncio_borrado'; else throw e;
        }
        if (l && hay && l.status === 'Draft') {
          await updateListingStatus(env.DISCOGS_TOKEN, l.id, 'For Sale');
          await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify({ listing_id: l.id, status: 'For Sale', synced_at: now }));
          await env.SYNC_STATE.put(`listing:${l.id}`, JSON.stringify({ sku, status: 'For Sale' }));
          await env.SYNC_STATE.delete(PENDIENTE_PREFIX + sku);
          out.discogs = 'reactivado';
        } else if (l && hay && l.status === 'Sold') {
          const id = await createListing(env.DISCOGS_TOKEN, copiaExacta(l, sku));
          await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify({ listing_id: id, status: 'For Sale', synced_at: now, via: 'copia-sold' }));
          await env.SYNC_STATE.put(`listing:${id}`, JSON.stringify({ sku, status: 'For Sale' }));
          // El vendido sigue enlazado a su SKU: el poll de ventas lo necesita.
          await env.SYNC_STATE.put(`listing:${l.id}`, JSON.stringify({ sku, status: 'Sold' }));
          out.discogs = 'copiado';
          out.nuevo_listing_id = id;
        } else if (l && !hay && v.stock <= 0 && l.status === 'For Sale') {
          await updateListingStatus(env.DISCOGS_TOKEN, l.id, 'Draft');
          await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify({ listing_id: l.id, status: 'Draft', synced_at: now }));
          await env.SYNC_STATE.put(`listing:${l.id}`, JSON.stringify({ sku, status: 'Draft' }));
          out.discogs = 'retirado';
        } else if (l) {
          out.discogs = 'ok';
          if (l.status !== link.status) await env.SYNC_STATE.put(`sku:${sku}`, JSON.stringify({ ...link, status: l.status, synced_at: now }));
        }
      }
    }

    const eb = await ebayFollowStock(env as unknown as EbayFullEnv, sku, v.stock, hay, motivo, live);
    out.ebay = eb.action;
    if (eb.error) out.error = `eBay: ${eb.error}`;
  } catch (e: any) {
    out.error = e?.message || String(e);
  } finally {
    if (live) await env.SYNC_STATE.delete(lockKey).catch(() => {});
  }
  await env.SYNC_STATE.put(PLAN_PREFIX + sku, JSON.stringify({ at: new Date().toISOString(), ...out }), { expirationTtl: PLAN_TTL_S }).catch(() => {});
  return out;
}

// ── lectura masiva de KV y Shopify para el barrido ──────────────────

async function listKeys(kv: KVNamespace, prefix: string): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page: any = await kv.list({ prefix, cursor });
    for (const k of page.keys) names.push(k.name);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names;
}

/** Lectura en bloque: 100 claves por llamada, que cuenta como una sola operación. */
async function bulkGet(kv: KVNamespace, keys: string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < keys.length; i += 100) {
    const part = keys.slice(i, i + 100);
    const m = await (kv as any).get(part) as Map<string, string | null>;
    for (const [k, v] of m) out.set(k, v);
  }
  return out;
}

export async function cargaEnlaces(kv: KVNamespace): Promise<Enlaces> {
  const enl: Enlaces = { skuPorListing: {}, aliasRelease: {}, aliasCatno: {} };
  const parse = (v: string | null) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  const listings = await bulkGet(kv, await listKeys(kv, 'listing:'));
  for (const [k, v] of listings) { const m = parse(v); if (m?.sku) enl.skuPorListing[k.slice(8)] = m.sku; }
  const skus = await bulkGet(kv, await listKeys(kv, 'sku:'));
  for (const [k, v] of skus) { const m = parse(v); if (m?.listing_id && !enl.skuPorListing[String(m.listing_id)]) enl.skuPorListing[String(m.listing_id)] = k.slice(4); }
  for (const [k, v] of await bulkGet(kv, await listKeys(kv, 'alias:release:'))) { const m = parse(v); if (m?.sku) enl.aliasRelease[k.slice(14)] = m.sku; }
  for (const [k, v] of await bulkGet(kv, await listKeys(kv, 'alias:catno:'))) { const m = parse(v); if (m?.sku) enl.aliasCatno[k.slice(12)] = m.sku; }
  return enl;
}

const ALL_VARIANTS = `
  query canalesVariants($after: String) {
    productVariants(first: 250, after: $after) {
      nodes { sku inventoryQuantity product { status title } }
      pageInfo { hasNextPage endCursor }
    }
  }
`;

export async function todasLasVariantes(env: CanalesEnv): Promise<Variante[]> {
  const out: Variante[] = [];
  let after: string | null = null;
  for (let i = 0; i < 40; i++) {
    const r = await shopifyAdminGraphQL(env, ALL_VARIANTS, { after });
    if (r?.errors?.length) throw new Error(`Shopify: ${r.errors[0]?.message || 'query failed'}`);
    const c = r?.data?.productVariants;
    for (const n of (c?.nodes || []) as any[]) {
      const sku = (n?.sku || '').trim();
      if (sku) out.push({ sku, stock: typeof n.inventoryQuantity === 'number' ? n.inventoryQuantity : 0, status: n.product?.status || '', title: n.product?.title || '' });
    }
    if (!c?.pageInfo?.hasNextPage) break;
    after = c.pageInfo.endCursor;
  }
  return out;
}

export function anunciosDelSnapshot(snap: DiscogsSnapshot): Anuncio[] {
  return Object.entries(snap.listings).map(([id, l]) => ({ id: Number(id), status: l.status, rel: l.rel, cat: l.cat, ext: l.ext, posted: l.posted }));
}

// ── barrido ─────────────────────────────────────────────────────────

const recorta = <T>(a: T[], n = 300) => a.slice(0, n);

export async function runBarridoCanales(env: CanalesEnv, opts: { force?: boolean; discogs429?: boolean } = {}): Promise<any> {
  const mode = await getCanalesMode(env);
  if (mode === 'off') return { skipped: 'off' };
  const snap = await loadSnapshot(env);
  if (!snap || snap.source !== 'api') return { skipped: 'sin_snapshot_api' };
  const sample = Object.values(snap.listings)[0];
  if (!sample || sample.rel === undefined) return { skipped: 'snapshot_sin_release' };   // el primero tras desplegar aún no los trae
  const last = await readJson<any>(env, BARRIDO_LAST_KEY);
  if (!opts.force && last?.snapshot_at === snap.taken_at && !(mode === 'live' && last?.quedan > 0)) return { skipped: 'mismo_snapshot' };

  const [variantes, enl, metas] = await Promise.all([
    todasLasVariantes(env),
    cargaEnlaces(env.SYNC_STATE),
    listItemMetas(env as any).catch(() => []),
  ]);
  const ebay: Record<string, string> = {};
  for (const m of metas) ebay[m.sku] = m.s;
  const plan = planBarrido(variantes, anunciosDelSnapshot(snap), enl, ebay);

  const hechos: any[] = [];
  let quedan = 0;
  let parado: string | undefined;
  if (mode === 'live' && !opts.discogs429) {
    const skus = [...new Set([
      ...plan.retirar.map((x) => x.sku), ...plan.reactivar.map((x) => x.sku), ...plan.copiar.map((x) => x.sku),
      ...plan.ebay_retirar.map((x) => x.sku), ...plan.ebay_reincluir.map((x) => x.sku),
    ])];
    const dups = plan.duplicados;
    quedan = skus.length + dups.length;
    for (const sku of skus) {
      if (hechos.length >= BARRIDO_MAX_ACCIONES) break;
      const r = await aplicaStock(env, sku, 'barrido', { mode });
      hechos.push(r); quedan--;
      if (/\b429\b/.test(r.error || '')) { parado = 'discogs_429'; break; }
    }
    for (const d of dups) {
      if (parado || hechos.length >= BARRIDO_MAX_ACCIONES || !env.DISCOGS_TOKEN) break;
      try {
        const keep = await getListing(env.DISCOGS_TOKEN, d.keep);
        if (keep.status !== 'For Sale') { hechos.push({ sku: d.sku, duplicado: 'keep_no_for_sale', keep: d.keep }); quedan--; continue; }
        const r: any = { sku: d.sku, keep: d.keep, a_draft: [] as number[] };
        for (const id of d.retirar) {
          const l = await getListing(env.DISCOGS_TOKEN, id);
          if (l.status !== 'For Sale') continue;
          await updateListingStatus(env.DISCOGS_TOKEN, id, 'Draft');
          await env.SYNC_STATE.put(`listing:${id}`, JSON.stringify({ sku: d.sku, status: 'Draft' }));
          r.a_draft.push(id);
        }
        await env.SYNC_STATE.put(`sku:${d.sku}`, JSON.stringify({ listing_id: d.keep, status: 'For Sale', synced_at: new Date().toISOString() }));
        hechos.push(r); quedan--;
      } catch (e: any) {
        const msg = e?.message || String(e);
        hechos.push({ sku: d.sku, error: msg });
        if (/\b429\b/.test(msg)) { parado = 'discogs_429'; break; }
      }
    }
  }

  const counts = Object.fromEntries(Object.entries(plan).map(([k, a]) => [k, (a as any[]).length]));
  const summary = {
    at: new Date().toISOString(), mode, snapshot_at: snap.taken_at,
    variantes: variantes.length, anuncios: snap.count, counts, quedan, ...(parado ? { parado } : {}),
    hechos,
    plan: Object.fromEntries(Object.entries(plan).map(([k, a]) => [k, recorta(a as any[])])),
  };
  await env.SYNC_STATE.put(BARRIDO_LAST_KEY, JSON.stringify(summary));
  return { ...summary, plan: undefined };
}

// ── endpoints (Bearer BOOTSTRAP_AUTH_SECRET) ────────────────────────

const json = (d: any, status = 200) => new Response(JSON.stringify(d), { status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } });
const bearerOk = (request: Request, env: { BOOTSTRAP_AUTH_SECRET?: string }) => {
  const m = (request.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  return Boolean(m && env.BOOTSTRAP_AUTH_SECRET && m[1] === env.BOOTSTRAP_AUTH_SECRET);
};

/** GET/POST ?action=canales-mode  body {"mode":"off"|"dry"|"live"} */
export async function handleCanalesMode(request: Request, env: CanalesEnv & { BOOTSTRAP_AUTH_SECRET?: string }): Promise<Response> {
  if (!bearerOk(request, env)) return json({ error: 'unauthorized' }, 401);
  if (request.method === 'POST') {
    let b: any = {}; try { b = await request.json(); } catch { /* */ }
    if (!['off', 'dry', 'live'].includes(b?.mode)) return json({ error: 'mode must be off, dry or live' }, 400);
    await env.SYNC_STATE.put(CANALES_MODE_KEY, b.mode);
  }
  return json({ mode: await getCanalesMode(env) });
}

/** GET ?action=canales-barrido → último plan. POST → pasa ahora (respeta el modo). */
export async function handleCanalesBarrido(request: Request, env: CanalesEnv & { BOOTSTRAP_AUTH_SECRET?: string }): Promise<Response> {
  if (!bearerOk(request, env)) return json({ error: 'unauthorized' }, 401);
  if (request.method === 'POST') {
    try { await runBarridoCanales(env, { force: true }); } catch (e: any) { return json({ error: e?.message || String(e) }, 502); }
  }
  return json(await readJson<any>(env, BARRIDO_LAST_KEY) || { empty: true });
}

/** POST ?action=canales-aplica  body {"sku":"X"} → reglas B para ese SKU (respeta el modo). */
export async function handleCanalesAplica(request: Request, env: CanalesEnv & { BOOTSTRAP_AUTH_SECRET?: string }): Promise<Response> {
  if (!bearerOk(request, env)) return json({ error: 'unauthorized' }, 401);
  let b: any = {}; try { b = await request.json(); } catch { /* */ }
  const sku = String(b?.sku || '').trim();
  if (!sku) return json({ error: 'sku required' }, 400);
  return json(await aplicaStock(env, sku, 'admin'));
}
