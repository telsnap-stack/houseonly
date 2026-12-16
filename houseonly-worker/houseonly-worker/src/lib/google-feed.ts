// ── FEED DE GOOGLE MERCHANT CENTER ──────────────────────────────────
//
// RSS 2.0 con el namespace g: de Google Shopping. Un item por disco que se
// puede comprar YA: producto ACTIVE con stock > 0 y sin el tag `forthcoming`.
// Es la misma regla con la que la rejilla principal esconde lo que no se vende
// en el momento: los pre-orders llevan `forthcoming`, y los request/backorder
// tienen stock 0.
//
// Se genera recorriendo la Admin API (status:active, paginada) y se guarda en
// SYNC_STATE (`google:feed`, con fecha y recuento en los metadatos). El GET
// sirve de KV; si no hay nada, genera en el momento. Lo regenera el cron
// diario de las 06:00 y, a mano, POST ?action=google-feed-rebuild.
//
// Decisiones (docs/sessions/2026-10-09-google-merchant.md):
//   - g:link usa el SLUG del sitio (makeReleaseSlug de lib/ficha-seo.mjs, la
//     misma copia que scripts/prerender.mjs, con el SKU de la primera variante), NO el handle:
//     /products/<handle>/ sirve la portada, no la ficha (comprobado en prod).
//   - g:google_product_category 543523 = "Media > Music & Sound Recordings >
//     Records & LPs" (taxonomia oficial de Google, version 2021-09-21; no hay
//     una hoja "Vinyl").
//   - g:identifier_exists = no solo si no hay GTIN ni marca: con marca + MPN
//     Google pide omitirlo.
//   - g:shipping_weight = el peso de la variante en Shopify (inventoryItem.measurement,
//     ya incluye el embalaje: 450 g un LP, 900 g un 2LP...). Google lo exige cuando
//     el envio se calcula por peso, y sin el los productos salen "Not approved"
//     (nov 2026: 1.265 de 1.265). Si una variante no tiene peso, se omite la etiqueta.
//   - g:price = el precio del MERCADO DE ESPAÑA (contextualPricing, IVA
//     incluido), no el precio base de la variante. El feed solo apunta a paises
//     de la UE y Google exige alli el precio con IVA, igual que la ficha y el
//     checkout (dic 2026: la cuenta suspendida por Misrepresentation con el feed
//     a 17,99 y el checkout a 21,77). Si Shopify no devuelve precio de mercado
//     en euros, va el base: nunca un precio inventado.
//   - g:link lleva `?country=ES`: Googlebot rastrea desde EE. UU. y la tienda
//     enseña el precio segun el pais del visitante (src/pais.mjs); con el
//     parametro ve el mismo precio que anuncia el feed.

//   - Solo entran discos con FICHA PROPIA. Dos ediciones con el mismo artista y
//     titulo comparten slug y solo una tiene pagina: el enlace de la otra abria
//     un disco distinto, con otro precio (dic 2026: 9 items, 7 con precio malo).
//     Manda /fichas.json, que escribe el prerender: lo que esta publicado de
//     verdad. Asi tampoco entra un disco dado de alta despues del ultimo build,
//     cuya URL aun sirve la portada. Si no se puede leer, se aplica la misma
//     regla de reparto sobre el catalogo activo (repartoDeFichas).

import { shopifyAdminGraphQL, type ShopifyAdminEnv } from './shopify-admin';
import { makeReleaseSlug, repartoDeFichas } from './slug';
import { descripcionDeProducto } from './html-text.mjs';

export interface GoogleFeedEnv extends ShopifyAdminEnv {
  SYNC_STATE: KVNamespace;
  /** Origen de /fichas.json. Sin definir, la web de produccion. */
  FICHAS_ORIGIN?: string;
}

export const GOOGLE_FEED_KEY = 'google:feed';
export const GOOGLE_PRODUCT_CATEGORY = '543523';
const SITE = 'https://houseonly.store';
/** Pais cuyo mercado pone el precio del feed (todos los de la UE comparten precio). */
export const FEED_COUNTRY = 'ES';

/** Lo que hace falta de cada producto de la Admin API. */
export interface AdminProduct {
  id?: string;
  handle: string;
  title: string;
  vendor: string;
  status?: string;
  tags: string[];
  descriptionHtml: string;
  featuredMedia?: { preview?: { image?: { url?: string } | null } | null } | null;
  variants: { nodes: Array<{
    sku: string | null; barcode: string | null; price: string; inventoryQuantity: number | null;
    /** Precio en el mercado de FEED_COUNTRY (Admin API, contextualPricing). */
    contextualPricing?: { price?: { amount?: string; currencyCode?: string } | null } | null;
    inventoryItem?: { measurement?: { weight?: { value: number; unit: string } | null } | null } | null;
  }> };
}

export interface FeedItem {
  id: string;
  title: string;
  description: string;
  link: string;
  image_link: string;
  price: string;
  brand: string;
  mpn: string;
  gtin: string;
  /** "450 g"; '' si la variante no tiene peso en Shopify. */
  shipping_weight: string;
}

export type SkipReason = 'forthcoming' | 'sin_stock' | 'sin_sku' | 'sin_imagen' | 'no_activo' | 'sin_ficha';

// ── reglas ─────────────────────────────────────────────────────────

/**
 * GTIN valido para Google: 8, 12, 13 o 14 digitos con el digito de control GS1
 * correcto. Devuelve el codigo limpio o '' si no vale.
 */
export function gtinValido(raw: string | null | undefined): string {
  const code = String(raw || '').replace(/[\s-]/g, '');
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return '';
  const digits = code.split('').map(Number);
  const check = digits.pop()!;
  // Desde la derecha (sin el de control): pesos 3, 1, 3, 1…
  let sum = 0;
  for (let i = digits.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) sum += digits[i] * w;
  return (10 - (sum % 10)) % 10 === check ? code : '';
}

/** Peso de Shopify (value + WeightUnit) → "450 g" para Google; '' si no hay peso util. */
export function pesoParaGoogle(w: { value: number; unit: string } | null | undefined): string {
  const v = Number(w?.value);
  if (!w || !Number.isFinite(v) || v <= 0) return '';
  const gramos: Record<string, number> = { GRAMS: 1, KILOGRAMS: 1000, OUNCES: 28.349523125, POUNDS: 453.59237 };
  const f = gramos[w.unit];
  if (!f) return '';
  const g = Math.round(v * f);
  return g > 0 ? `${g} g` : '';
}

const recorta = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '…');

function selloDeTags(tags: string[]): string {
  const t = (tags || []).find(x => /^label:/i.test(x));
  return t ? t.slice(t.indexOf(':') + 1).trim() : '';
}

/**
 * El precio que paga un comprador del pais del feed: el de su mercado si viene
 * en euros y es valido; si no, el precio base de la variante.
 */
export function precioDelFeed(v: { price: string; contextualPricing?: { price?: { amount?: string; currencyCode?: string } | null } | null }): number {
  const m = v.contextualPricing?.price;
  const mercado = Number(m?.amount);
  if (m?.currencyCode === 'EUR' && Number.isFinite(mercado) && mercado > 0) return mercado;
  return Number(v.price || 0);
}

/**
 * El slug de la pagina prerenderizada: SKU de la PRIMERA variante
 * (scripts/prerender.mjs), no el de la variante con stock.
 */
const slugDe = (p: AdminProduct): string =>
  makeReleaseSlug((p.vendor || '').trim(), (p.title || '').trim(), p.variants?.nodes?.[0]?.sku || '', p.tags);

/** Producto de la Admin API → item del feed, o el motivo por el que no entra. */
export function productoAItem(p: AdminProduct): FeedItem | { skip: SkipReason } {
  if (p.status && p.status !== 'ACTIVE') return { skip: 'no_activo' };
  if ((p.tags || []).includes('forthcoming')) return { skip: 'forthcoming' };
  const variantes = p.variants?.nodes || [];
  const conStock = variantes.find(v => (v.inventoryQuantity ?? 0) > 0);
  if (!conStock) return { skip: 'sin_stock' };
  const sku = (conStock.sku || '').trim();
  if (!sku) return { skip: 'sin_sku' };
  const image = p.featuredMedia?.preview?.image?.url || '';
  if (!image) return { skip: 'sin_imagen' };

  // Como parseProduct: el vendor por defecto de Shopify no es un artista.
  const vendor = (p.vendor || '').trim();
  const artista = vendor === 'House Only' ? '' : vendor;
  const titulo = (p.title || '').trim();
  const title = recorta(artista ? `${artista} – ${titulo}` : titulo, 150);
  const texto = descripcionDeProducto(p.descriptionHtml || '').texto;
  const slug = slugDe(p);

  return {
    id: sku,
    title,
    description: recorta(texto || title, 5000),
    link: `${SITE}/products/${slug}/?country=${FEED_COUNTRY}`,
    image_link: image,
    price: `${precioDelFeed(conStock).toFixed(2)} EUR`,
    brand: selloDeTags(p.tags),
    mpn: sku,
    gtin: gtinValido(conStock.barcode),
    shipping_weight: pesoParaGoogle(conStock.inventoryItem?.measurement?.weight),
  };
}

// ── XML ────────────────────────────────────────────────────────────

export function escapeXml(s: string): string {
  return String(s ?? '')
    // Caracteres que XML 1.0 no admite ni escapados.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function itemXml(it: FeedItem): string {
  const campo = (k: string, v: string) => `      <g:${k}>${escapeXml(v)}</g:${k}>`;
  const lineas = [
    campo('id', it.id),
    campo('title', it.title),
    campo('description', it.description),
    campo('link', it.link),
    campo('image_link', it.image_link),
    campo('price', it.price),
    campo('availability', 'in_stock'),
    campo('condition', 'new'),
    ...(it.brand ? [campo('brand', it.brand)] : []),
    campo('mpn', it.mpn),
    ...(it.gtin ? [campo('gtin', it.gtin)] : []),
    // Con marca + MPN ya hay identificador: Google pide omitir identifier_exists
    // (si va a "no" da un warning). Solo va a "no" si no hay GTIN ni marca.
    ...(!it.gtin && !(it.brand && it.mpn) ? [campo('identifier_exists', 'no')] : []),
    campo('google_product_category', GOOGLE_PRODUCT_CATEGORY),
    campo('product_type', 'Vinyl'),
    ...(it.shipping_weight ? [campo('shipping_weight', it.shipping_weight)] : []),
  ];
  return `    <item>\n${lineas.join('\n')}\n    </item>`;
}

export function renderFeedXml(items: FeedItem[], builtAt: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>House Only</title>
    <link>${SITE}</link>
    <description>House Only — vinyl records in stock. Generated ${escapeXml(builtAt)}.</description>
${items.map(itemXml).join('\n')}
  </channel>
</rss>
`;
}

// ── generacion ─────────────────────────────────────────────────────

const PRODUCTS_QUERY = `
  query googleFeed($cursor: String) {
    products(first: 50, after: $cursor, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes {
        id handle title vendor status tags descriptionHtml
        featuredMedia { preview { image { url } } }
        variants(first: 5) { nodes { sku barcode price inventoryQuantity contextualPricing(context: { country: ${FEED_COUNTRY} }) { price { amount currencyCode } } inventoryItem { measurement { weight { value unit } } } } }
      }
    }
  }
`;

export interface FeedBuild {
  xml: string;
  builtAt: string;
  count: number;
  activos: number;
  saltados: Partial<Record<SkipReason, number>>;
  /** Vendibles que se quedan fuera por no tener ficha propia (los 50 primeros). */
  sin_ficha: { sku: string; slug: string; ficha_de: string | null }[];
  /** De donde sale el reparto: /fichas.json de la web, o la regla si no se pudo leer. */
  fichas: 'web' | 'regla';
}

/**
 * slug → handle segun la web publicada; null si no se puede leer o no es fiable.
 * Sin el fichero, Pages sirve la portada con un 200: por eso se exige JSON, y
 * que cubra al menos la mitad de `minimo` (un reparto a medias vaciaria el feed).
 */
export async function leeFichas(env: GoogleFeedEnv, minimo: number): Promise<Map<string, string> | null> {
  try {
    const r = await fetch(`${env.FICHAS_ORIGIN || SITE}/fichas.json`, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const d = await r.json() as { fichas?: Record<string, string> };
    const fichas = new Map(Object.entries(d?.fichas || {}));
    return fichas.size > 0 && fichas.size >= minimo / 2 ? fichas : null;
  } catch {
    return null;
  }
}

export async function buildGoogleFeed(env: GoogleFeedEnv): Promise<FeedBuild> {
  const vendibles: { item: FeedItem; handle: string; slug: string }[] = [];
  const catalogo: { slug: string; id: string; handle: string }[] = [];
  const saltados: Partial<Record<SkipReason, number>> = {};
  let activos = 0;
  let cursor: string | null = null;
  // 50 por pagina y 5 variantes: lejos del tope de coste de 1000 por consulta de
  // la Admin API (el catalogo tiene como mucho 2 variantes por disco).
  for (let page = 0; page < 120; page++) {          // 120 x 50: un tope, no un limite esperado
    const r = await shopifyAdminGraphQL(env, PRODUCTS_QUERY, { cursor });
    if (r.errors?.length) throw new Error(`Admin API: ${r.errors[0].message}`);
    const conn = r.data?.products;
    for (const p of conn?.nodes || []) {
      activos++;
      const slug = slugDe(p);
      catalogo.push({ slug, id: p.id || '', handle: p.handle });
      const it = productoAItem(p);
      if ('skip' in it) saltados[it.skip] = (saltados[it.skip] || 0) + 1;
      else vendibles.push({ item: it, handle: p.handle, slug });
    }
    if (!conn?.pageInfo?.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }

  const web = await leeFichas(env, activos);
  const fichas = web || new Map([...repartoDeFichas(catalogo).fichas].map(([slug, p]) => [slug, p.handle]));
  const items: FeedItem[] = [];
  const sinFicha: FeedBuild['sin_ficha'] = [];
  for (const v of vendibles) {
    if (fichas.get(v.slug) === v.handle) items.push(v.item);
    else sinFicha.push({ sku: v.item.id, slug: v.slug, ficha_de: fichas.get(v.slug) ?? null });
  }
  if (sinFicha.length) saltados.sin_ficha = sinFicha.length;

  const builtAt = new Date().toISOString();
  return {
    xml: renderFeedXml(items, builtAt), builtAt, count: items.length, activos, saltados,
    sin_ficha: sinFicha.slice(0, 50), fichas: web ? 'web' : 'regla',
  };
}

/** Genera y guarda en KV. Devuelve el resumen (sin el XML). */
export async function rebuildGoogleFeed(env: GoogleFeedEnv): Promise<Omit<FeedBuild, 'xml'>> {
  const b = await buildGoogleFeed(env);
  await env.SYNC_STATE.put(GOOGLE_FEED_KEY, b.xml, {
    metadata: { builtAt: b.builtAt, count: b.count, activos: b.activos, saltados: b.saltados },
  });
  const { xml: _xml, ...resumen } = b;
  return resumen;
}

// ── handlers ───────────────────────────────────────────────────────

function xmlRes(xml: string, builtAt: string, count: number): Response {
  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
      'X-Feed-Built-At': builtAt,
      'X-Feed-Items': String(count),
    },
  });
}

/** GET ?action=google-feed — publico. De KV; si no hay, se genera ahora. */
export async function handleGoogleFeed(env: GoogleFeedEnv): Promise<Response> {
  const { value, metadata } = await env.SYNC_STATE.getWithMetadata<{ builtAt: string; count: number }>(GOOGLE_FEED_KEY);
  if (value) return xmlRes(value, metadata?.builtAt || '', metadata?.count ?? 0);
  const b = await buildGoogleFeed(env);
  await env.SYNC_STATE.put(GOOGLE_FEED_KEY, b.xml, {
    metadata: { builtAt: b.builtAt, count: b.count, activos: b.activos, saltados: b.saltados },
  });
  return xmlRes(b.xml, b.builtAt, b.count);
}

/** POST ?action=google-feed-rebuild — Bearer admin. */
export async function handleGoogleFeedRebuild(env: GoogleFeedEnv, autorizado: boolean): Promise<Response> {
  const json = (d: unknown, status = 200) => new Response(JSON.stringify(d), {
    status, headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
  });
  if (!autorizado) return json({ error: 'unauthorized' }, 401);
  try {
    return json({ ok: true, ...(await rebuildGoogleFeed(env)) });
  } catch (e: any) {
    return json({ ok: false, error: e?.message || String(e) }, 502);
  }
}
