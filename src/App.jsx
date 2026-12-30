import { useState, useRef, useEffect, useMemo, createContext, useContext, useCallback } from "react";
// Fase 4 (docs/entities.md): cabeceras y formato de los metafields de entidad.
// Es el MISMO modulo que usan el script de definiciones y el backfill, no una
// copia: Vite resuelve el .ts del worker y lo mete en el bundle.
import { csvHeader, labelFromTags, entityCsvColumns } from "../houseonly-worker/houseonly-worker/src/lib/entity-metafields.ts";
// Ligaduras de PDF: misma regla que el worker, no una copia. Ver lib/ligatures.ts.
import { normalizeLigatures, suspectLigatureDamage } from "../houseonly-worker/houseonly-worker/src/lib/ligatures.ts";
import { htmlToText, descripcionDeProducto } from "../houseonly-worker/houseonly-worker/src/lib/html-text.mjs";
import { gramosDesdeFormato } from "../houseonly-worker/houseonly-worker/src/lib/vinyl-weight.mjs";
import { eanDeDistribuidor } from "../houseonly-worker/houseonly-worker/src/lib/gtin.mjs";
import { trackNameFromFilename } from "../houseonly-worker/houseonly-worker/src/lib/track-names.mjs";
// Las mismas reglas que el worker para elegir que se sube de un promopack (descarga manual).
import { eligeFicheros, PARTE_MAX_BYTES, base as baseFichero } from "../houseonly-worker/houseonly-worker/src/lib/listen-ficheros.mjs";
import { makeSlug, artistaDeVendor, tituloFicha, metaDeTags, relacionadas, consultasRelacionadas, bloqueFichaHtml } from "../houseonly-worker/houseonly-worker/src/lib/ficha-seo.mjs";
import { POLICY_PAGES, CONTACT_LINKS, BUSINESS, BUSINESS_LINE, ABOUT_PAGE, TAX_NOTE, policyPageFor } from "./policies.mjs";
// Rechazos del tab Pre-order: el mismo modulo que guarda el worker.
import { parseDistributorEmail, parseDbhEmail, parseSubwaxEmail, rdHtmlToText, rdCleanDropbox, decodeHtmlEntities, RD_DIGEST_PRESALES, MAIL_DIGEST, MAIL_REVISION, MAIL_ORDER, FUENTES_REENVIO, RD_GBP_EUR } from "../houseonly-worker/houseonly-worker/src/lib/distributor-email.mjs";
// Señales de pedido de TV (confirmacion + shelf list) y DBH: lib/order-signals.mjs.
import { parseTvOrderSignal, parseDbhOrder } from "../houseonly-worker/houseonly-worker/src/lib/order-signals.mjs";
import { clasificaFilas, fechaCorta, DIAS_RECHAZO_TEMPORAL, indiceTienda, buscaEnTienda, esPedidoAntiguo, DIAS_PEDIDO_ANTIGUO } from "../houseonly-worker/houseonly-worker/src/lib/preorder-rechazos.mjs";
import { clausulasDeSeccion, partesDeBusqueda } from "./catalogo.mjs";
import { paisDeUrl, paisDeTraza, conContexto, notaDelCarrito, PAIS_POR_DEFECTO, paisGuardado, guardaPais, opcionesDePais, urlSinPais, notaDelSelector, jsonLdConPrecio, paisesDeShopify, guardaPaises, resuelvePais, seVendeEn, CONSULTA_PAISES, nombreDePais } from "./pais.mjs";
import { formatoPrecio } from "./precio.mjs";
import { lineaDeVariante, guardaCarrito, sacaCarrito } from "./carrito.mjs";
import { creaCarrito } from "../houseonly-worker/houseonly-worker/src/lib/carrito.mjs";
import { codigoTrabajoWs, urlBookmarkletWs } from "./wsBookmarklet.mjs";
import { tvKey, parseTvInvoiceLines, tvEsDnb } from "./tvInvoice.mjs";
import { indiceFichas, buscaDuplicado, duplicadosEnLote, prioridad as prioridadFuente } from "./duplicados.mjs";
import { filasBloqueadas, bloqueoListen, esCsvDePruebas, resumenCarga, filasSinGenero } from "./preorder-listen.mjs";
import { GIFT_CARD, esTarjetaRegalo, sinTarjetas, esRutaTarjeta, importeDeVariante, saldoEnEuros, portadaDe } from "./giftcard.mjs";
import { GENRES, generosDeSeccion, pildorasDeSeccion, genreTag, generoDeTags, resolveGenre, clasificaValor, tagGeneroLibre } from "../houseonly-worker/houseonly-worker/src/lib/genres.mjs";

const S = {
  bg:'#080808', surf:'#111', border:'#1e1e1e',
  text:'#efefef', muted:'#585858', accent:'#c8ff00', danger:'#ff4040',
};

// ── SHOPIFY ────────────────────────────────────────────────────
const SHOPIFY = {
  domain: 'house-only-2.myshopify.com',
  token:  import.meta.env.VITE_SHOPIFY_TOKEN || '3edf470af24f9bd4b81bca274121eec4',
  api:    '2024-01',
};

// Pais del visitante (src/pais.mjs): `?country=XX` de la URL, si no el que
// eligio en el selector "Ship to", si no el trace de Cloudflare, y si nada
// responde España. Se resuelve UNA vez por visita y todas las consultas de la
// Storefront API lo esperan: Shopify da el importe y la moneda de ese pais.
let paisPromesa = null;
let paisResuelto = '';
let paisSinVenta = ''; // el detectado, si la tienda no vende alli
const enNavegador = typeof window !== 'undefined';
const almacenLocal = () => { try { return enNavegador ? window.localStorage : null; } catch { return null; } };
function paisDelVisitante() {
  if (!paisPromesa) {
    const { lista } = paisesDeShopify(almacenLocal());
    // Un pais de la URL o guardado al que no se vende (el antiguo "Other
    // country", por ejemplo) no cuenta: manda el detectado.
    const fijado = [enNavegador ? paisDeUrl(window.location.search) : '', paisGuardado(almacenLocal())]
      .find(c => seVendeEn(c, lista));
    paisPromesa = (fijado
      ? Promise.resolve(fijado)
      : fetch('/cdn-cgi/trace', { cache: 'no-store', signal: AbortSignal.timeout(2500) })
          .then(r => (r.ok ? r.text() : ''))
          .then(t => paisDeTraza(t) || PAIS_POR_DEFECTO)
          .catch(() => PAIS_POR_DEFECTO)
    ).then(c => {
      const { pais, sinVenta } = resuelvePais(c, lista);
      paisResuelto = pais; paisSinVenta = sinVenta;
      return pais;
    });
  }
  return paisPromesa;
}

// "€16.99", "MX$304.00": el importe y la moneda que dio Shopify para ese pais.
const precioDe = (r) => formatoPrecio(r?.price, r?.currency, paisResuelto);

// La lista de paises de hoy, una vez por visita como mucho (cache de un dia).
let paisesPromesa = null;
function paisesDelSelector() {
  const { lista, fresca } = paisesDeShopify(almacenLocal());
  if (fresca) return Promise.resolve(lista);
  paisesPromesa ||= shopifyQuery(CONSULTA_PAISES).then(d => guardaPaises(almacenLocal(), d) || lista).catch(() => lista);
  return paisesPromesa;
}

// Selector "Ship to" (pie y carrito). El pais detectado es solo su valor por
// defecto: el visitante lo ve y lo cambia, como en las tiendas grandes. Al
// cambiarlo se guarda, se quita `?country=` de la URL (si no, mandaria la URL)
// y se recarga: todos los precios de la pagina salen de consultas ya hechas con
// el pais anterior. El carrito vive en memoria: pasa la recarga en
// sessionStorage y vuelve con los precios nuevos (src/carrito.mjs).
function ShipTo({ style, cart }) {
  const [pais, setPais] = useState(paisResuelto);
  useEffect(() => { let vivo = true; paisDelVisitante().then(c => { if (vivo) setPais(c); }); return () => { vivo = false; }; }, []);
  const [lista, setLista] = useState(() => paisesDeShopify(almacenLocal()).lista);
  useEffect(() => { let vivo = true; paisesDelSelector().then(l => { if (vivo) setLista(l); }); return () => { vivo = false; }; }, []);
  if (!pais) return null;
  const { ue, fuera } = opcionesDePais(lista);
  const elige = (e) => {
    const nuevo = e.target.value;
    if (!nuevo || (nuevo === pais && !paisSinVenta)) return;
    if (!guardaPais(almacenLocal(), nuevo)) return;
    if (cart?.length) guardaCarrito(window.sessionStorage, cart);
    window.location.replace(urlSinPais(window.location.href));
  };
  return (
    <label style={{ display:'inline-flex', alignItems:'center', gap:6, fontSize:10, color:S.muted, letterSpacing:1, ...style }}>
      <span style={{ textTransform:'uppercase', letterSpacing:1.5, fontSize:9 }}>Ship to</span>
      <select value={paisSinVenta ? '' : pais} onChange={elige} aria-label="Ship to country"
        style={{ background:'#080808', color:S.muted, colorScheme:'dark', border:`1px solid ${S.border}`, borderRadius:2, padding:'3px 6px', fontSize:10, letterSpacing:1, fontFamily:'inherit', maxWidth:170, cursor:'pointer' }}>
        {paisSinVenta && <option value="" disabled>{nombreDePais(paisSinVenta)} (not available)</option>}
        <optgroup label="European Union">
          {ue.map(p => <option key={p.codigo} value={p.codigo}>{p.nombre}</option>)}
        </optgroup>
        <optgroup label="Rest of the world">
          {fuera.map(p => <option key={p.codigo} value={p.codigo}>{p.nombre}</option>)}
        </optgroup>
      </select>
      <span>· {notaDelSelector(pais)}</span>
    </label>
  );
}

// La ficha servida lleva en el JSON-LD el precio de la UE en euros. Si al
// visitante se le pinta otro importe u otra moneda, el JSON-LD de la pagina
// montada se pone al mismo, para que la pagina no diga dos precios.
function sincronizaJsonLd(r) {
  if (typeof document === 'undefined') return;
  for (const b of document.querySelectorAll('script[type="application/ld+json"]')) {
    const nuevo = jsonLdConPrecio(b.textContent, r.price, r.currency || 'EUR', r.catalog);
    if (nuevo) b.textContent = nuevo;
  }
}

async function shopifyQuery(query, variables={}) {
  const pais = await paisDelVisitante();
  const resp = await fetch(
    `https://${SHOPIFY.domain}/api/${SHOPIFY.api}/graphql.json`,
    { method:'POST', headers:{ 'Content-Type':'application/json', 'X-Shopify-Storefront-Access-Token':SHOPIFY.token }, body:JSON.stringify({ query: conContexto(query, pais), variables }) }
  );
  const data = await resp.json();
  if (data.errors) throw new Error(data.errors[0].message);
  return data.data;
}

const GENRE_TAGS = ['Detroit House','Chicago House','Afro House','Soulful House','Acid House','Disco House','Tech House','Deep House','House','Electronic','Nu-Disco','Funk','Soul','Jazz','Electronica','Ambient','Techno','Drum & Bass','Breakbeat','Reggae','Dub','Hip Hop','R&B'];
const SKIP_TAGS  = ['vinyl','house','kudos',...GENRE_TAGS.map(g=>g.toLowerCase())];

// ── SLUG (industry-standard SEO-friendly URLs: artist-title) ───
// makeSlug vive en lib/ficha-seo.mjs: la misma copia que usan
// scripts/prerender.mjs y el worker.

// Extract genre/year/label from a product's Shopify tags. Used by both the
// full product parser (for cards) and the lite metadata parser (for filter
// pills). Keeping the logic in one place ensures filters and cards always
// agree on what genre/year/label a product belongs to.
function extractTagMeta(tags) {
  tags = tags || [];
  // A tag is "structural" (never a genre or a free-text label) if it's a
  // key:value tag (source:, label:, release:, …), a bare flag (forthcoming),
  // a 4-digit year, a SKIP_TAGS entry, or a format/marker token. Genre comes
  // from the GENRE_TAGS whitelist first; the free-text fallback only considers
  // NON-structural tags, so technical tags (source:ws, forthcoming, release:…)
  // can never leak into the Genre or Label fields. If nothing qualifies the
  // field is left blank rather than showing a junk tag.
  const isStructural = (t) =>
    /:/.test(t) ||                                    // any key:value tag (source:, label:, release:, …)
    /^\d{4}$/.test(t) ||                              // year
    /^forthcoming$/i.test(t) ||                       // pre-order flag
    SKIP_TAGS.some(s => s.toLowerCase() === t.toLowerCase()) ||
    /^(12|excl|lp|ep|single|vinyl|kudos)/i.test(t);   // format / marker tokens
  // El genero sale de su tag canonico y de ningun otro sitio. El fallback de
  // "coge el primer tag no estructural" es lo que llenaba el desplegable de
  // "blue", "Carl Craig" y "Dark D": un disco sin genero se queda SIN genero.
  const genre = generoDeTags(tags)?.label || '';
  const year = parseInt(tags.find(t => /^\d{4}$/.test(t)) || '0');
  // Mismo criterio para el sello: el tag `label:` o nada. Era la misma linea la
  // que colaba generos en el desplegable de sellos.
  const label = tags.find(t => t.toLowerCase().startsWith('label:'))?.slice(6).trim() || '';
  return { genre, year, label };
}

function parseProduct({ node }) {
  const v    = node.variants.edges[0]?.node;
  const img  = node.images.edges[0]?.node;
  const tags = node.tags || [];
  const { genre, year, label } = extractTagMeta(tags);
  const bodyHtml = node.descriptionHtml || '';
  // El mismo paso a texto que usa el prerender: quitar etiquetas Y decodificar
  // entidades. Hacerlo solo a medias es lo que imprimia "&amp;" en la ficha.
  // Las tres reglas de limpieza viven en el modulo compartido, para que la ficha
  // y el prerender digan lo mismo del mismo disco sin reimportar nada.
  const limpia = descripcionDeProducto(bodyHtml);
  const desc  = limpia.texto;
  // Vendor holds the artist. Blank-artist imports get Shopify's default (the
  // shop name "House Only") — that exact value is the bug and must never show
  // as an artist. Treat it as no-artist (blank) so it can be corrected in
  // Shopify; never display the store name. La regla es la de ficha-seo.mjs:
  // antes, aqui se sacaba un artista de la descripcion y el slug de la tarjeta
  // dejaba de casar con la pagina prerenderizada.
  const artist = artistaDeVendor(node.vendor);
  let tracks = [];
  const tracksMatch = bodyHtml.match(/<script[^>]+id="tracks"[^>]*>([\s\S]*?)<\/script>/);
  if (tracksMatch) { try { tracks = JSON.parse(tracksMatch[1]); } catch {} }

  const descTracks = limpia.cortesDelTexto;
  const catalog = v?.sku||'';
  const title = node.title||'';
  // Forthcoming/pre-order support: the `forthcoming` tag marks a release that
  // hasn't arrived yet (listed from a distributor's pre-sale feed). A
  // `release:YYYY-MM-DD` tag carries the expected street date. Both are read
  // off the raw tags, which we now expose on the record so isForthcoming() and
  // the pre-order UI can use them without re-fetching.
  const releaseTag = tags.find(t => /^release:/i.test(t));
  const releaseDate = releaseTag ? releaseTag.slice(releaseTag.indexOf(':') + 1).trim() : '';
  // Multi-variant support (Deep Jungle colour editions: Black / Coloured).
  // Most of the catalogue is single-variant ("Default Title") — for those the
  // variants array has one entry and everything renders as before. The record
  // keeps first-variant price/stock/shopifyVariantId so cards, quick-add and
  // legacy code paths are untouched; only the Modal offers the variant choice.
  const variants = (node.variants.edges || []).map(e => ({
    id: e.node.id, sku: e.node.sku || '',
    option: e.node.title || 'Default Title',
    price: parseFloat(e.node.price?.amount || 0), currency: e.node.price?.currencyCode || 'EUR',
    stock: e.node.quantityAvailable ?? 0,
  }));
  return {
    id: node.id, handle: node.handle || '', shopifyVariantId: v?.id, variants,
    title, artist, label,
    catalog, genre, year,
    slug: makeSlug(artist, title, catalog, tags),
    month: new Date().getMonth()+1,
    price: parseFloat(v?.price?.amount||18.99), currency: v?.price?.currencyCode || 'EUR',
    stock: v?.quantityAvailable??10,
    coverUrl: img?.url||null, tracks, descTracks, desc, g:'135deg,#1a1a2e,#16213e',
    tags, releaseDate,
    // Solo el tag: lo usa el texto de la ficha (lib/ficha-seo.mjs), que tiene
    // que decir lo mismo que el prerender. La UI de pre-order va por
    // isForthcoming(), que ademas mira las fases.
    forthcoming: metaDeTags(tags).forthcoming,
    isGiftCard: esTarjetaRegalo(node),
    // Alta en Shopify (ISO DateTime). Solo lo usa forthcomingPhase() para
    // caducar los pre-orders que no traen fecha de salida.
    createdAt: node.createdAt || '',
  };
}

// Generos fuera de la tabla con 10+ discos activos (worker, recalculo diario:
// lib/generos-extra.ts). Una peticion por visita; si falla, ninguno.
let generosExtraPromesa = null;
function generosExtra() {
  if (!generosExtraPromesa) generosExtraPromesa = fetch(`${WORKER_URL}?action=generos-extra`)
    .then(r => (r.ok ? r.json() : { generos: [] }))
    .then(d => (Array.isArray(d?.generos) ? d.generos : []))
    .catch(() => []);
  return generosExtraPromesa;
}

// ¿Hay al menos un disco con este tag en esta seccion? Cache por sesion; si la
// consulta falla, false: ante la duda la pildora no sale.
const hayDiscosCache = new Map();
function hayDiscosEnSeccion(tag, { forthcoming = false, dnb = false } = {}) {
  const k = clausulasDeSeccion({ filterTags: [tag], forthcoming, dnb }).join(' AND ');
  if (!hayDiscosCache.has(k)) {
    hayDiscosCache.set(k, shopifyQuery(`{ products(first: 1, query: ${JSON.stringify(k)}) { edges { node { id } } } }`)
      .then(d => (d?.products?.edges?.length || 0) > 0)
      .catch(() => false));
  }
  return hayDiscosCache.get(k);
}

async function fetchShopifyProducts({ cursor=null, sortKey='CREATED_AT', reverse=true, filterTags=[], forthcoming=false, dnb=false } = {}) {
  const after = cursor ? `, after: "${cursor}"` : '';
  const clauses = clausulasDeSeccion({ filterTags, forthcoming, dnb });
  const queryArg = `, query: ${JSON.stringify(clauses.join(' AND '))}`;
  const sortArg = `, sortKey: ${sortKey}, reverse: ${reverse ? 'true' : 'false'}`;
  const data = await shopifyQuery(`{
    products(first: 24${after}${sortArg}${queryArg}) {
      pageInfo { hasNextPage endCursor }
      edges {
        cursor
        node {
          id handle title vendor descriptionHtml tags createdAt isGiftCard productType
          variants(first:5) { edges { node { id title sku price { amount currencyCode } quantityAvailable } } }
          images(first:1) { edges { node { url } } }
        }
      }
    }
  }`);
  const { pageInfo } = data.products;
  const edges = sinTarjetas(data.products.edges);
  return { products: edges.map(parseProduct), cursors: edges.map(e => e.cursor), hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor };
}

// Server-side free-text search via the Storefront API's `search` endpoint.
// Used when the customer types in the search box — searches the WHOLE catalog,
// not just the records currently loaded into memory.
//
// Differences vs fetchShopifyProducts:
//   - `search` endpoint returns Product | Page | Article; we filter to Product
//   - Results are sorted by relevance, not by CREATED_AT/PRICE (sort is
//     intentionally ignored when searching — relevance wins)
//   - `prefix: LAST` enables partial-word match on the final term, so typing
//     "moody" matches "moodymann" without waiting for the full word
//   - Filter tags ARE still applied if present, so "year=2024 + search=detroit"
//     narrows correctly
//
// Note: server-side search uses Shopify's relevance scoring which indexes
// title, vendor, tags, product_type, and metafields exposed to search.
// Description body is NOT searched by default.
async function fetchShopifyProductSearch({ cursor=null, searchTerm='', filterTags=[], dnb=false, forthcoming=false } = {}) {
  if (!searchTerm.trim()) {
    // Caller should not invoke us with empty term; bail safely.
    return { products: [], hasNextPage: false, endCursor: null };
  }
  const after = cursor ? `, after: "${cursor}"` : '';
  // Combine the free-text search with optional tag filters. The search-syntax
  // is space-separated AND, so we append each `tag:'X'` clause inline.
  // El tag `forthcoming` separa los dos mundos y hay que respetarlo EN AMBOS
  // sentidos: en el catalogo se excluye —un pre-order no debe salir buscando
  // entre lo que hay en stock— pero DENTRO de la seccion Forthcoming hay que
  // exigirlo. Estaba clavado a excluir, asi que buscar ahi dejaba fuera
  // exactamente lo que se estaba mirando.
  /**
   * Si el termino ENTERO es un genero —"deep house", "deephouse", "deep-house",
   * "DEEP HOUSE", "dnb"— la consulta es su tag canonico y nada mas. Escrito de
   * las cinco maneras da el mismo resultado exacto.
   *
   * Con un OR contra el texto libre no salia: Shopify parte "deep house" en dos
   * palabras y casaba con cualquier cosa que llevara "house" —un `label:Techno
   * House Connoisseurs`, un subgenero `Detroit House`, hasta 108 discos de drum
   * & bass— asi que las cinco grafias daban cinco numeros distintos.
   *
   * Si el termino no resuelve —"pampa", "fokuz", "deep house pampa"— sigue
   * siendo texto libre, igual que siempre.
   */
  const queryParts = partesDeBusqueda({ termino: searchTerm, forthcoming, filterTags });
  const combinedQuery = JSON.stringify(queryParts.join(' '));
  const data = await shopifyQuery(`{
    products(first: 24${after}, query: ${combinedQuery}) {
      pageInfo { hasNextPage endCursor }
      edges {
        cursor
        node {
          id handle title vendor descriptionHtml tags createdAt isGiftCard productType
          variants(first:5) { edges { node { id title sku price { amount currencyCode } quantityAvailable } } }
          images(first:1) { edges { node { url } } }
        }
      }
    }
  }`);
  const { pageInfo } = data.products;
  const edges = sinTarjetas(data.products.edges);
  const products = edges.map(e => parseProduct({ node: e.node }));
  return { products, cursors: edges.map(e => e.cursor), hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor };
}

// Fetch only the lightweight metadata (tags + vendor) for ALL products in the
// catalog. Used to populate filter pills (genres, years, labels) so customers
// can see the full range of options on first page load — not just the first
// 24 products that the paginated card-grid happens to have loaded.
//
// This is intentionally a separate query from fetchShopifyProducts: it skips
// images, variants, descriptionHtml etc. so the response is small and fast
// even with thousands of products. Paginates with the Storefront API maximum
// of 250 per page.

// Fetch the set of handles + variant SKUs of every LIVE product, lowercased.
// Used by the pre-order importer to auto-exclude records that already exist in
// the catalogue (an exact cat-no match would otherwise re-import a live, in-stock
// product as a stock-0 "forthcoming" pre-order). Small payload: handle + first
// variant SKU only. Returns a Set for O(1) exact-match lookup.
async function fetchLiveHandles() {
  const set = new Set();
  // Clave normalizada -> SKU tal cual esta en Shopify. "Add stock" necesita el
  // SKU EXACTO (el worker no adivina), y la factura puede escribirlo distinto
  // ("WPA-4/ UR-079" frente a "WPA-4/UR-079"). Va colgado del Set para no
  // cambiar lo que devuelve a los demas.
  set.skuReal = new Map();
  set.handleDe = new Map();
  // Titulo, artista y distribuidor de cada ficha: para ver el mismo disco con
  // el catno escrito distinto por otro distribuidor (duplicados.mjs).
  set.fichas = [];
  let cursor = null;
  let safety = 25; // up to 25 × 250 = 6250 products
  while (safety-- > 0) {
    const after = cursor ? `, after: "${cursor}"` : '';
    const data = await shopifyQuery(`{
      products(first: 250${after}) {
        pageInfo { hasNextPage endCursor }
        edges { node { handle title vendor tags variants(first: 1) { edges { node { sku } } } } }
      }
    }`);
    const { edges, pageInfo } = data.products;
    for (const e of edges) {
      // Both sides are stored ALPHANUMERIC-ONLY (rdKey), never as written. The
      // same record reaches us spelled several ways — handle "yore011ltd",
      // pre-order SKU "YORE-011LTD", a Rubadub invoice line "YORE 011 LTD" —
      // and a literal lowercase compare only matches when the spelling happens
      // to agree. That made the check look like it worked (it does, by luck,
      // for most of the 41 live source:rd products) while silently missing any
      // record whose punctuation differed. Normalizing collapses all spellings
      // onto one key. Handle AND SKU both go in: the two importers disagree on
      // how they build handles (see the note by each generator), so a record
      // may only be reachable by one of the two.
      const h = rdKey(e.node.handle);
      if (h) set.add(h);
      const skuTal = e.node.variants?.edges?.[0]?.node?.sku || '';
      const sku = rdKey(skuTal);
      if (sku) set.add(sku);
      set.fichas.push({ sku: skuTal, handle: e.node.handle, title: e.node.title, artist: e.node.vendor,
        source: ((e.node.tags || []).find(t => /^source:/i.test(t)) || '').slice(7).toLowerCase() });
      // Handle tal cual, por clave: la bandeja dice "en tienda como <handle>".
      for (const k of [h, sku].filter(Boolean)) if (!set.handleDe.has(k)) set.handleDe.set(k, e.node.handle);
      if (skuTal) for (const k of [h, sku].filter(Boolean)) {
        const v = set.skuReal.get(k);
        set.skuReal.set(k, v && v !== skuTal ? null : skuTal);   // null = ambiguo
      }
    }
    if (!pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
  }
  return set;
}

// Fetch a single product by handle. Used when adding a wishlisted item to cart
// where the record may not be in our paginated `records` array yet.
async function fetchShopifyProductByHandle(handle) {
  if (!handle) return null;
  const data = await shopifyQuery(`
    query($h: String!) {
      product(handle: $h) {
        id handle title vendor descriptionHtml tags createdAt
        variants(first:5) { edges { node { id title sku price { amount currencyCode } quantityAvailable } } }
        images(first:1) { edges { node { url } } }
      }
    }`, { h: handle });
  if (!data.product) return null;
  return parseProduct({ node: data.product });
}

// Los candidatos para "More from …" del modal: los mas recientes del artista y
// del sello, en una sola peticion. relacionadas() (lib/ficha-seo.mjs) hace el
// filtro exacto y el orden, igual que en el HTML prerenderizado.
async function fetchRelacionadas(r) {
  const { artista, sello } = consultasRelacionadas(r);
  if (!artista && !sello) return [];
  const campos = `edges { node { id handle title vendor descriptionHtml tags createdAt
        variants(first:5) { edges { node { id title sku price { amount currencyCode } quantityAvailable } } }
        images(first:1) { edges { node { url } } } } }`;
  const data = await shopifyQuery(`
    query($a: String!, $s: String!, $conA: Boolean!, $conS: Boolean!) {
      a: products(first: 50, query: $a, sortKey: CREATED_AT, reverse: true) @include(if: $conA) { ${campos} }
      s: products(first: 50, query: $s, sortKey: CREATED_AT, reverse: true) @include(if: $conS) { ${campos} }
    }`, { a: artista, s: sello, conA: !!artista, conS: !!sello });
  const nodos = [...(data.a?.edges || []), ...(data.s?.edges || [])].map(e => e.node);
  return nodos.filter(n => !esTarjetaRegalo(n)).map(n => parseProduct({ node: n }));
}

// La tarjeta regalo (src/giftcard.mjs). Consulta propia: sus variantes son
// importes, y lo que dice si se pueden comprar es `availableForSale` —una
// tarjeta no lleva inventario, asi que quantityAvailable no sirve—. null si no
// esta publicada en el canal de la tienda (en borrador, por ejemplo).
async function fetchGiftCard() {
  const data = await shopifyQuery(`
    query($h: String!) {
      product(handle: $h) {
        id handle title descriptionHtml isGiftCard productType
        variants(first:10) { edges { node { id title price { amount currencyCode } availableForSale image { url } } } }
        images(first:1) { edges { node { url } } }
      }
    }`, { h: GIFT_CARD.handle });
  const p = data.product;
  if (!p || !esTarjetaRegalo(p)) return null;
  const variants = p.variants.edges.map(e => ({
    id: e.node.id, option: e.node.title, price: parseFloat(e.node.price?.amount || 0), currency: e.node.price?.currencyCode || 'EUR',
    disponible: !!e.node.availableForSale,
    // Cada importe tiene su imagen en Shopify; la ficha la cambia con el selector.
    imagen: e.node.image?.url || null,
  }));
  return tarjetaRegalo({ id: p.id, title: p.title, descriptionHtml: p.descriptionHtml, coverUrl: p.images.edges[0]?.node?.url || null, variants });
}

// El registro con la forma que esperan la ficha y el carrito, sin nada de
// disco (ni artista, ni sello, ni formato, ni pistas).
function tarjetaRegalo({ id, title, descriptionHtml = '', coverUrl = null, variants, preview = false }) {
  const v = variants[0] || {};
  return {
    id, handle: GIFT_CARD.handle, isGiftCard: true, preview,
    title, desc: descripcionDeProducto(descriptionHtml).texto,
    variants, shopifyVariantId: v.id, price: v.price || 0, currency: v.currency || 'EUR',
    coverUrl, slug: GIFT_CARD.handle, g: '135deg,#1a1a2e,#16213e',
    artist: '', label: '', catalog: '', genre: '', year: '', tracks: [], descTracks: [], tags: [],
  };
}

// Solo fuera de produccion y solo si Shopify no la sirve (en borrador no la
// sirve): la ficha se pinta con los importes de verdad para poder revisarla en
// el preview, pero sin boton de compra. En houseonly.store nunca.
const ES_PRODUCCION = typeof window !== 'undefined' && /^(houseonly\.store|www\.houseonly\.store|houseonly\.pages\.dev)$/.test(window.location.hostname);
const TARJETA_DE_PREVIEW = () => tarjetaRegalo({
  id: 'gift-card-preview', preview: true, title: 'House Only Gift Card',
  descriptionHtml: "<p>Not sure which record they'd pick? Let them choose. The gift card is delivered by email and can be used on any order at houseonly.store. No expiry.</p>",
  // Los importes que tiene en Shopify (comprobado el 2026-10-19), con las mismas
  // imagenes, que tambien estan en public/giftcard.
  variants: [25, 75, 100].map(n => ({
    id: `preview-${n}`, option: `€${n}`, price: n, disponible: false,
    imagen: `/giftcard/giftcard-${n}.png`,
  })),
});

// Varios productos por handle, en el orden pedido (la pagina /ig respeta el del
// feed). NO con `products(query:"handle:a OR handle:b")`: `handle` no es un
// filtro de la Storefront API y la tienda lo ignora sin error —comprobado el
// 2026-10-09, devuelve 10 discos cualquiera—. Un alias de `product(handle:)`
// por disco es exacto y da null si el handle ya no existe. Lotes de 20, en
// paralelo: 137 discos en serie tardaban 3,5-7 s; a la vez, ~1,2 s.
async function fetchShopifyProductsByHandles(handles) {
  const out = new Map();
  const lotes = [];
  for (let i = 0; i < handles.length; i += 20) lotes.push(handles.slice(i, i + 20));
  await Promise.all(lotes.map(async (lote) => {
    const vars = lote.map((_, j) => `$h${j}: String!`).join(', ');
    const campos = lote.map((_, j) => `p${j}: product(handle: $h${j}) {
        id handle title vendor descriptionHtml tags createdAt
        variants(first:5) { edges { node { id title sku price { amount currencyCode } quantityAvailable } } }
        images(first:1) { edges { node { url } } }
      }`).join('\n');
    const data = await shopifyQuery(`query(${vars}) { ${campos} }`,
      Object.fromEntries(lote.map((h, j) => [`h${j}`, h])));
    lote.forEach((h, j) => { if (data[`p${j}`]) out.set(h, parseProduct({ node: data[`p${j}`] })); });
  }));
  return handles.map(h => out.get(h)).filter(Boolean);
}

// Resolve a pre-order by SLUG. Companion to the handle lookup above, for the
// direct-load path when the page carries no handle to look up: a `forthcoming`
// product created after the last deploy has no prerendered page at all
// (scripts/prerender.mjs runs at build time), so /products/<slug>/ serves the
// bare SPA shell. Pre-orders are the case that never self-heals — the main
// catalogue query excludes `forthcoming`, so the record cannot arrive in
// `records` on a later page either. Newest first, so the un-prerendered ones
// (the newest by definition) hit on the first page; a miss walks the list to
// its end rather than stopping at a fixed depth the pre-order list can outgrow
// (it is already 119 long). `safety` only guards against a pageInfo that never
// terminates, mirroring fetchLiveHandles above.
async function fetchForthcomingBySlug(slug) {
  let cursor = null;
  let safety = 40; // 40 x 24 = 960 pre-orders; a stop, not an expected limit
  while (safety-- > 0) {
    const { products, hasNextPage, endCursor } = await fetchShopifyProducts({ cursor, forthcoming: true });
    const hit = products.find(p => p.slug === slug);
    if (hit) return hit;
    if (!hasNextPage) return null;
    cursor = endCursor;
  }
  return null;
}

// ── CHECKOUT ───────────────────────────────────────────────────
async function shopifyCheckout(cartItems, session=null) {
  const lines = cartItems
    .filter(i => i.shopifyVariantId)
    .map(i => ({ merchandiseId: i.shopifyVariantId, quantity: i.qty }));
  if (!lines.length) throw new Error('No items in cart.');
  const pais = await paisDelVisitante();

  // Authenticated path: when the buyer is logged in, create the cart in the
  // Worker so it can attach the CAAPI access token (held server-side) as the
  // cart's buyerIdentity. The buyer then stays logged in through to checkout —
  // their details, saved cards and store credit carry over. The access token
  // never touches the browser.
  if (session) {
    try {
      const r = await fetch(`${WORKER_URL}?action=create-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, lines, country: pais }),
      });
      const d = await r.json();
      if (r.ok && d.checkoutUrl) {
        window.open(d.checkoutUrl, '_blank');
        return;
      }
      // If the Worker couldn't build an authenticated cart, fall through to the
      // guest path below rather than failing the purchase.
    } catch {
      // Network/Worker error → fall through to guest checkout.
    }
  }

  // Guest path (anonymous buyer, or authenticated path fell through): create
  // the cart directly via the Storefront API, exactly as before.
  // El carrito nace en el pais del selector, sea o no de la UE: el checkout abre
  // en ese pais y no en el que Shopify deduzca de la IP (lib/carrito.mjs).
  const { checkoutUrl: rawUrl, error } = await creaCarrito(shopifyQuery, { lines }, pais);
  if (error) throw new Error(error);
  if (!rawUrl) throw new Error('No checkoutUrl in response');
  window.open(rawUrl.replace('houseonly.store', 'checkout.houseonly.store'), '_blank');
}

// ── WORKER / R2 ────────────────────────────────────────────────
const WORKER_URL = import.meta.env.VITE_WORKER_URL || 'https://houseonly-worker.emontagut.workers.dev';

// Resize an image blob to fit within maxDim x maxDim, preserving aspect ratio.
// Returns the original blob untouched if it's already within bounds. Used to
// prevent Shopify's ~25 megapixel rejection (covers above ~5000px are common
// from W&S salespapers). Uses Canvas API in the browser — no server calls.
//
// quality is 0..1 for JPEG re-encoding. Default 0.92 keeps visual quality high
// while shaving plenty of bytes off the original 7000x7000+ originals.
async function resizeImageIfNeeded(blob, maxDim = 2000, quality = 0.92) {
  // Decode the image to check its real dimensions. createImageBitmap is fast
  // and doesn't need a DOM <img> element.
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    // Decode failed (corrupt image, unsupported format). Return original
    // and let the upload step handle / surface the error.
    return blob;
  }
  const { width, height } = bitmap;
  if (width <= maxDim && height <= maxDim) {
    bitmap.close?.();
    return blob; // already small enough
  }
  // Compute target dimensions preserving aspect ratio.
  const scale = Math.min(maxDim / width, maxDim / height);
  const targetW = Math.round(width * scale);
  const targetH = Math.round(height * scale);
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  bitmap.close?.();
  // Re-encode as JPEG. We always emit JPEG regardless of input type, since
  // a 2000px JPEG at q=0.92 is the right format for cover art (small + good).
  const resized = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('canvas.toBlob returned null'))),
      'image/jpeg',
      quality
    );
  });
  return resized;
}

// ── ENDPOINTS DE ADMIN DEL WORKER ─────────────────────────────
// upload, mirror, story-context y dbh-zip estaban abiertos: cualquiera podia
// escribir cualquier clave en R2 —portadas y audio de productos vivos—, gastar
// credito de Anthropic o usar el worker de proxy. Pasan a pedir el Bearer de
// admin. El secreto es el que ya se haya pegado en esta pestaña: el de Entities,
// o el que pase quien llama (Pre-order tiene el suyo). La pantalla de login
// unica llegara despues y alimentara lo mismo.
//
// Un 401 no puede quedarse en silencio: varios importers tragan los errores de
// portada y siguen. Por eso, ademas de lanzar, se avisa UNA vez por sesion.
const FALTA_SECRETO_ADMIN = 'Falta el secreto de admin: conecta la pestaña Entities con el BOOTSTRAP_AUTH_SECRET y repite.';
let avisadoFaltaSecretoAdmin = false;
async function fetchAdmin(url, opts = {}, secretoLocal = '') {
  const secreto = secretoLocal || entitiesSecret || mailSecretStore.v;
  const headers = { ...(opts.headers || {}), ...(secreto ? { 'Authorization': `Bearer ${secreto}` } : {}) };
  const r = await fetch(url, { ...opts, headers });
  if (r.status === 401) {
    if (!avisadoFaltaSecretoAdmin) { avisadoFaltaSecretoAdmin = true; alert(FALTA_SECRETO_ADMIN); }
    throw new Error(FALTA_SECRETO_ADMIN);
  }
  return r;
}

async function uploadToR2(blob, key, mimeType) {
  const fd = new FormData();
  fd.append('file', new File([blob], key.split('/').pop(), { type: mimeType }));
  fd.append('key', key);
  const r = await fetchAdmin(`${WORKER_URL}?action=upload`, { method: 'POST', body: fd });
  if (!r.ok) throw new Error(`R2 upload failed: ${r.status}`);
  const d = await r.json();
  if (d.error) throw new Error(d.error);
  return d.url;
}

async function fetchCoverArt(title, artist, ean, label='', year='', catno='') {
  try {
    const params = new URLSearchParams();
    if (ean)    params.set('ean', String(ean).trim());
    if (title)  params.set('title', title);
    if (artist) params.set('artist', artist);
    if (label)  params.set('label', label);
    if (year)   params.set('year', String(year));
    if (catno)  params.set('catno', catno);
    const r = await fetch(`${WORKER_URL}?${params.toString()}`);
    if (!r.ok) return '';
    const d = await r.json();
    return d.imageUrl || '';
  } catch { return ''; }
}

// ── CUSTOMER AUTH ──────────────────────────────────────────────
//
// Customer accounts use Shopify's New Customer Accounts (NCA) via the Customer
// Account API. Auth is a confidential OAuth flow handled entirely by the Worker
// (/auth/login, /auth/callback, /auth/logout). The browser never sees a Shopify
// token — only an opaque SESSION id minted by the Worker, kept in localStorage
// and sent to the Worker on each request (same way the old Storefront token was
// sent). The Worker resolves session → customerId and holds the real CAAPI
// access/refresh tokens server-side in KV.
//
// Anonymous users still get a working wishlist via localStorage (below).

const AUTH_KEY  = 'houseonly_customer_auth';
const WISH_KEY  = 'houseonly_wishlist';

function loadAuth() {
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // New model: { session }. Reject legacy { token } shapes so a stale
    // pre-migration auth blob can't be mistaken for a valid session.
    if (!parsed?.session) return null;
    return parsed;
  } catch { return null; }
}

function saveAuth(auth) {
  if (auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
  else localStorage.removeItem(AUTH_KEY);
}

// After the Worker's /auth/callback redirects back to the site, the opaque
// session id arrives in the URL fragment as #session=XXX. Capture it, persist
// it as our auth, and strip the fragment from the URL (so it isn't left in the
// address bar / history). Returns the new auth object, or null if no session
// fragment was present.
function captureSessionFromUrl() {
  try {
    const hash = window.location.hash || '';
    const m = hash.match(/[#&]session=([^&]+)/);
    if (!m) return null;
    const session = decodeURIComponent(m[1]);
    if (!session) return null;
    const auth = { session };
    saveAuth(auth);
    // Remove the fragment without reloading or adding a history entry.
    const clean = window.location.pathname + window.location.search;
    window.history.replaceState(null, '', clean);
    return auth;
  } catch {
    return null;
  }
}

// Build the Worker auth URLs for this environment. WORKER_URL already points at
// the right env (prod vs staging) via VITE_WORKER_URL, so login/logout follow.
function workerLoginUrl(returnToPath) {
  const rt = encodeURIComponent(returnToPath || (typeof window !== 'undefined' ? window.location.pathname : '/'));
  return `${WORKER_URL}/auth/login?return_to=${rt}`;
}
function workerLogoutUrl(session, returnToPath) {
  const rt = encodeURIComponent(returnToPath || '/');
  const s = encodeURIComponent(session || '');
  return `${WORKER_URL}/auth/logout?session=${s}&return_to=${rt}`;
}

async function customerLogin(email, password) {
  const d = await shopifyQuery(`
    mutation($input: CustomerAccessTokenCreateInput!) {
      customerAccessTokenCreate(input: $input) {
        customerAccessToken { accessToken expiresAt }
        customerUserErrors { code field message }
      }
    }`, { input: { email, password } });
  const result = d.customerAccessTokenCreate;
  if (result.customerUserErrors?.length) {
    throw new Error(result.customerUserErrors[0].message);
  }
  if (!result.customerAccessToken) {
    throw new Error('Login failed.');
  }
  return result.customerAccessToken;
}

async function customerSignup(email, password, firstName='', lastName='') {
  const created = await shopifyQuery(`
    mutation($input: CustomerCreateInput!) {
      customerCreate(input: $input) {
        customer { id }
        customerUserErrors { code field message }
      }
    }`, { input: { email, password, firstName, lastName, acceptsMarketing: false } });
  const cu = created.customerCreate;
  if (cu.customerUserErrors?.length) {
    throw new Error(cu.customerUserErrors[0].message);
  }
  // After signup, log in to get a token
  return customerLogin(email, password);
}

async function customerRecover(email) {
  const d = await shopifyQuery(`
    mutation($email: String!) {
      customerRecover(email: $email) {
        customerUserErrors { code field message }
      }
    }`, { email });
  const errs = d.customerRecover.customerUserErrors;
  if (errs?.length) throw new Error(errs[0].message);
  return true;
}

// Reset password from the URL Shopify emails to the customer.
// resetUrl is the full URL the user landed on, e.g.
//   https://houseonly.store/account/reset/<id>/<token>?syclid=...
// On success returns { accessToken, expiresAt } — same shape as customerLogin.
async function customerResetByUrl(resetUrl, password) {
  const d = await shopifyQuery(`
    mutation($url: URL!, $password: String!) {
      customerResetByUrl(resetUrl: $url, password: $password) {
        customerAccessToken { accessToken expiresAt }
        customerUserErrors { code field message }
      }
    }`, { url: resetUrl, password });
  const result = d.customerResetByUrl;
  if (result.customerUserErrors?.length) {
    throw new Error(result.customerUserErrors[0].message);
  }
  if (!result.customerAccessToken) {
    throw new Error('Password reset failed.');
  }
  return result.customerAccessToken;
}

// Activate a new account from the URL Shopify emails to the customer.
// activationUrl is the full URL the user landed on, e.g.
//   https://houseonly.store/account/activate/<id>/<token>?syclid=...
// On success returns { accessToken, expiresAt } — same shape as customerLogin.
async function customerActivateByUrl(activationUrl, password) {
  const d = await shopifyQuery(`
    mutation($url: URL!, $password: String!) {
      customerActivateByUrl(activationUrl: $url, password: $password) {
        customerAccessToken { accessToken expiresAt }
        customerUserErrors { code field message }
      }
    }`, { url: activationUrl, password });
  const result = d.customerActivateByUrl;
  if (result.customerUserErrors?.length) {
    throw new Error(result.customerUserErrors[0].message);
  }
  if (!result.customerAccessToken) {
    throw new Error('Account activation failed.');
  }
  return result.customerAccessToken;
}

// Devuelve el perfil, 'auth' si el worker dice que la sesion no vale (401), o
// null si no se pudo saber (red, 5xx). Solo 'auth' debe cerrar la sesion: antes
// cualquier fallo la borraba y el cliente quedaba fuera sin enterarse (2026-10-14).
async function customerProfile(session) {
  if (!session) return 'auth';
  try {
    const r = await fetch(`${WORKER_URL}?action=account-profile&session=${encodeURIComponent(session)}`);
    if (r.status === 401) return 'auth';
    if (!r.ok) return null;
    const d = await r.json();
    if (d.error) return null;
    return d; // { id, email, firstName, lastName, displayName }
  } catch { return null; }
}

async function customerOrders(session) {
  if (!session) return [];
  try {
    const r = await fetch(`${WORKER_URL}?action=account-orders&session=${encodeURIComponent(session)}`);
    if (!r.ok) return [];
    const d = await r.json();
    if (d.error) return [];
    return Array.isArray(d.orders) ? d.orders : [];
  } catch {
    return [];
  }
}

// ── WISHLIST ───────────────────────────────────────────────────

function loadLocalWishlist() {
  try {
    const raw = localStorage.getItem(WISH_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function saveLocalWishlist(items) {
  localStorage.setItem(WISH_KEY, JSON.stringify(items));
}

function recordToWishlistItem(r) {
  return {
    handle: r.slug || r.handle || (r.id != null ? String(r.id) : ''),
    // `handle` es el slug de la web, no el de Shopify: para volver a pedir el
    // disco hace falta el handle real (resolveWishlistRecord).
    shopifyHandle: r.handle || '',
    title: r.title || '',
    artist: r.artist || '',
    label: r.label || '',
    // Solo en euros: es un respaldo, y lo que se pinta se pide al abrir la lista.
    price: typeof r.price === 'number' && (r.currency || 'EUR') === 'EUR' ? r.price.toFixed(2) : '',
    coverUrl: r.coverUrl || '',
    addedAt: Date.now(),
  };
}

// Los precios de hoy, en la moneda del pais del visitante, de discos que no
// vienen de una consulta con precio: la wishlist (guarda el del dia en que se
// añadio) y las tarjetas del portal (el indice del worker lleva el precio base).
// `items`: [{ clave, handle }] con el handle de Shopify. Devuelve
// { clave: { price, currency } } solo para los que Shopify conoce.
async function fetchPrecios(items) {
  const con = items.filter(it => /^[a-z0-9][a-z0-9_-]*$/i.test(it.handle || ''));
  const lotes = [];
  for (let i = 0; i < con.length; i += 50) lotes.push(con.slice(i, i + 50));
  const precios = {};
  await Promise.all(lotes.map(async (lote) => {
    const campos = lote.map((it, i) =>
      `p${i}: product(handle: "${it.handle}") { variants(first:1) { edges { node { price { amount currencyCode } } } } }`).join('\n');
    const data = await shopifyQuery(`{ ${campos} }`);
    lote.forEach((it, i) => {
      const p = data?.[`p${i}`]?.variants?.edges?.[0]?.node?.price;
      if (parseFloat(p?.amount) > 0) precios[it.clave] = { price: parseFloat(p.amount), currency: p.currencyCode };
    });
  }));
  return precios;
}

function usePrecios(productos) {
  const [precios, setPrecios] = useState({});
  useEffect(() => {
    if (!productos?.length) return;
    let vivo = true;
    fetchPrecios(productos.map(p => ({ clave: p.handle, handle: p.handle }))).then(r => { if (vivo) setPrecios(r); }).catch(() => {});
    return () => { vivo = false; };
  }, [productos]);
  return precios;
}

// Un disco de la wishlist que no esta en la pagina cargada se pide a Shopify
// por su handle REAL. `item.handle` es el slug (makeSlug) y Shopify no lo
// conoce: buscarlo por ahi devolvia null y "+ Cart" no hacia nada. Los items
// guardados antes de `shopifyHandle` lo sacan de la ficha prerenderizada
// (<meta name="shopify-handle">); sin ficha, de la lista de pre-orders.
async function resolveWishlistRecord(item, records) {
  const loaded = records.find(rec => (rec.slug||'') === item.handle);
  if (loaded) return loaded;
  let handle = item.shopifyHandle || '';
  if (!handle) {
    try {
      const res = await fetch(`/products/${encodeURIComponent(item.handle)}/`);
      if (res.ok) {
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        handle = doc.querySelector('meta[name="shopify-handle"]')?.content?.trim() || '';
      }
    } catch { /* sin ficha: se intenta como pre-order */ }
  }
  try {
    return handle ? await fetchShopifyProductByHandle(handle) : await fetchForthcomingBySlug(item.handle);
  } catch { return null; }
}

async function fetchServerWishlist(session) {
  const r = await fetch(`${WORKER_URL}?action=wishlist&session=${encodeURIComponent(session)}`);
  if (!r.ok) return null;
  const d = await r.json();
  if (d.error) return null;
  return d.items || [];
}

async function postServerWishlistItem(session, item) {
  const r = await fetch(`${WORKER_URL}?action=wishlist`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, item }),
  });
  if (!r.ok) return null;
  const d = await r.json();
  if (d.error) return null;
  return d.items || null;
}

async function deleteServerWishlistItem(session, handle) {
  const r = await fetch(`${WORKER_URL}?action=wishlist`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, handle }),
  });
  if (!r.ok) return null;
  const d = await r.json();
  if (d.error) return null;
  return d.items || null;
}

async function mergeServerWishlist(session, items) {
  const r = await fetch(`${WORKER_URL}?action=wishlist-merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, items }),
  });
  if (!r.ok) return null;
  const d = await r.json();
  if (d.error) return null;
  return d.items || null;
}

// ── BACKORDER REQUEST ──────────────────────────────────────────
//
// For releases that are out of stock but recent (year >= currentYear-1),
// customers can submit a request rather than getting "Sold Out". This sends
// the request to the worker, which creates a Shopify draft order. Eduardo
// confirms availability with the distributor in admin and either:
//   - Sends an invoice from the draft (customer pays online → real order)
//   - Cancels the draft (with an apology email, manual)
//
// No payment is captured at the request step. Customer is committed to the
// request but not charged.
async function submitBackorderRequest(payload) {
  const r = await fetch(`${WORKER_URL}?action=backorder-request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const msg = data?.error || `Request failed (HTTP ${r.status})`;
    const detail = data?.details ? ' — ' + JSON.stringify(data.details) : '';
    throw new Error(msg + detail);
  }
  return data;
}

// Determine if a release is eligible for the backorder/request flow.
// Rule: stock=0 AND year >= currentYear - 1.
// This captures recent releases (last ~12-24 months) where labels might
// repress, while excluding older releases that are unlikely to come back.
function isBackorderEligible(r) {
  if (!r) return false;
  if ((r.stock ?? 0) > 0) return false;
  const y = parseInt(r.year || 0, 10);
  if (!y) return false; // no year tag = treat as truly sold out
  const currentYear = new Date().getFullYear();
  return y >= currentYear - 1;
}

// Determine if a release is a PRE-ORDER (forthcoming). Source of truth is the
// `forthcoming` tag, set by the pre-order importer when a release is listed
// from a distributor's pre-sale feed before it physically arrives.
//
// IMPORTANT — this is intentionally tag-based, NOT stock/date-based, because a
// forthcoming record and a sold-out backorder record can look identical by
// stock (both 0) and year (both recent). Only the tag distinguishes them.
// isForthcoming() takes precedence over isBackorderEligible() everywhere a
// button renders, so a pre-order shows PRE-ORDER (paid checkout) and never the
// unpaid backorder REQUEST form.
//
// Lifecycle: present = pre-order (paid, Forthcoming section only). When stock
// arrives, the arrival importer removes this tag and sets inventory, so the
// record graduates into the main catalogue automatically (the catalogue query
// excludes `forthcoming`, the Forthcoming query requires it).
function isForthcoming(r) {
  return !!(r && Array.isArray(r.tags) && r.tags.includes('forthcoming'));
}

// Add N days to an ISO date string, returning a new ISO `YYYY-MM-DD`.
// Used to apply the +14-day buffer (record lands in Madrid, then ships) to the
// distributor's raw release date at DISPLAY time only — the stored release:
// tag keeps the true street date so the buffer is a one-line change if needed.
// Parse a YYYY-MM-DD string at LOCAL noon, not UTC midnight. A bare
// `new Date('2026-06-30')` is parsed as UTC midnight, which then renders one
// calendar day early in any negative-offset timezone (and is fragile at DST
// boundaries). Anchoring at local noon keeps the calendar day stable in every
// timezone. Falls back to default parsing if the string isn't a plain date.
function parseLocalDate(isoDate) {
  if (!isoDate) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate).trim());
  const d = m ? new Date(isoDate + 'T12:00:00') : new Date(isoDate);
  return isNaN(d.getTime()) ? null : d;
}

function addDays(isoDate, days) {
  const d = parseLocalDate(isoDate);
  if (!d) return '';
  d.setDate(d.getDate() + days);
  const y = d.getFullYear(), mo = String(d.getMonth() + 1).padStart(2, '0'), da = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${da}`;
}

// Format a release date (ISO `YYYY-MM-DD`) into a friendly full date,
// "Expected 4 September 2026". Degrades gracefully: bad/missing date →
// just "Pre-order" (never a fake date).
function formatExpected(isoDate) {
  const d = parseLocalDate(isoDate);
  if (!d) return 'Pre-order';
  return 'Expected ' + d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

// Dias que un pre-order sigue en Forthcoming despues de su fecha de salida.
// Pasado ese plazo sin stock, el disco no llego y deja de enseñarse: lo que no
// puede pasar es que la tienda siga diciendo "Expected 4 September" en octubre.
const FORTHCOMING_GRACE_DAYS = 30;

// Dias que un pre-order SIN fecha de salida sigue en Forthcoming desde su alta.
// Sin `release:` no hay salida contra la que medir, asi que se mide contra el
// createdAt: el dia +60 aun se enseña, el +61 ya no.
const FORTHCOMING_UNDATED_DAYS = 60;

// En que momento de su vida esta un pre-order, comparando SOLO la fecha de
// calendario (nada de horas: la salida es un dia, no un instante).
//
//   'pre'      → aun no ha salido. Se compra pagando, como siempre.
//   'released' → ya salio y sigue sin stock, dentro de la ventana de gracia.
//   'expired'  → paso la ventana y nunca llego. Fuera de la tienda.
//
// Sin fecha, o con una que no se puede leer, es 'pre' durante
// FORTHCOMING_UNDATED_DAYS desde el alta y 'expired' despues. Si tampoco hay un
// createdAt legible se queda en 'pre': nunca se oculta por datos malos.
// El filtro va en el cliente porque la API de Shopify no compara rangos sobre
// el valor de un tag; el `release:YYYY-MM-DD` ya viene en el registro.
function forthcomingPhase(r, hoy = new Date()) {
  const hoyDia = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate(), 12);
  const salida = parseLocalDate(r?.releaseDate);
  if (!salida) {
    const alta = r?.createdAt ? new Date(r.createdAt) : null;
    if (!alta || isNaN(alta.getTime())) return 'pre';
    const limite = new Date(alta.getFullYear(), alta.getMonth(), alta.getDate() + FORTHCOMING_UNDATED_DAYS, 12);
    return hoyDia <= limite ? 'pre' : 'expired';
  }
  if (hoyDia < salida) return 'pre';
  const limite = parseLocalDate(addDays(r.releaseDate, FORTHCOMING_GRACE_DAYS));
  return !limite || hoyDia <= limite ? 'released' : 'expired';
}

// Un pre-order que ya salio y sigue sin stock deja de ser comprable: pagar por
// el prometeria un envio que no podemos cumplir. La unica via es la peticion,
// exactamente la misma del backorder — no hay flujo nuevo. En Shopify el
// producto no se toca: esto es solo lo que ve el cliente.
function esPeticionDeForthcoming(r) {
  return isForthcoming(r) && (r.stock ?? 0) === 0 && forthcomingPhase(r) === 'released';
}

// ¿Este disco se enseña en la tienda?
//
// Catalogo normal: solo lo que se puede comprar. Un disco sin stock que no es
// pre-order sale de la rejilla y del buscador, tanto si ofrecia REQUEST como si
// decia "Sold Out". Se pidio asi a proposito: la portada enseña lo comprable.
//
// Forthcoming: se queda mientras no haya vencido. Con stock ya no deberia estar
// aqui —el importer de llegadas le quita el tag y pasa a la rejilla—, pero si
// aun lo lleva se enseña igual, que es comprable.
function esVisibleEnTienda(r) {
  if (isForthcoming(r)) {
    if ((r.stock ?? 0) > 0) return true;
    return forthcomingPhase(r) !== 'expired';
  }
  return (r.stock ?? 0) > 0;
}

// Discos visibles por pagina de la rejilla. 24 llena filas de 2, 3, 4 y 6
// columnas (REJILLA_CSS), y sus dos mitades de 12 tambien.
const VISIBLES_POR_PAGINA = 24;

// Columnas de la rejilla: 2, 3, 4 o 6, nunca 5. Con auto-fill salian 5 entre
// ~880 y 1051 px (un iPad apaisado) y ni 24 ni 12 llenan filas de 5. Cada salto
// se da donde la columna nueva cabe con >=160 px: contenedor = ancho - 32 de
// padding (tope 1100), hueco 12. 3 col: 3*160+2*12+32 = 536; 4: 708; 6: 1052.
const REJILLA_CSS = `
.ho-rejilla{display:grid;gap:12px;grid-template-columns:repeat(2,minmax(0,1fr))}
@media (min-width:536px){.ho-rejilla{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (min-width:708px){.ho-rejilla{grid-template-columns:repeat(4,minmax(0,1fr))}}
@media (min-width:1052px){.ho-rejilla{grid-template-columns:repeat(6,minmax(0,1fr))}}
`;

// Una pagina de la rejilla con exactamente VISIBLES_POR_PAGINA discos visibles.
//
// Shopify devuelve paginas de 24 y esVisibleEnTienda() quita despues los
// agotados, asi que cada pagina pintaba menos de 24 y las filas quedaban
// cojas en cada LOAD MORE. `available_for_sale:true` en la consulta no sirve:
// casi todo agotado admite backorder (vender sin stock) y Shopify lo da por
// disponible (213 de 216 en la rejilla house, 01-10).
//
// Se piden paginas hasta reunir los visibles y se corta en el cursor del
// ultimo, para que la siguiente empiece justo despues. Los ocultos que vienen
// por el camino se devuelven igual: `records` los conserva (el panel de admin
// tira de la misma lista) y la rejilla los sigue quitando con su filtro.
async function fetchPaginaVisible(fetchPage, cursor = null) {
  const products = [];
  let visibles = 0;
  for (;;) {
    const page = await fetchPage({ cursor });
    for (let i = 0; i < page.products.length; i++) {
      products.push(page.products[i]);
      if (esVisibleEnTienda(page.products[i]) && ++visibles === VISIBLES_POR_PAGINA) {
        const quedan = i < page.products.length - 1 || page.hasNextPage;
        return { products, hasNextPage: quedan, endCursor: page.cursors[i] };
      }
    }
    if (!page.hasNextPage) return { products, hasNextPage: false, endCursor: page.endCursor };
    cursor = page.endCursor;
  }
}

// Lo que se enseña bajo la portada de un pre-order. Antes de salir, la fecha
// estimada; ya salido y sin stock, la fecha estaria caducada y engaña.
function etiquetaForthcoming(r) {
  return esPeticionDeForthcoming(r)
    ? 'Released · available on request'
    : formatExpected(addDays(r.releaseDate, 14));
}

// ── LOGO ──────────────────────────────────────────────────────
function Logo({ scale=1, onClick }) {
  return (
    <svg width={160*scale} height={52*scale} viewBox="0 0 160 52" style={{ display:'block', cursor:onClick?'pointer':'default', flexShrink:0 }} onClick={onClick}>
      <text x="0" y="34" fontSize="36" fontWeight="900" fill="#efefef" fontFamily="'Inter',system-ui,sans-serif" letterSpacing="-1">HOUSE</text>
      <rect x="0" y="38" width="148" height="3" fill="#c8ff00"/>
      <text x="0" y="52" fontSize="36" fontWeight="900" fill="#c8ff00" fontFamily="'Inter',system-ui,sans-serif" letterSpacing="-1">ONLY</text>
    </svg>
  );
}

// ── SHARED UI ──────────────────────────────────────────────────
function Btn({ ch, onClick, variant='primary', disabled, full }) {
  const v = {
    primary:{ background:S.accent, color:'#080808', border:'none' },
    ghost:{ background:'transparent', color:S.text, border:`1px solid ${S.border}` },
    dark:{ background:S.border, color:S.muted, border:'none' },
  };
  return (
    <button onClick={disabled?null:onClick} style={{ ...v[variant], cursor:disabled?'not-allowed':'pointer', fontFamily:'inherit', fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', fontSize:10, borderRadius:2, padding:'10px 18px', opacity:disabled?0.35:1, width:full?'100%':undefined, transition:'opacity 0.15s', whiteSpace:'nowrap' }}>{ch}</button>
  );
}

function coverSrc(url) {
  if (!url) return null;
  if (url.includes('discogs.com')) return `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=300&output=jpg`;
  return url;
}

function AudioPlayer({ src }) {
  const ref = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [prog, setProg] = useState(0);
  const toggle = () => {
    if (!src) return;
    if (playing) { ref.current.pause(); setPlaying(false); }
    else { ref.current.play().catch(()=>{}); setPlaying(true); }
  };
  useEffect(() => {
    const a = ref.current; if (!a) return;
    const u = () => setProg((a.currentTime/a.duration)*100||0);
    const e = () => { setPlaying(false); setProg(0); };
    a.addEventListener('timeupdate',u); a.addEventListener('ended',e);
    return () => { a.removeEventListener('timeupdate',u); a.removeEventListener('ended',e); };
  }, []);
  return (
    <div style={{ display:'flex', alignItems:'center', gap:10 }}>
      {src&&<audio ref={ref} src={src} crossOrigin="anonymous" />}
      <button onClick={toggle} disabled={!src} style={{ width:32, height:32, borderRadius:'50%', background:src?S.accent:S.border, border:'none', cursor:src?'pointer':'not-allowed', fontSize:12, color:src?'#080808':S.muted, flexShrink:0, display:'flex', alignItems:'center', justifyContent:'center' }}>{playing?'⏸':'▶'}</button>
      <div style={{ flex:1, height:2, background:S.border, borderRadius:1, overflow:'hidden' }}>
        <div style={{ width:`${prog}%`, height:'100%', background:S.accent, transition:'width 0.1s' }} />
      </div>
      <span style={{ fontSize:9, color:S.muted, letterSpacing:1, whiteSpace:'nowrap' }}>{src?'SNIPPET':'NO PREVIEW'}</span>
    </div>
  );
}

// ── GLOBAL MUSIC PLAYER ────────────────────────────────────────
//
// Owns a single <audio> element that plays release snippets across the whole
// site. Customers can:
//   - Play a release from a card (queues all its tracks, plays from track 1)
//   - Add a release to the queue (appends all tracks to end of queue)
//   - Continue listening as they navigate between releases
//   - See a sticky bottom bar with prev/play/next, scrubber, current track
//   - Open a queue panel to manage what plays next
//   - Heart the currently playing release
//
// Queue persists in sessionStorage (survives page reloads, dies on tab close).
//
// Internal model: the queue is a flat list of "items" where each item is
// { release, trackIdx, trackUrl, trackName }. When a release with N tracks is
// queued, N items get appended. Playback advances item-by-item via onended.

const PlayerCtx = createContext(null);

function PlayerProvider({ children, gate }) {
  // `gate(r)` is an optional callback the host (App) passes to control whether a
  // release may start playing. It returns true to allow, false to block (e.g.
  // forthcoming previews require an account). Default: always allow.
  const playGate = useCallback((r) => (typeof gate === 'function' ? gate(r) : true), [gate]);
  const audioRef = useRef(null);
  const [queue, setQueue]       = useState([]);  // [{releaseId, releaseSnap, trackIdx, url, name}]
  const [currentIdx, setCurIdx] = useState(-1);  // index within queue, or -1 if nothing
  const [isPlaying, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);   // 0..1
  const [duration, setDuration] = useState(0);   // seconds
  const [position, setPosition] = useState(0);   // seconds
  const [volume, setVolume]     = useState(1);
  const [muted, setMuted]       = useState(false);

  // Hydrate queue + current state from sessionStorage on mount (survives reload, clears on tab close)
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem('houseonly_player_state');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.queue) && parsed.queue.length) {
        setQueue(parsed.queue);
        if (typeof parsed.currentIdx === 'number' && parsed.currentIdx >= 0 && parsed.currentIdx < parsed.queue.length) {
          setCurIdx(parsed.currentIdx);
        }
      }
    } catch {}
  }, []);

  // Persist queue + currentIdx to sessionStorage whenever they change
  useEffect(() => {
    try {
      sessionStorage.setItem('houseonly_player_state', JSON.stringify({ queue, currentIdx }));
    } catch {}
  }, [queue, currentIdx]);

  // Build queue items from a release
  const itemsFromRelease = (r) => {
    const tracks = r?.tracks || [];
    return tracks.map((t, i) => ({
      releaseId: r.id,
      // Snapshot of the fields we need to render the player without re-fetching the full record
      releaseSnap: { id: r.id, title: r.title, artist: r.artist, label: r.label, catalog: r.catalog, coverUrl: r.coverUrl, slug: r.slug, handle: r.handle, price: r.price, currency: r.currency, stock: r.stock, g: r.g },
      trackIdx: i,
      url: t.url,
      name: t.name || `Track ${i+1}`,
    }));
  };

  const playRelease = useCallback((r, startAtTrackIdx = 0) => {
    if (!playGate(r)) return; // host blocked playback (e.g. forthcoming needs account)
    const items = itemsFromRelease(r);
    if (!items.length) return;
    const startOffset = Math.max(0, Math.min(items.length - 1, startAtTrackIdx));
    setQueue(prevQueue => {
      // Case 1: empty queue → start fresh with this release.
      if (prevQueue.length === 0) {
        setCurIdx(startOffset);
        setPlaying(true);
        return items;
      }
      // Case 2: release is already in the queue → jump to the requested track of that release, don't duplicate.
      const releaseId = items[0].releaseId;
      const existingIdx = prevQueue.findIndex(it => it.releaseId === releaseId);
      if (existingIdx >= 0) {
        setCurIdx(existingIdx + startOffset);
        setPlaying(true);
        return prevQueue;
      }
      // Case 3: insert release immediately after the currently-playing item, then jump to its requested track.
      // If nothing is currently playing (currentIdx < 0), insert at the start.
      const insertAt = currentIdx < 0 ? 0 : currentIdx + 1;
      const next = [...prevQueue.slice(0, insertAt), ...items, ...prevQueue.slice(insertAt)];
      setCurIdx(insertAt + startOffset);
      setPlaying(true);
      return next;
    });
  }, [currentIdx, playGate]);

  const addToQueue = useCallback((r) => {
    if (!playGate(r)) return; // host blocked (e.g. forthcoming needs account)
    const items = itemsFromRelease(r);
    if (!items.length) return;
    setQueue(q => {
      const next = [...q, ...items];
      // If nothing is currently playing, start on the first newly-added item
      if (currentIdx < 0) {
        setCurIdx(q.length);
        setPlaying(true);
      }
      return next;
    });
  }, [currentIdx, playGate]);

  const removeFromQueue = useCallback((idx) => {
    setQueue(q => {
      const next = q.filter((_, i) => i !== idx);
      if (idx === currentIdx) {
        // Removed currently-playing item: if there's a next one, play it (same idx since list shifted up)
        if (idx < next.length) {
          setCurIdx(idx);
          setPlaying(true);
        } else {
          setCurIdx(-1);
          setPlaying(false);
        }
      } else if (idx < currentIdx) {
        setCurIdx(c => c - 1);
      }
      return next;
    });
  }, [currentIdx]);

  const clearQueue = useCallback(() => {
    setQueue([]);
    setCurIdx(-1);
    setPlaying(false);
  }, []);

  const playNext = useCallback(() => {
    setCurIdx(c => {
      const next = c + 1;
      if (next >= queue.length) { setPlaying(false); return -1; }
      setPlaying(true);
      return next;
    });
  }, [queue.length]);

  const playPrev = useCallback(() => {
    // If we're more than 3s into the current track, restart it instead of going to previous
    if (audioRef.current && audioRef.current.currentTime > 3) {
      audioRef.current.currentTime = 0;
      return;
    }
    setCurIdx(c => {
      if (c <= 0) return c; // already at start
      setPlaying(true);
      return c - 1;
    });
  }, []);

  const jumpToQueueIdx = useCallback((idx) => {
    if (idx < 0 || idx >= queue.length) return;
    setCurIdx(idx);
    setPlaying(true);
  }, [queue.length]);

  const togglePlayPause = useCallback(() => {
    if (currentIdx < 0) {
      // Nothing loaded — pressing play with an existing queue should start at index 0
      if (queue.length > 0) {
        setCurIdx(0);
        setPlaying(true);
      }
      return;
    }
    setPlaying(p => !p);
  }, [currentIdx, queue.length]);

  const seek = useCallback((pct) => {
    const a = audioRef.current;
    if (!a || !a.duration) return;
    a.currentTime = pct * a.duration;
  }, []);

  const setVolPct = useCallback((v) => {
    setVolume(v);
    if (audioRef.current) audioRef.current.volume = v;
    if (v > 0 && muted) setMuted(false);
  }, [muted]);

  const toggleMute = useCallback(() => {
    setMuted(m => !m);
  }, []);

  // Keep <audio> element in sync with state
  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    const cur = queue[currentIdx];
    if (!cur) {
      a.pause();
      a.removeAttribute('src');
      a.load();
      return;
    }
    const srcChanged = a.src !== cur.url;
    if (srcChanged) {
      a.src = cur.url;
      // Force the element to (re)load the new source. Without this, after a
      // prior removeAttribute('src') + load() (e.g. from clearQueue), the
      // element can stay in an "empty" media state and a.play() rejects.
      a.load();
    }
    let onReady = null;
    if (isPlaying) {
      // play() returns a promise that can reject if interrupted by a load.
      // If src changed in this same tick, the load() above may not be ready
      // yet — wait for canplay before calling play() to avoid an AbortError
      // that would silently flip isPlaying back to false.
      if (srcChanged) {
        onReady = () => { a.play().catch(() => setPlaying(false)); };
        a.addEventListener('canplay', onReady, { once: true });
      } else {
        a.play().catch(() => setPlaying(false));
      }
    } else {
      a.pause();
    }
    return () => {
      if (onReady) a.removeEventListener('canplay', onReady);
    };
  }, [queue, currentIdx, isPlaying]);

  // Volume + mute → audio
  useEffect(() => {
    if (audioRef.current) audioRef.current.muted = muted;
  }, [muted]);

  // Audio element event listeners
  const onTimeUpdate = () => {
    const a = audioRef.current;
    if (!a) return;
    setPosition(a.currentTime || 0);
    setDuration(a.duration || 0);
    setProgress(a.duration ? (a.currentTime / a.duration) : 0);
  };
  const onEnded = () => {
    // Auto-advance to next item; stop if queue ends
    setCurIdx(c => {
      const next = c + 1;
      if (next >= queue.length) { setPlaying(false); return -1; }
      setPlaying(true);
      return next;
    });
  };

  // Si el snippet no carga, 'canplay' no llega nunca y el reproductor se
  // quedaba "sonando" sin sonido ni aviso. Se para y el boton vuelve a play;
  // un segundo clic lo reintenta de cero (el efecto de arriba vuelve a poner
  // src). Dos vias: el evento error, y un vigilante, porque con un 404 de R2
  // Chrome no da error: se queda cargando y solo emite 'stalled'
  // (staging, 2026-10-14).
  const pararPorFallo = useCallback(() => {
    const a = audioRef.current;
    if (!a || !a.getAttribute('src')) return; // vaciar la cola tambien dispara error: no es un fallo
    setPlaying(false);
    a.removeAttribute('src');
  }, []);
  const onAudioError = pararPorFallo;
  useEffect(() => {
    if (!isPlaying) return;
    const t = setTimeout(() => {
      const a = audioRef.current;
      // Solo si no llego a arrancar (3 = HAVE_FUTURE_DATA); un seek baja el readyState un momento.
      if (a && a.readyState < 3 && !(a.currentTime > 0)) pararPorFallo();
    }, 10000);
    return () => clearTimeout(t);
  }, [isPlaying, currentIdx, queue, pararPorFallo]);

  const current = currentIdx >= 0 ? queue[currentIdx] : null;
  const currentRelease = current?.releaseSnap || null;

  // Helper: is a given release the currently-playing one?
  const isReleasePlaying = useCallback((r) => {
    return isPlaying && current && current.releaseId === r?.id;
  }, [isPlaying, current]);

  // Helper: is a release queued at all (playing or pending)?
  const isReleaseQueued = useCallback((r) => {
    return queue.some(item => item.releaseId === r?.id);
  }, [queue]);

  const value = {
    queue, currentIdx, current, currentRelease,
    isPlaying, progress, duration, position, volume, muted,
    playRelease, addToQueue, removeFromQueue, clearQueue,
    playNext, playPrev, jumpToQueueIdx, togglePlayPause, seek, setVolPct, toggleMute,
    isReleasePlaying, isReleaseQueued,
  };

  return (
    <PlayerCtx.Provider value={value}>
      <audio ref={audioRef} onTimeUpdate={onTimeUpdate} onEnded={onEnded} onError={onAudioError} preload="metadata" crossOrigin="anonymous" />
      {children}
    </PlayerCtx.Provider>
  );
}

function usePlayer() {
  return useContext(PlayerCtx);
}

// Format seconds as M:SS
function fmtTime(s) {
  if (!s || !isFinite(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

// Shared viewport hook: returns true when window is narrower than `threshold` px.
// Used by PlayerBar and RecordCard to switch to a stacked layout on phones.
function useIsMobile(threshold = 720) {
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.innerWidth < threshold);
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth < threshold);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [threshold]);
  return isMobile;
}

// ── NEWSLETTER SIGNUP (double opt-in via Worker → Resend) ───────
// One component, two looks via `variant`: 'footer' (full block at the bottom
// of the page) and 'grid' (a card that drops into the catalogue grid, spanning
// the full row). Both POST ?action=newsletter-subscribe and then ask the user
// to check their inbox — confirmation happens by clicking the email link.
function NewsletterSignup({ variant = 'footer', source = 'footer' }) {
  const isMobile = useIsMobile(640);
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState('idle'); // idle | loading | success | error
  const [errMsg, setErrMsg] = useState('');

  // Chrome paints autofilled inputs with its own light background, ignoring inline
  // styles. The only reliable override is an inset box-shadow + forced text colour
  // on :-webkit-autofill, which can't be done inline — so inject it once.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (document.getElementById('nl-input-style')) return;
    const el = document.createElement('style');
    el.id = 'nl-input-style';
    el.textContent =
      '.nl-input:-webkit-autofill,.nl-input:-webkit-autofill:hover,.nl-input:-webkit-autofill:focus{' +
      '-webkit-text-fill-color:' + S.text + ';' +
      '-webkit-box-shadow:0 0 0 1000px ' + S.bg + ' inset;' +
      'box-shadow:0 0 0 1000px ' + S.bg + ' inset;' +
      'caret-color:' + S.text + ';transition:background-color 9999s ease-in-out 0s;}' +
      '.nl-input::placeholder{color:' + S.muted + ';}';
    document.head.appendChild(el);
  }, []);

  const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

  async function submit() {
    const e = email.trim().toLowerCase();
    if (!validEmail(e)) { setStatus('error'); setErrMsg('Enter a valid email address.'); return; }
    setStatus('loading'); setErrMsg('');
    try {
      const r = await fetch(`${WORKER_URL}?action=newsletter-subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: e, source }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.ok) { setStatus('success'); }
      else { setStatus('error'); setErrMsg('Something went wrong. Please try again.'); }
    } catch {
      setStatus('error'); setErrMsg('Network error. Please try again.');
    }
  }

  const onKey = (ev) => { if (ev.key === 'Enter') submit(); };
  const isGrid = variant === 'grid';

  // Success state — same message for both variants (double opt-in: check inbox).
  if (status === 'success') {
    return (
      <div style={{
        gridColumn: isGrid ? '1 / -1' : undefined,
        background: isGrid ? S.surf : 'transparent',
        border: isGrid ? `1px solid ${S.accent}` : undefined,
        borderRadius: 2,
        borderTop: isGrid ? undefined : `1px solid ${S.border}`,
        padding: isGrid ? '28px 22px' : (isMobile ? '40px 20px' : '52px 20px'),
        maxWidth: isGrid ? undefined : 560,
        margin: isGrid ? undefined : '0 auto',
        textAlign: 'center',
      }}>
        <div style={{ fontSize: isGrid ? 13 : 18, fontWeight: 800, color: S.accent, letterSpacing: 0.5, marginBottom: 8 }}>
          Almost there — check your inbox.
        </div>
        <div style={{ fontSize: isGrid ? 12 : 12, color: S.muted, lineHeight: 1.6, maxWidth: 420, margin: '0 auto' }}>
          We sent you a confirmation link. Click it to lock in early access to pre-orders.
        </div>
      </div>
    );
  }

  // The shared input + button row.
  const inputEl = (
    <input
      type="email"
      className="nl-input"
      value={email}
      onChange={(ev) => { setEmail(ev.target.value); if (status === 'error') setStatus('idle'); }}
      onKeyDown={onKey}
      placeholder="your@email.com"
      disabled={status === 'loading'}
      style={{
        background: S.bg, border: `1px solid ${S.border}`, color: S.text,
        borderRadius: 2, padding: '10px 12px', fontSize: 12, fontFamily: 'inherit',
        outline: 'none', flex: 1, minWidth: 0, boxSizing: 'border-box',
      }}
    />
  );
  const buttonEl = (
    <button
      onClick={submit}
      disabled={status === 'loading'}
      style={{
        background: S.accent, color: '#080808', border: 'none', borderRadius: 2,
        padding: '10px 18px', fontSize: 10, fontWeight: 800, letterSpacing: 1.5,
        textTransform: 'uppercase', fontFamily: 'inherit',
        cursor: status === 'loading' ? 'wait' : 'pointer',
        opacity: status === 'loading' ? 0.6 : 1, whiteSpace: 'nowrap', flexShrink: 0,
      }}
    >
      {status === 'loading' ? 'Joining…' : 'Get early access'}
    </button>
  );

  // ----- GRID variant: a full-row card inside the catalogue grid -----
  if (isGrid) {
    return (
      <div style={{
        gridColumn: '1 / -1',
        background: S.surf,
        border: `1px solid ${S.border}`,
        borderLeft: `2px solid ${S.accent}`,
        borderRadius: 2,
        padding: isMobile ? '20px 18px' : '24px 26px',
        display: 'flex',
        flexDirection: isMobile ? 'column' : 'row',
        alignItems: isMobile ? 'stretch' : 'center',
        gap: isMobile ? 14 : 28,
      }}>
        <div style={{ flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ fontSize: 13, fontWeight: 800, color: S.text, letterSpacing: 0.3, marginBottom: 5 }}>
            First access to pre-orders.
          </div>
          <div style={{ fontSize: 11, color: S.muted, lineHeight: 1.6 }}>
            Join the list — we tell you before the records that matter go public. No noise.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flex: isMobile ? '1 1 auto' : '0 0 auto', width: isMobile ? '100%' : 360, maxWidth: '100%' }}>
          {inputEl}
          {buttonEl}
        </div>
        {status === 'error' && (
          <div style={{ gridColumn: '1 / -1', flexBasis: '100%', fontSize: 10, color: S.danger, marginTop: isMobile ? 0 : 4 }}>{errMsg}</div>
        )}
      </div>
    );
  }

  // ----- FOOTER variant: a centered block above the bottom bar -----
  return (
    <div style={{
      borderTop: `1px solid ${S.border}`,
      padding: isMobile ? '40px 20px' : '52px 20px',
      maxWidth: 560, margin: '0 auto', textAlign: 'center',
      display: 'flex', flexDirection: 'column', alignItems: 'center',
    }}>
      <div style={{ fontSize: 9, color: S.accent, letterSpacing: 3, textTransform: 'uppercase', fontWeight: 700, marginBottom: 12 }}>
        Join the list
      </div>
      <div style={{ fontSize: isMobile ? 18 : 22, fontWeight: 800, color: S.text, letterSpacing: -0.3, lineHeight: 1.25, marginBottom: 10 }}>
        First access to pre-orders.
      </div>
      <div style={{ fontSize: 12, color: S.muted, lineHeight: 1.6, maxWidth: 420, marginBottom: 22 }}>
        We tell you before the records that matter go public — plus the ones we think you should hear. No noise.
      </div>
      <div style={{ display: 'flex', gap: 8, width: '100%', maxWidth: 420, flexDirection: isMobile ? 'column' : 'row' }}>
        {inputEl}
        {buttonEl}
      </div>
      {status === 'error' && (
        <div style={{ fontSize: 10, color: S.danger, marginTop: 10 }}>{errMsg}</div>
      )}
      <div style={{ fontSize: 9, color: S.muted, marginTop: 16, letterSpacing: 0.5, lineHeight: 1.5 }}>
        Double opt-in. Unsubscribe anytime. We never share your email.
      </div>
    </div>
  );
}


// ── JOIN PAGE (/join) ───────────────────────────────────────────
// Standalone landing rendered at houseonly.store/join — the URL to paste in
// the Instagram bio, the Discogs seller profile, a QR sticker on the mailer,
// etc. Reuses the existing <NewsletterSignup> (same Worker → Resend double
// opt-in flow); only the framing around it is new. source="join" so the
// Worker/Resend can tell these subscribers apart from footer/grid signups.
function JoinPage({ onBack }) {
  const isMobile = useIsMobile(640);
  return (
    <div style={{background:S.bg,minHeight:'100vh',color:S.text,fontFamily:"'Inter',system-ui,sans-serif",display:'flex',flexDirection:'column'}}>
      <Nav onLogo={onBack}>
        <button onClick={onBack} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1.5,textTransform:'uppercase',padding:'5px 12px',borderRadius:2,whiteSpace:'nowrap'}}>← Shop</button>
      </Nav>
      <div style={{flex:1,display:'flex',flexDirection:'column',alignItems:'center',justifyContent:'center',padding:isMobile?'48px 20px':'72px 20px'}}>
        <div style={{maxWidth:560,width:'100%',textAlign:'center'}}>
          <div style={{marginBottom:28,display:'flex',justifyContent:'center'}}>
            <Logo scale={isMobile?0.9:1.1} />
          </div>
          <h1 style={{fontSize:isMobile?20:26,fontWeight:800,letterSpacing:0.3,lineHeight:1.25,margin:'0 0 18px'}}>
            Join to receive weekly news from our House Only community.
          </h1>
          <p style={{fontSize:isMobile?13:14,color:S.muted,lineHeight:1.7,margin:'0 auto 4px',maxWidth:440}}>
            Forthcoming releases, new arrivals and more.
          </p>
          <p style={{fontSize:isMobile?13:14,color:S.muted,lineHeight:1.7,margin:'0 auto 32px',maxWidth:440}}>
            Thank you for supporting our store.
          </p>
          <NewsletterSignup variant="footer" source="join" />
        </div>
      </div>
    </div>
  );
}


// ── PLAYER BAR (sticky bottom) ──────────────────────────────────
function PlayerBar({ isWished, onWishlistToggle, onOpenRelease }) {
  const p = usePlayer();
  const [queueOpen, setQueueOpen] = useState(false);
  const isMobile = useIsMobile(720);
  const barRef = useRef(null);
  // Sync the rendered player-bar height to a CSS variable so the root container's
  // bottom padding clears the bar exactly, on any layout (1-row desktop / 2-row mobile).
  useEffect(() => {
    if (!barRef.current) {
      document.documentElement.style.setProperty('--player-h', '0px');
      return;
    }
    const update = () => {
      if (barRef.current) {
        document.documentElement.style.setProperty('--player-h', `${barRef.current.offsetHeight}px`);
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(barRef.current);
    return () => { ro.disconnect(); document.documentElement.style.setProperty('--player-h', '0px'); };
  });
  if (!p) return null;
  const { current, currentRelease, isPlaying, progress, duration, position, volume, muted, queue, currentIdx,
          playNext, playPrev, togglePlayPause, seek, setVolPct, toggleMute } = p;

  // Hide entirely if nothing has been played yet
  if (!current || !currentRelease) return null;

  const wished = isWished && currentRelease ? isWished(currentRelease) : false;
  const trackName = (current.name || '').replace(/^\d+_\d+_/, '').replace(/\.(mp3|wav|flac|aac|ogg)$/i, '');
  const onScrub = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const clientX = e.clientX !== undefined ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : 0);
    const pct = (clientX - rect.left) / rect.width;
    seek(Math.max(0, Math.min(1, pct)));
  };

  // Shared building blocks
  const transport = (
    <div style={{ display:'flex', alignItems:'center', gap:8, flexShrink:0 }}>
      <button onClick={playPrev} aria-label="Previous" style={transportBtnStyle(currentIdx > 0)}>⏮</button>
      <button onClick={togglePlayPause} aria-label={isPlaying?'Pause':'Play'} style={{ ...transportBtnStyle(true), width:34, height:34, background:S.accent, color:'#080808' }}>{isPlaying?'⏸':'▶'}</button>
      <button onClick={playNext} aria-label="Next" style={transportBtnStyle(currentIdx < queue.length - 1)}>⏭</button>
    </div>
  );
  const scrubber = (
    <div style={{ display:'flex', alignItems:'center', gap:8, flex:1, minWidth:0 }}>
      <span style={{ fontSize:10, color:S.muted, fontFamily:'monospace', flexShrink:0 }}>{fmtTime(position)}</span>
      <div onClick={onScrub} onTouchStart={onScrub} style={{ flex:1, height:4, background:S.border, borderRadius:2, cursor:'pointer', position:'relative' }}>
        <div style={{ width:`${progress*100}%`, height:'100%', background:S.accent, borderRadius:2, transition:'width 0.1s' }} />
      </div>
      <span style={{ fontSize:10, color:S.muted, fontFamily:'monospace', flexShrink:0 }}>{fmtTime(duration)}</span>
    </div>
  );
  const coverInfo = (
    <div onClick={()=>currentRelease && onOpenRelease && onOpenRelease(currentRelease)} style={{ display:'flex', alignItems:'center', gap:10, minWidth:0, flex:isMobile?1:'0 1 auto', maxWidth:isMobile?'none':280, cursor:'pointer' }}>
      <div style={{ width:36, height:36, flexShrink:0, background:`linear-gradient(${currentRelease.g||'135deg,#1a1a2e,#16213e'})`, backgroundImage:coverSrc(currentRelease.coverUrl)?`url(${coverSrc(currentRelease.coverUrl)})`:'none', backgroundSize:'cover', backgroundPosition:'center', borderRadius:2 }} />
      <div style={{ minWidth:0, lineHeight:1.3, flex:1 }}>
        <div style={{ fontSize:11, fontWeight:700, color:S.text, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{trackName}</div>
        <div style={{ fontSize:10, color:S.muted, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{currentRelease.artist} — {currentRelease.title}</div>
      </div>
    </div>
  );
  const heart = onWishlistToggle && (
    <button onClick={()=>onWishlistToggle(currentRelease)} aria-label={wished?'Remove from wishlist':'Add to wishlist'} title={wished?'Remove from wishlist':'Add to wishlist'} style={{ background:'transparent', border:`1px solid ${wished?S.accent:S.border}`, color:wished?S.accent:S.muted, borderRadius:2, padding:'5px 7px', cursor:'pointer', display:'flex', alignItems:'center', flexShrink:0 }}>
      <HeartIcon wished={wished} size={12} />
    </button>
  );
  const queueBtn = (
    <button onClick={()=>setQueueOpen(o=>!o)} aria-label="Queue" title="Queue" style={{ background:queueOpen?S.accent:'transparent', border:`1px solid ${queueOpen?S.accent:S.border}`, color:queueOpen?'#080808':S.muted, borderRadius:2, padding:'5px 9px', cursor:'pointer', flexShrink:0, fontSize:11 }}>
      ☰ {queue.length}
    </button>
  );
  const volumeCtrl = (
    <div style={{ display:'flex', alignItems:'center', gap:6, flexShrink:0 }}>
      <button onClick={toggleMute} aria-label={muted?'Unmute':'Mute'} style={transportBtnStyle(true)}>{muted||volume===0?'🔇':volume<0.5?'🔉':'🔊'}</button>
      <input type="range" min="0" max="1" step="0.05" value={muted?0:volume} onChange={e=>setVolPct(parseFloat(e.target.value))} style={{ width:60, accentColor:S.accent, cursor:'pointer' }} />
    </div>
  );

  if (isMobile) {
    return (
      <>
        {queueOpen && <QueuePanel onClose={()=>setQueueOpen(false)} onOpenRelease={onOpenRelease} />}
        <div ref={barRef} style={{ position:'fixed', bottom:0, left:0, right:0, background:S.surf, borderTop:`1px solid ${S.border}`, zIndex:900, padding:'8px 12px', display:'flex', flexDirection:'column', gap:6, fontFamily:"'Inter',system-ui,sans-serif" }}>
          {/* Row 1: cover + info on left, heart + queue on right */}
          <div style={{ display:'flex', alignItems:'center', gap:10 }}>
            {coverInfo}
            {heart}
            {queueBtn}
          </div>
          {/* Row 2: scrubber + transport */}
          <div style={{ display:'flex', alignItems:'center', gap:10 }}>
            {scrubber}
            {transport}
          </div>
        </div>
      </>
    );
  }

  // Desktop: single row layout (unchanged)
  return (
    <>
      {queueOpen && <QueuePanel onClose={()=>setQueueOpen(false)} onOpenRelease={onOpenRelease} />}
      <div ref={barRef} style={{ position:'fixed', bottom:0, left:0, right:0, background:S.surf, borderTop:`1px solid ${S.border}`, zIndex:900, padding:'10px 14px', display:'flex', alignItems:'center', gap:14, fontFamily:"'Inter',system-ui,sans-serif" }}>
        {transport}
        {scrubber}
        {volumeCtrl}
        {coverInfo}
        {heart}
        {queueBtn}
      </div>
    </>
  );
}

function transportBtnStyle(enabled) {
  return { background:'transparent', border:'none', color: enabled?S.text:S.border, fontSize:13, width:28, height:28, borderRadius:'50%', display:'flex', alignItems:'center', justifyContent:'center', cursor:enabled?'pointer':'not-allowed', flexShrink:0 };
}

// ── QUEUE PANEL ────────────────────────────────────────────────
function QueuePanel({ onClose, onOpenRelease }) {
  const p = usePlayer();
  if (!p) return null;
  const { queue, currentIdx, removeFromQueue, clearQueue, jumpToQueueIdx } = p;

  return (
    <div style={{ position:'fixed', bottom:'var(--player-h, 64px)', right:14, left:'auto', width:340, maxWidth:'calc(100vw - 28px)', maxHeight:'60vh', background:S.surf, border:`1px solid ${S.border}`, borderRadius:4, zIndex:899, display:'flex', flexDirection:'column', boxShadow:'0 8px 24px rgba(0,0,0,0.5)', fontFamily:"'Inter',system-ui,sans-serif" }}>
      <div style={{ padding:'12px 14px', borderBottom:`1px solid ${S.border}`, display:'flex', alignItems:'center', justifyContent:'space-between' }}>
        <div style={{ fontSize:10, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700 }}>Queue · {queue.length}</div>
        <div style={{ display:'flex', gap:6 }}>
          {queue.length > 0 && <button onClick={clearQueue} style={{ background:'none', border:'none', color:S.muted, fontSize:9, letterSpacing:1.5, textTransform:'uppercase', cursor:'pointer', textDecoration:'underline' }}>Clear</button>}
          <button onClick={onClose} aria-label="Close queue" style={{ background:'none', border:'none', color:S.muted, fontSize:18, cursor:'pointer', padding:0, lineHeight:1 }}>×</button>
        </div>
      </div>
      <div style={{ overflowY:'auto', flex:1 }}>
        {queue.length === 0 && <div style={{ padding:'24px 14px', fontSize:11, color:S.muted, textAlign:'center', lineHeight:1.6 }}>Queue is empty.<br/>Tap ▶ on a release to start.</div>}
        {queue.map((item, i) => {
          const r = item.releaseSnap;
          const isCur = i === currentIdx;
          const trackName = (item.name || '').replace(/^\d+_\d+_/, '').replace(/\.(mp3|wav|flac|aac|ogg)$/i, '');
          return (
            <div key={i} style={{ display:'flex', alignItems:'center', gap:10, padding:'8px 14px', borderBottom:`1px solid ${S.border}`, background:isCur?'#141400':'transparent' }}>
              <div onClick={()=>onOpenRelease && onOpenRelease(r)} title="Open release details" style={{ width:32, height:32, flexShrink:0, background:`linear-gradient(${r.g||'135deg,#1a1a2e,#16213e'})`, backgroundImage:coverSrc(r.coverUrl)?`url(${coverSrc(r.coverUrl)})`:'none', backgroundSize:'cover', backgroundPosition:'center', borderRadius:2, cursor:'pointer' }} />
              <div onClick={()=>jumpToQueueIdx && jumpToQueueIdx(i)} title={isCur?'Restart this track':'Play this track'} style={{ minWidth:0, flex:1, lineHeight:1.3, cursor:'pointer' }}>
                <div style={{ fontSize:11, fontWeight:700, color:isCur?S.accent:S.text, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{trackName}</div>
                <div style={{ fontSize:9, color:S.muted, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{r.artist} — {r.title}</div>
              </div>
              <button onClick={()=>removeFromQueue(i)} aria-label="Remove from queue" title="Remove" style={{ background:'transparent', border:'none', color:S.muted, fontSize:14, cursor:'pointer', padding:'2px 6px', flexShrink:0 }}>×</button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Small play/queue icon buttons used on cards
function PlayIcon({ size=12, filled=false }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled?'currentColor':'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>
  );
}
function PauseIcon({ size=12 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
  );
}
function QueuePlusIcon({ size=12 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="6" x2="14" y2="6"/><line x1="3" y1="12" x2="14" y2="12"/><line x1="3" y1="18" x2="9" y2="18"/><line x1="18" y1="9" x2="18" y2="21"/><line x1="12" y1="15" x2="24" y2="15"/></svg>
  );
}

// ── RECORD CARD ────────────────────────────────────────────────
function HeartIcon({ wished, size=14 }) {
  return wished ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={S.accent} stroke={S.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
  ) : (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
  );
}

function RecordCard({ r, onOpen, onAdd, isWished, onWishlistToggle }) {
  const [hov, setHov] = useState(false);
  const wished = isWished ? isWished(r) : false;
  const player = usePlayer();
  const hasTracks = (r.tracks || []).length > 0;
  const isCurrentlyPlaying = player ? player.isReleasePlaying(r) : false;
  const isQueued = player ? player.isReleaseQueued(r) : false;
  // Multi-variant records (e.g. Deep Jungle Black/Coloured) must not quick-add
  // the default variant from the card — that silently buys Black. Instead the
  // card action opens the modal so the buyer picks the colour there.
  const hasVariantChoice = (r.variants?.length || 0) > 1;
  return (
    <div onMouseEnter={()=>setHov(true)} onMouseLeave={()=>setHov(false)} style={{ background:S.surf, border:`1px solid ${hov?'#2e2e2e':S.border}`, borderRadius:3, overflow:'hidden', transition:'border 0.15s, transform 0.15s', transform:hov?'translateY(-2px)':'none' }}>
      {/* La portada es un enlace de verdad a la ficha prerenderizada, con su
          barra final: asi cmd-clic y "abrir en pestaña nueva" funcionan, y el
          buscador ve el enlace. El clic normal lo cancela y abre el modal, que
          es lo de siempre. Los botones de la tarjeta —wishlist, play, cola,
          carrito— quedan FUERA del <a> a proposito: un <button> dentro de un
          <a> es HTML invalido y rompe el clic. */}
      <a
        href={r.slug ? `/products/${r.slug}/` : undefined}
        onClick={e=>{
          // Un clic con modificador —o que no sea el boton principal— es del
          // navegador: pestaña nueva, ventana, descarga. No se toca.
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
          e.preventDefault();
          onOpen(r);
        }}
        style={{ display:'block', position:'relative', paddingBottom:'100%', cursor:'pointer', textDecoration:'none', color:'inherit' }}>
        {/* Sin fondo: el `backgroundImage:'none'` de antes anulaba el gradiente
            del shorthand, asi que un disco sin portada se veia liso. Se
            mantiene igual, ahora sin el rodeo. */}
        <div style={{ position:'absolute', inset:0, overflow:'hidden' }}>
          {/* <img> y no fondo CSS: lleva alt y entra en Google Imagenes. La
              caja ya la reserva el paddingBottom de arriba, asi que cargar la
              imagen no mueve la rejilla. */}
          {coverSrc(r.coverUrl) && (
            <img
              src={coverSrc(r.coverUrl)}
              alt={[r.artist, r.title].filter(Boolean).join(' – ') || r.title || r.catalog}
              loading="lazy"
              style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover', objectPosition:'center', display:'block' }}
            />
          )}
          <div style={{ position:'absolute', bottom:0, left:0, right:0, padding:'4px 8px', background:'rgba(0,0,0,0.5)', fontFamily:'monospace', fontSize:7, color:'rgba(255,255,255,0.35)', letterSpacing:2 }}>{r.catalog}</div>
          {hov&&<div style={{ position:'absolute', inset:0, background:'rgba(0,0,0,0.55)', display:'flex', alignItems:'center', justifyContent:'center', backdropFilter:'blur(2px)' }}><span style={{ color:S.text, fontSize:10, letterSpacing:2, fontWeight:700, textTransform:'uppercase' }}>View Details</span></div>}
        </div>
      </a>
      <div style={{ padding:'12px 12px 14px' }}>
        <div style={{ fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:3 }}>{r.label}</div>
        <div style={{ fontSize:13, fontWeight:700, color:S.text, lineHeight:1.3, marginBottom:2 }}>{r.title}</div>
        <div style={{ fontSize:11, color:S.muted, marginBottom:10 }}>{r.artist}</div>
        <div style={{ display:'flex', flexDirection:'column', alignItems:'stretch', justifyContent:'space-between', gap:8 }}>
          <span style={{ fontSize:15, fontWeight:800, color:S.accent }}>{precioDe(r)}</span>
          <div style={{ display:'flex', alignItems:'center', gap:4, justifyContent:'flex-end' }}>
            {onWishlistToggle && (
              <button
                onClick={e=>{e.stopPropagation();onWishlistToggle(r);}}
                aria-label={wished?'Remove from wishlist':'Add to wishlist'}
                title={wished?'Remove from wishlist':'Add to wishlist'}
                style={{ background:'transparent', border:`1px solid ${wished?S.accent:S.border}`, color:wished?S.accent:S.muted, borderRadius:2, padding:'5px 7px', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', transition:'all 0.15s' }}>
                <HeartIcon wished={wished} size={12} />
              </button>
            )}
            {hasTracks && player && (
              <button
                onClick={e=>{e.stopPropagation(); isCurrentlyPlaying ? player.togglePlayPause() : player.playRelease(r);}}
                aria-label={isCurrentlyPlaying?'Pause':'Play preview'}
                title={isCurrentlyPlaying?'Pause':'Play preview'}
                style={{ background:'transparent', border:`1px solid ${isCurrentlyPlaying?S.accent:S.border}`, color:isCurrentlyPlaying?S.accent:S.muted, borderRadius:2, padding:'5px 7px', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', transition:'all 0.15s' }}>
                {isCurrentlyPlaying ? <PauseIcon size={12} /> : <PlayIcon size={12} filled />}
              </button>
            )}
            {hasTracks && player && (
              <button
                onClick={e=>{e.stopPropagation(); player.addToQueue(r);}}
                aria-label="Add to queue"
                title={isQueued?'Already in queue — add again':'Add to queue'}
                style={{ background:'transparent', border:`1px solid ${isQueued?S.accent:S.border}`, color:isQueued?S.accent:S.muted, borderRadius:2, padding:'5px 7px', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', transition:'all 0.15s' }}>
                <QueuePlusIcon size={12} />
              </button>
            )}
            {(() => {
              // PRE-ORDER takes precedence over everything: a forthcoming
              // release is purchasable now (paid checkout, oversell enabled),
              // so it gets a "+ Pre-order" add-to-cart button just like an
              // in-stock record. The full-width REQUEST button below is for
              // backorders only and is suppressed for forthcoming (see below).
              // Un pre-order ya salido y sin stock NO ofrece pagar: su accion es
              // la peticion, en el boton ancho de abajo, asi que este hueco queda
              // vacio igual que en un backorder.
              if (esPeticionDeForthcoming(r)) return null;
              if (isForthcoming(r)) {
                if (hasVariantChoice) return <button onClick={e=>{e.stopPropagation();onOpen(r);}} title="Choose a version, then pre-order" style={{ background:hov?S.accent:S.border, color:hov?'#080808':S.muted, border:'none', borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'5px 10px', textTransform:'uppercase', transition:'all 0.15s', whiteSpace:'nowrap' }}>Options</button>;
                return <button onClick={e=>{e.stopPropagation();onAdd(r);}} title="Pre-order — pay now, ships when it arrives" style={{ background:hov?S.accent:S.border, color:hov?'#080808':S.muted, border:'none', borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'5px 10px', textTransform:'uppercase', transition:'all 0.15s', whiteSpace:'nowrap' }}>+ Pre-order</button>;
              }
              const eligible = isBackorderEligible(r);
              // For backorder-eligible cards, the action goes on its own line below
              // (full-width REQUEST button), so this slot stays empty.
              if (r.stock === 0 && eligible) return null;
              if (r.stock > 0) {
                if (hasVariantChoice) return <button onClick={e=>{e.stopPropagation();onOpen(r);}} title="Choose a version before adding to cart" style={{ background:hov?S.accent:S.border, color:hov?'#080808':S.muted, border:'none', borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'5px 10px', textTransform:'uppercase', transition:'all 0.15s', whiteSpace:'nowrap' }}>Options</button>;
                return <button onClick={e=>{e.stopPropagation();onAdd(r);}} style={{ background:S.accent, color:'#080808', border:'none', borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'5px 10px', textTransform:'uppercase', whiteSpace:'nowrap' }}>+ Cart</button>;
              }
              return <button disabled style={{ background:S.border, color:S.muted, border:'none', borderRadius:2, cursor:'not-allowed', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'5px 10px', textTransform:'uppercase', opacity:0.4, whiteSpace:'nowrap' }}>Sold Out</button>;
            })()}
          </div>
        </div>
        {r.stock>0&&r.stock<=3&&!isForthcoming(r)&&<div style={{ fontSize:8, color:'#ff8800', marginTop:5, letterSpacing:1, textTransform:'uppercase' }}>Only {r.stock} left</div>}
        {isForthcoming(r) && (
          <div style={{ fontSize:8, color:S.accent, marginTop:5, letterSpacing:1, textTransform:'uppercase', fontWeight:700 }}>{etiquetaForthcoming(r)}</div>
        )}
        {((!isForthcoming(r) && r.stock===0 && isBackorderEligible(r)) || esPeticionDeForthcoming(r)) && (
          <button onClick={e=>{e.stopPropagation();onOpen(r);}} title="Request this release — we'll confirm availability" style={{ marginTop:8, width:'100%', background:hov?S.accent:'transparent', color:hov?'#080808':S.accent, border:`1px solid ${S.accent}`, borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, padding:'7px 10px', textTransform:'uppercase', transition:'all 0.15s', whiteSpace:'nowrap', fontFamily:'inherit' }}>Request</button>
        )}
        {!isForthcoming(r) && r.stock===0 && !isBackorderEligible(r) && <div style={{ fontSize:8, color:S.danger, marginTop:5, letterSpacing:1, textTransform:'uppercase' }}>Out of stock</div>}
      </div>
    </div>
  );
}

// ── FORTHCOMING ROW ────────────────────────────────────────────
// The default list-layout for the Forthcoming section. Structured like a
// distributor release list (cover left, artist/title + capped description in
// the middle, metadata block right) but in the store's own dark/accent theme.
// Shows the fields that exist on the record today: Label · Cat-No · Expected
// date · Genre · Price. Barcode/Configuration are deferred until the importer
// populates them. Description is the same `desc` shown elsewhere, capped to ~2
// lines (full text on click → modal). Pre-order button reuses the paid
// add-to-cart flow (oversell-enabled), identical to the card's + Pre-order.
function ForthcomingRow({ r, onOpen, onAdd, isWished, onWishlistToggle }) {
  const isMobile = useIsMobile(640);
  const player = usePlayer();
  const wished = isWished?.(r);
  const cover = coverSrc(r.coverUrl);
  const yaSalido = esPeticionDeForthcoming(r);
  const expected = etiquetaForthcoming(r);
  const hasTracks = (r.tracks || []).length > 0;
  const isCurrentlyPlaying = player ? player.isReleasePlaying(r) : false;
  const isQueued = player ? player.isReleaseQueued(r) : false;
  const metaRow = (k, v) => v ? (
    <div style={{ display:'flex', gap:8, fontSize:11, lineHeight:1.5, minWidth:0 }}>
      <span style={{ color:S.muted, minWidth:74, flexShrink:0, textTransform:'uppercase', letterSpacing:0.5, fontSize:9, paddingTop:1 }}>{k}</span>
      <span style={{ color:S.text, minWidth:0, wordBreak:'break-word' }}>{v}</span>
    </div>
  ) : null;
  const iconBtn = (active) => ({ background:'transparent', border:`1px solid ${active?S.accent:S.border}`, color:active?S.accent:S.muted, borderRadius:2, padding:'7px 9px', cursor:'pointer', display:'flex', alignItems:'center', justifyContent:'center', transition:'all 0.15s' });
  return (
    <div style={{ display:'flex', flexDirection:isMobile?'column':'row', gap:isMobile?12:18, padding:'18px 0', borderBottom:`1px solid ${S.border}`, alignItems:'flex-start', width:'100%', boxSizing:'border-box', minWidth:0 }}>
      {/* Cover */}
      <div onClick={()=>onOpen(r)} style={{ width:isMobile?'100%':120, height:isMobile?200:120, flexShrink:0, background:`linear-gradient(${r.g})`, borderRadius:2, cursor:'pointer', overflow:'hidden', position:'relative' }}>
        {cover && <img src={cover} alt="" style={{ width:'100%', height:'100%', objectFit:'cover', display:'block' }} />}
      </div>

      {/* Middle: artist / title / capped description — left aligned */}
      <div onClick={()=>onOpen(r)} style={{ flex:1, minWidth:0, cursor:'pointer', textAlign:'left' }}>
        <div style={{ fontSize:15, fontWeight:800, color:S.text, lineHeight:1.2 }}>{r.artist}</div>
        <div style={{ fontSize:13, color:S.muted, marginTop:2, marginBottom:8 }}>{r.title}</div>
        {r.desc && (
          <p style={{ fontSize:11, color:S.muted, lineHeight:1.6, margin:0, display:'-webkit-box', WebkitLineClamp:4, WebkitBoxOrient:'vertical', overflow:'hidden', width:'100%', maxWidth:620 }}>{r.desc}</p>
        )}
        {/* Play / queue — same functionality as the grid card; only shown when the release has audio */}
        {hasTracks && player && (
          <div style={{ display:'flex', gap:6, marginTop:12 }}>
            <button onClick={e=>{e.stopPropagation(); isCurrentlyPlaying ? player.togglePlayPause() : player.playRelease(r);}} aria-label={isCurrentlyPlaying?'Pause':'Play preview'} title={isCurrentlyPlaying?'Pause':'Play preview'} style={iconBtn(isCurrentlyPlaying)}>
              {isCurrentlyPlaying ? <PauseIcon size={12} /> : <PlayIcon size={12} filled />}
            </button>
            <button onClick={e=>{e.stopPropagation(); player.addToQueue(r);}} aria-label="Add to queue" title={isQueued?'Already in queue — add again':'Add to queue'} style={iconBtn(isQueued)}>
              <QueuePlusIcon size={12} />
            </button>
          </div>
        )}
      </div>

      {/* Right: metadata at top (left-aligned), price + pre-order flush to the
          right margin below — lines up under the LIST/GRID toggle. */}
      <div style={{ width:isMobile?'100%':240, flexShrink:0, display:'flex', flexDirection:'column', gap:5, textAlign:'left', boxSizing:'border-box', minWidth:0 }}>
        {metaRow('Label', r.label)}
        {metaRow('Cat-No', r.catalog)}
        <div style={{ display:'flex', gap:8, fontSize:11, lineHeight:1.5, minWidth:0 }}>
          <span style={{ color:S.muted, minWidth:74, flexShrink:0, textTransform:'uppercase', letterSpacing:0.5, fontSize:9, paddingTop:1 }}>{yaSalido ? 'Status' : 'Expected'}</span>
          <span style={{ color:S.accent, fontWeight:700, minWidth:0, wordBreak:'break-word' }}>{expected.replace(/^Expected\s/, '')}</span>
        </div>
        {metaRow('Genre', r.genre)}
        <div style={{ display:'flex', alignItems:'center', justifyContent:'flex-end', gap:10, marginTop:8 }}>
          <span style={{ fontSize:18, fontWeight:800, color:S.accent }}>{precioDe(r)}</span>
        </div>
        <div style={{ display:'flex', gap:8, marginTop:6, alignItems:'center', justifyContent:'flex-end' }}>
          {yaSalido
            ? <button onClick={()=>onOpen(r)} title="Request this release — we'll confirm availability" style={{ flex:1, background:'transparent', color:S.accent, border:`1px solid ${S.accent}`, borderRadius:2, cursor:'pointer', fontSize:10, fontWeight:800, letterSpacing:1.5, padding:'9px 12px', textTransform:'uppercase', whiteSpace:'nowrap', fontFamily:'inherit' }}>Request</button>
            : <button onClick={()=>onAdd(r)} title="Pre-order — pay now, ships when it arrives" style={{ flex:1, background:S.accent, color:'#080808', border:'none', borderRadius:2, cursor:'pointer', fontSize:10, fontWeight:800, letterSpacing:1.5, padding:'9px 12px', textTransform:'uppercase', whiteSpace:'nowrap', fontFamily:'inherit' }}>Pre-order</button>}
          {onWishlistToggle && (
            <button onClick={()=>onWishlistToggle(r)} aria-label={wished?'Remove from wishlist':'Add to wishlist'} title={wished?'Remove from wishlist':'Add to wishlist'} style={{ background:'transparent', border:`1px solid ${wished?S.accent:S.border}`, color:wished?S.accent:S.muted, borderRadius:2, padding:'8px 10px', cursor:'pointer', display:'flex', alignItems:'center' }}>
              <HeartIcon wished={wished} size={13} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
//
// Renders inside the Modal when a release is backorder-eligible (stock=0 AND
// year >= currentYear-1). Customer fills email + name + shipping address +
// optional note; on submit, calls submitBackorderRequest() which creates a
// Shopify draft order. After submit, replaces the form with an inline
// "request received" confirmation.
//
// Customer is NOT charged at this point. Eduardo confirms availability with
// the distributor in Shopify admin, then sends an invoice from the draft
// order — customer pays online via the Shopify checkout link.
function BackorderRequestForm({ release }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [address1, setAddress1] = useState('');
  const [address2, setAddress2] = useState('');
  const [city, setCity] = useState('');
  const [zip, setZip] = useState('');
  const [country, setCountry] = useState('Spain');
  const [province, setProvince] = useState('');
  const [phone, setPhone] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [err, setErr] = useState('');

  const onSubmit = async () => {
    setErr('');
    // Basic client-side validation (server validates again)
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setErr('Please enter a valid email address.');
      return;
    }
    if (!name.trim() || !address1.trim() || !city.trim() || !country.trim() || !zip.trim()) {
      setErr('Name, address, city, country and postal code are required.');
      return;
    }
    if (!release?.shopifyVariantId) {
      setErr('Sorry, this release cannot be requested right now.');
      return;
    }
    setSubmitting(true);
    try {
      await submitBackorderRequest({
        variantId: release.shopifyVariantId,
        productHandle: release.slug,
        productTitle: release.title,
        productArtist: release.artist,
        productPrice: release.price,
        email: email.trim(),
        name: name.trim(),
        address1: address1.trim(),
        address2: address2.trim(),
        city: city.trim(),
        province: province.trim(),
        country: country.trim(),
        zip: zip.trim(),
        phone: phone.trim(),
        note: note.trim(),
      });
      setSubmitted(true);
    } catch (e) {
      setErr(e.message || 'Something went wrong. Please try again or contact us.');
    }
    setSubmitting(false);
  };

  if (submitted) {
    return (
      <div style={{ marginTop:20, padding:'18px 16px', background:'#0e1a0e', border:`1px solid ${S.accent}`, borderRadius:3 }}>
        <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:8 }}>
          <div style={{ width:24, height:24, borderRadius:'50%', background:S.accent, color:'#080808', display:'flex', alignItems:'center', justifyContent:'center', fontSize:14, fontWeight:900 }}>✓</div>
          <div style={{ fontSize:12, fontWeight:700, color:S.accent, letterSpacing:1, textTransform:'uppercase' }}>Request Received</div>
        </div>
        <p style={{ fontSize:11, color:S.muted, lineHeight:1.7, margin:0 }}>
          Thanks {name.split(/\s+/)[0] || 'for your request'}. We've recorded your request for <strong style={{color:S.text}}>{release.title}</strong>. We'll check availability with our distributor and email you within 24-48 hours. If we can source it, you'll receive a payment link to complete the order. No payment has been taken at this stage.
        </p>
      </div>
    );
  }

  const inputStyle = { background:S.bg, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'8px 10px', fontSize:12, fontFamily:'inherit', outline:'none', width:'100%', boxSizing:'border-box' };
  const labelStyle = { fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:4, display:'block', fontWeight:700 };

  return (
    <div style={{ marginTop:14 }}>
      <div style={{ fontSize:11, color:S.accent, letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, marginBottom:6 }}>Request this release</div>
      <p style={{ fontSize:11, color:S.muted, lineHeight:1.6, margin:'0 0 14px' }}>
        Out of stock, but recent — we may still be able to source this from our distributor. Submit a request and we'll confirm within 24-48 hours. <strong style={{color:S.text}}>You won't be charged now</strong>; if available, we'll send you a payment link.
      </p>
      <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:10 }}>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Name *</label>
          <input value={name} onChange={e=>setName(e.target.value)} style={inputStyle} placeholder="Full name" />
        </div>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Email *</label>
          <input type="email" value={email} onChange={e=>setEmail(e.target.value)} style={inputStyle} placeholder="you@example.com" />
        </div>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Address Line 1 *</label>
          <input value={address1} onChange={e=>setAddress1(e.target.value)} style={inputStyle} placeholder="Street address" />
        </div>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Address Line 2</label>
          <input value={address2} onChange={e=>setAddress2(e.target.value)} style={inputStyle} placeholder="Apt, suite, etc. (optional)" />
        </div>
        <div>
          <label style={labelStyle}>City *</label>
          <input value={city} onChange={e=>setCity(e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label style={labelStyle}>Postal Code *</label>
          <input value={zip} onChange={e=>setZip(e.target.value)} style={inputStyle} />
        </div>
        <div>
          <label style={labelStyle}>State / Province</label>
          <input value={province} onChange={e=>setProvince(e.target.value)} style={inputStyle} placeholder="(optional)" />
        </div>
        <div>
          <label style={labelStyle}>Country *</label>
          <input value={country} onChange={e=>setCountry(e.target.value)} style={inputStyle} />
        </div>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Phone</label>
          <input type="tel" value={phone} onChange={e=>setPhone(e.target.value)} style={inputStyle} placeholder="(optional, helps with shipping)" />
        </div>
        <div style={{ gridColumn:'1 / -1' }}>
          <label style={labelStyle}>Anything we should know?</label>
          <textarea value={note} onChange={e=>setNote(e.target.value)} rows={2} style={{...inputStyle, resize:'vertical', minHeight:50}} placeholder="(optional — gift, ship together with another order, etc.)" />
        </div>
      </div>
      {err && <div style={{ fontSize:11, color:S.danger, marginTop:10 }}>{err}</div>}
      <div style={{ marginTop:14 }}>
        <button onClick={onSubmit} disabled={submitting} style={{ background:submitting?S.border:S.accent, color:submitting?S.muted:'#080808', border:'none', borderRadius:2, cursor:submitting?'wait':'pointer', fontSize:11, fontWeight:800, letterSpacing:1.5, padding:'10px 22px', textTransform:'uppercase', fontFamily:'inherit', transition:'all 0.15s' }}>
          {submitting ? 'Submitting…' : 'Submit Request'}
        </button>
      </div>
    </div>
  );
}

// ── MODAL ──────────────────────────────────────────────────────
function cleanTrackName(name) {
  return name.replace(/^\d+_\d+_/, '').trim();
}

function TrackPlayer({ tracks, release }) {
  const player = usePlayer();
  if (!tracks || !tracks.length) return null;

  // Determine which track (if any) of THIS release is currently playing in the
  // global player. If the global current item belongs to this release, light up
  // the matching row; otherwise nothing here is "active" even if something
  // unrelated is playing.
  const cur = player?.current;
  const playingThisRelease = cur && release && cur.releaseId === release.id;
  const activeTrackIdx = (playingThisRelease && player.isPlaying) ? cur.trackIdx : null;
  const prog = playingThisRelease ? player.progress * 100 : 0;

  const onClickTrack = (i) => {
    if (!player || !release) return;
    if (playingThisRelease && cur.trackIdx === i) {
      // Toggle pause/resume on the currently-playing track
      player.togglePlayPause();
      return;
    }
    if (playingThisRelease) {
      // Same release already queued — just jump to the clicked track
      // Find the queue index of the clicked track for this release
      // (simpler: this release's tracks were queued contiguously, so cur.trackIdx -> player.currentIdx maps directly)
      const offset = i - cur.trackIdx;
      player.jumpToQueueIdx(player.currentIdx + offset);
      return;
    }
    // Different release (or nothing playing): insert this release into the queue and start at clicked track.
    player.playRelease({ ...release, tracks }, i);
  };

  return (
    <div style={{ marginBottom:14 }}>
      {tracks.map((t, i) => {
        const isActive = activeTrackIdx === i;
        return (
          <div key={i} onClick={() => onClickTrack(i)} style={{ display:'flex', alignItems:'center', gap:10, padding:'7px 8px', borderBottom:`1px solid ${S.border}`, cursor:'pointer', background: isActive ? '#141400' : 'transparent', borderRadius:2 }}>
            <div style={{ width:20, height:20, borderRadius:'50%', background: isActive ? S.accent : S.border, display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0, fontSize:9, color: isActive ? '#080808' : S.muted }}>
              {isActive ? '⏸' : '▶'}
            </div>
            <span style={{ fontSize:11, color: isActive ? S.accent : S.muted, flex:1 }}>{cleanTrackName(t.name)}</span>
            {isActive && (
              <div style={{ width:60, height:2, background:S.border, borderRadius:1, overflow:'hidden', flexShrink:0 }}>
                <div style={{ width:`${prog}%`, height:'100%', background:S.accent, transition:'width 0.1s' }} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Modal({ r, onClose, onAdd, isWished, onWishlistToggle, onNavigate, onOpenRecord, auth, onSignIn, followSlugs, onFollowChange }) {
  // Variant choice (Deep Jungle colour editions: Black / Coloured). Hook must
  // run unconditionally, so it sits before the null guard. When the selected
  // id belongs to a previously-opened product we fall back to the first
  // variant, so no reset-on-open effect is needed.
  const [variantId, setVariantId] = useState(null);
  const disco = r && !r.isGiftCard ? r : null;
  // El titulo de la ficha mientras esta abierta, el mismo que lleva el HTML
  // prerenderizado (tituloFicha, lib/ficha-seo.mjs).
  useEffect(()=>{
    if (!disco) return;
    const antes = document.title;
    document.title = tituloFicha(disco);
    return () => { document.title = antes; };
  },[disco]);
  // "More from …": los mismos enlaces que el HTML prerenderizado. Se guardan
  // con el slug de su disco para no pintar los del anterior mientras llegan.
  const [rel, setRel] = useState({ slug: null, items: [] });
  useEffect(()=>{
    if (!disco) return;
    let vivo = true;
    fetchRelacionadas(disco)
      .then(cands => { if (vivo) setRel({ slug: disco.slug, items: relacionadas(disco, cands) }); })
      .catch(() => { /* sin enlaces: la ficha sigue igual */ });
    return () => { vivo = false; };
  },[disco]);
  const bloqueSeo = useMemo(
    () => disco ? bloqueFichaHtml(disco, rel.slug === disco.slug ? rel.items : [], S) : '',
    [disco, rel]);
  // Los enlaces del bloque son <a href> de verdad; el clic normal abre la ficha
  // sin recargar, con el handle que lleva cada enlace.
  const clicBloque = e => {
    const a = e.target.closest && e.target.closest('a[data-handle]');
    if (!a || !onOpenRecord) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    const handle = a.getAttribute('data-handle');
    if (!handle) return;
    e.preventDefault();
    fetchShopifyProductByHandle(handle).then(p => { if (p) onOpenRecord(p); }).catch(() => { window.location.href = a.href; });
  };
  if (!r) return null;
  const variants = r.variants || [];
  const hasChoice = variants.length > 1;
  const selVariant = variants.find(v => v.id === variantId) || variants[0] || null;
  const shownStock = hasChoice && selVariant ? selVariant.stock : r.stock;
  // La tarjeta regalo tiene una imagen por importe: cambia con el selector.
  const portada = portadaDe(r, selVariant);
  // Cart lines are keyed by record id; give each variant its own line and
  // point checkout at the chosen variant. Single-variant records pass through
  // untouched (same object as before).
  const addSelected = rec => onAdd(lineaDeVariante(rec, hasChoice ? selVariant : null));
  const tracks = r.tracks || [];
  const wished = isWished ? isWished(r) : false;
  return (
    <div onClick={onClose} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.88)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:1000, padding:20, backdropFilter:'blur(4px)' }}>
      <div onClick={e=>e.stopPropagation()} style={{ background:S.surf, border:`1px solid ${S.border}`, borderRadius:4, maxWidth:680, width:'100%', maxHeight:'90vh', overflow:'auto' }}>
        <div style={{ display:'flex', flexWrap:'wrap' }}>
          <div style={{ width:240, flexShrink:0, position:'relative' }}>
            <div style={{ paddingBottom:'100%', position:'relative', background:`linear-gradient(${r.g})` }}>
              {coverSrc(portada) && <img src={coverSrc(portada)} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover', display:'block' }} />}
              {r.isGiftCard && !coverSrc(portada) && (
                <div style={{ position:'absolute', inset:0, display:'flex', flexDirection:'column', justifyContent:'flex-end', padding:22 }}>
                  <span style={{ fontSize:10, color:S.muted, letterSpacing:3, textTransform:'uppercase', fontWeight:700 }}>House Only</span>
                  <span style={{ fontSize:26, color:S.accent, fontWeight:800, letterSpacing:1, textTransform:'uppercase', lineHeight:1.1 }}>Gift card</span>
                </div>
              )}
            </div>
          </div>
          <div style={{ flex:1, minWidth:220, padding:'28px 26px 24px' }}>
            {/* La X va en S.text, el mismo blanco del titulo y del artista: en
                movil, sobre el panel oscuro, en S.muted no se veia. El area
                pulsable sube a 44x44 con padding transparente, y los margenes
                negativos devuelven la caja de flujo a su tamaño anterior
                (24x25) para que el icono no se mueva ni empuje al sello. */}
            <button onClick={onClose} aria-label="Close" style={{ float:'right', background:'none', border:'none', color:S.text, cursor:'pointer', fontSize:20, padding:'12px 16px', margin:'-11px -10px' }}>×</button>
            {r.isGiftCard ? (
              <FichaTarjetaRegalo r={r} variants={variants} selVariant={selVariant} setVariantId={setVariantId}
                onAdd={()=>{addSelected(r);onClose();}} />
            ) : (<>
            {/* Fase 5b: el sello y el artista llevan a su ficha de entidad. Si el
                nombre no resuelve, EntityLink pinta el texto de siempre. */}
            {/* El sello con su control; el catno baja a su propia linea para que
                el control no lo empuje fuera de la vista en movil. */}
            <div style={{ fontSize:11, color:S.muted, letterSpacing:1, marginBottom:6, lineHeight:2 }}>
              <EntityLink kind="label" raw={r.label} onNavigate={onNavigate} auth={auth} onSignIn={onSignIn} followSlugs={followSlugs} onFollowChange={onFollowChange} />
            </div>
            {r.catalog && <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', marginBottom:6 }}>{r.catalog}</div>}
            <h2 style={{ margin:'0 0 4px', fontSize:18, fontWeight:800, color:S.text }}>{r.title}</h2>
            {/* Mismo tratamiento que el titulo, por decision de Eduardo: en un
                disco el artista y el titulo son la misma cosa leida en dos
                partes. El sello se queda pequeño y apagado, que alli si es
                contexto. */}
            <div style={{ fontSize:18, color:S.text, fontWeight:800, marginBottom:14, lineHeight:1.9 }}>
              <EntityLink kind="artist" raw={r.artist} onNavigate={onNavigate} auth={auth} onSignIn={onSignIn} followSlugs={followSlugs} onFollowChange={onFollowChange} />
            </div>
            <div style={{ display:'flex', gap:6, marginBottom:14, flexWrap:'wrap' }}>
              {[r.genre,r.year].filter(Boolean).map(v=><span key={v} style={{ fontSize:9, fontWeight:700, letterSpacing:1, padding:'2px 8px', borderRadius:2, background:S.border, color:S.muted, textTransform:'uppercase' }}>{v}</span>)}
            </div>
            {/*
              Layout differs for backorder-eligible products. Their action (request form)
              has to be visible without scrolling past the description, so we render:
                price/heart row → form → description → tracks
              For in-stock and truly-OOS products, we keep the original order:
                description → tracks → price/heart/cart row.
            */}
            {(!isForthcoming(r) && r.stock === 0 && isBackorderEligible(r)) || esPeticionDeForthcoming(r) ? (
              <>
                <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:6 }}>
                  <span style={{ fontSize:22, fontWeight:800, color:S.accent }}>{precioDe(r)}</span>
                  {onWishlistToggle && (
                    <button
                      onClick={()=>onWishlistToggle(r)}
                      aria-label={wished?'Remove from wishlist':'Add to wishlist'}
                      title={wished?'Remove from wishlist':'Add to wishlist'}
                      style={{ background:'transparent', border:`1px solid ${wished?S.accent:S.border}`, color:wished?S.accent:S.muted, borderRadius:2, padding:'8px 11px', cursor:'pointer', display:'flex', alignItems:'center', gap:6, fontSize:10, fontFamily:'inherit', letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, transition:'all 0.15s' }}>
                      <HeartIcon wished={wished} size={13} />
                    </button>
                  )}
                </div>
                {esPeticionDeForthcoming(r) && (
                  <div style={{ fontSize:10, color:S.accent, letterSpacing:1, textTransform:'uppercase', fontWeight:700, marginBottom:8 }}>Released · available on request</div>
                )}
                <BackorderRequestForm release={r} />
                {r.desc && <p style={{ fontSize:11, color:S.muted, lineHeight:1.75, margin:'20px 0 16px' }}>{r.desc}</p>}
                {/* Sin reproductor pero con lista en el texto: se pinta como
                    lista, que es lo que es. Antes salia corrida dentro de la
                    descripcion. */}
                {tracks.length === 0 && (r.descTracks||[]).length > 0 && (
                  <div style={{ marginBottom:14 }}>
                    <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', marginBottom:6 }}>Tracklist</div>
                    {(r.descTracks||[]).map((t,i)=>(
                      <div key={i} style={{ fontSize:11, color:S.muted, padding:'4px 0', borderBottom:`1px solid ${S.border}` }}>{t}</div>
                    ))}
                  </div>
                )}
                {tracks.length > 0
                  ? <TrackPlayer tracks={tracks} release={r} />
                  : (r.tracks||[]).length > 0 && (
                    <div style={{ marginBottom:14 }}>
                      {(r.tracks||[]).map((t,i)=>(
                        <div key={i} style={{ display:'flex', justifyContent:'space-between', padding:'5px 0', borderBottom:`1px solid ${S.border}`, fontSize:11, color:S.muted }}>
                          <span>{String.fromCharCode(65+i)}. {t.t}</span>
                          <span style={{ fontFamily:'monospace' }}>{t.d}</span>
                        </div>
                      ))}
                    </div>
                  )
                }
              </>
            ) : (
              <>
                {r.desc && <p style={{ fontSize:11, color:S.muted, lineHeight:1.75, marginBottom:16 }}>{r.desc}</p>}
                {/* Sin reproductor pero con lista en el texto: se pinta como
                    lista, que es lo que es. Antes salia corrida dentro de la
                    descripcion. */}
                {tracks.length === 0 && (r.descTracks||[]).length > 0 && (
                  <div style={{ marginBottom:14 }}>
                    <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', marginBottom:6 }}>Tracklist</div>
                    {(r.descTracks||[]).map((t,i)=>(
                      <div key={i} style={{ fontSize:11, color:S.muted, padding:'4px 0', borderBottom:`1px solid ${S.border}` }}>{t}</div>
                    ))}
                  </div>
                )}
                {tracks.length > 0
                  ? <TrackPlayer tracks={tracks} release={r} />
                  : (r.tracks||[]).length > 0 && (
                    <div style={{ marginBottom:14 }}>
                      {(r.tracks||[]).map((t,i)=>(
                        <div key={i} style={{ display:'flex', justifyContent:'space-between', padding:'5px 0', borderBottom:`1px solid ${S.border}`, fontSize:11, color:S.muted }}>
                          <span>{String.fromCharCode(65+i)}. {t.t}</span>
                          <span style={{ fontFamily:'monospace' }}>{t.d}</span>
                        </div>
                      ))}
                    </div>
                  )
                }
                {hasChoice && (
                  <div style={{ marginTop:18, display:'flex', gap:8, flexWrap:'wrap' }}>
                    {variants.map(v => {
                      const sel = selVariant && v.id === selVariant.id;
                      return (
                        <button key={v.id} onClick={()=>setVariantId(v.id)}
                          style={{ background:sel?'rgba(198,255,0,0.08)':'transparent', border:`1px solid ${sel?S.accent:S.border}`, color:sel?S.accent:S.muted, borderRadius:2, padding:'7px 12px', cursor:'pointer', fontSize:10, fontFamily:'inherit', letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, transition:'all 0.15s' }}>
                          {v.option} · {precioDe(v)}
                        </button>
                      );
                    })}
                  </div>
                )}
                <div style={{ marginTop:20, display:'flex', alignItems:'center', gap:10 }}>
                  <span style={{ fontSize:22, fontWeight:800, color:S.accent }}>{precioDe(hasChoice && selVariant ? selVariant : r)}</span>
                  {onWishlistToggle && (
                    <button
                      onClick={()=>onWishlistToggle(r)}
                      aria-label={wished?'Remove from wishlist':'Add to wishlist'}
                      title={wished?'Remove from wishlist':'Add to wishlist'}
                      style={{ background:'transparent', border:`1px solid ${wished?S.accent:S.border}`, color:wished?S.accent:S.muted, borderRadius:2, padding:'8px 11px', cursor:'pointer', display:'flex', alignItems:'center', gap:6, fontSize:10, fontFamily:'inherit', letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, transition:'all 0.15s' }}>
                      <HeartIcon wished={wished} size={13} />
                      <span style={{ display:'none' }}>{wished?'Wished':'Wishlist'}</span>
                    </button>
                  )}
                  {isForthcoming(r)
                    ? (
                      <div style={{ display:'flex', flexDirection:'column', gap:6, flex:1 }}>
                        <Btn ch="Pre-order" onClick={()=>{addSelected(r);onClose();}} full />
                        <span style={{ fontSize:10, color:S.accent, letterSpacing:1, textTransform:'uppercase', fontWeight:700 }}>{formatExpected(addDays(r.releaseDate, 14))}</span>
                        <span style={{ fontSize:9, color:S.muted, lineHeight:1.5 }}>Pay now to reserve your copy. Ships when it arrives — estimated date above.</span>
                      </div>
                    )
                    : shownStock > 0
                    ? <Btn ch="Add to Cart" onClick={()=>{addSelected(r);onClose();}} full />
                    : <Btn ch="Out of Stock" disabled full />
                  }
                </div>
              </>
            )}
            </>)}
          </div>
        </div>
        {bloqueSeo && <div onClick={clicBloque} dangerouslySetInnerHTML={{ __html: bloqueSeo }} />}
      </div>
    </div>
  );
}

/**
 * El cuerpo de la ficha cuando es la tarjeta regalo: el mismo marco del Modal,
 * pero solo titulo, texto, importe y compra. Nada de sello, artista, formato,
 * pistas ni envio: no es un disco y no se envia (llega por email).
 */
function FichaTarjetaRegalo({ r, variants, selVariant, setVariantId, onAdd }) {
  // Su titulo mientras esta abierta, como /ig y las politicas.
  useEffect(()=>{
    const antes = document.title;
    document.title = GIFT_CARD.title;
    return () => { document.title = antes; };
  },[]);
  const comprable = !r.preview && !!selVariant?.disponible;
  return (
    <>
      <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', marginBottom:6 }}>{GIFT_CARD.label}</div>
      <h2 style={{ margin:'0 0 14px', fontSize:18, fontWeight:800, color:S.text }}>{r.title}</h2>
      {r.desc && <p style={{ fontSize:11, color:S.muted, lineHeight:1.75, marginBottom:16 }}>{r.desc}</p>}
      <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', marginBottom:8 }}>Amount</div>
      <div role="radiogroup" aria-label="Amount" style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
        {variants.map(v => {
          const sel = selVariant && v.id === selVariant.id;
          return (
            <button key={v.id} role="radio" aria-checked={!!sel} onClick={()=>setVariantId(v.id)}
              style={{ background:sel?'rgba(198,255,0,0.08)':'transparent', border:`1px solid ${sel?S.accent:S.border}`, color:sel?S.accent:S.muted, borderRadius:2, padding:'7px 14px', cursor:'pointer', fontSize:11, fontFamily:'inherit', letterSpacing:1.5, fontWeight:700, transition:'all 0.15s' }}>
              {v.currency === 'EUR' || !v.currency ? importeDeVariante(v) : precioDe(v)}
            </button>
          );
        })}
      </div>
      <div style={{ marginTop:20, display:'flex', alignItems:'center', gap:10 }}>
        <span style={{ fontSize:22, fontWeight:800, color:S.accent }}>{precioDe(selVariant)}</span>
        {comprable
          ? <Btn ch="Add to Cart" onClick={onAdd} full />
          : <Btn ch={r.preview ? 'Preview only' : 'Unavailable'} disabled full />}
      </div>
      {saldoEnEuros(r, selVariant) && <div style={{ fontSize:10, color:S.muted, marginTop:10 }}>{saldoEnEuros(r, selVariant)}</div>}
    </>
  );
}

// ── CART ───────────────────────────────────────────────────────
function CartDrawer({ cart, open, onClose, onRemove, onCheckout }) {
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const total = cart.reduce((s,i)=>s+i.price*i.qty,0);
  const count = cart.reduce((s,i)=>s+i.qty,0);
  const handleCheckout = async () => {
    setErr(''); setLoading(true);
    try { await onCheckout(); } catch(e) { setErr(e.message || 'Checkout failed.'); }
    setLoading(false);
  };
  return (
    <>
      {open&&<div onClick={onClose} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.5)', zIndex:900 }} />}
      <div style={{ position:'fixed', top:0, right:0, bottom:0, width:340, maxWidth:'100vw', background:S.surf, borderLeft:`1px solid ${S.border}`, zIndex:1000, transform:open?'translateX(0)':'translateX(100%)', transition:'transform 0.25s ease', display:'flex', flexDirection:'column', boxSizing:'border-box' }}>
        <div style={{ padding:'18px 22px', borderBottom:`1px solid ${S.border}`, display:'flex', justifyContent:'space-between', alignItems:'center' }}>
          <span style={{ fontWeight:800, fontSize:11, letterSpacing:2, textTransform:'uppercase' }}>Cart ({count})</span>
          <button onClick={onClose} style={{ background:'none', border:'none', color:S.muted, cursor:'pointer', fontSize:20 }}>×</button>
        </div>
        <div style={{ flex:1, overflowY:'auto', padding:'16px 22px' }}>
          {cart.length===0?<div style={{ textAlign:'center', color:S.muted, fontSize:12, marginTop:60 }}>Your cart is empty</div>:
            cart.map(item=>(
              <div key={item.id} style={{ display:'flex', gap:10, marginBottom:14, paddingBottom:14, borderBottom:`1px solid ${S.border}` }}>
                <div style={{ width:48, height:48, borderRadius:2, background:`linear-gradient(${item.g})`, backgroundImage:coverSrc(item.coverUrl)?`url(${coverSrc(item.coverUrl)})`:'none', backgroundSize:'cover', flexShrink:0 }} />
                <div style={{ flex:1 }}>
                  <div style={{ fontSize:12, fontWeight:700, color:S.text }}>{item.title}</div>
                  <div style={{ fontSize:10, color:S.muted }}>{item.nota || item.artist}</div>
                  <div style={{ fontSize:11, color:S.accent, marginTop:2 }}>{precioDe(item)} × {item.qty}</div>
                </div>
                <button onClick={()=>onRemove(item.id)} style={{ background:'none', border:'none', color:S.muted, cursor:'pointer', fontSize:16, alignSelf:'flex-start' }}>×</button>
              </div>
            ))
          }
        </div>
        {cart.length>0&&(
          <div style={{ padding:'16px 22px', borderTop:`1px solid ${S.border}` }}>
            <div style={{ display:'flex', justifyContent:'space-between', marginBottom:14 }}>
              <span style={{ fontSize:10, color:S.muted, textTransform:'uppercase', letterSpacing:1 }}>Total</span>
              <span style={{ fontSize:20, fontWeight:800, color:S.accent }}>{precioDe({ price: total, currency: cart[0].currency })}</span>
            </div>
            <div style={{ fontSize:10, color:S.muted, lineHeight:1.5, margin:'-6px 0 12px' }}>{notaDelCarrito(paisResuelto || PAIS_POR_DEFECTO)}</div>
            <ShipTo cart={cart} style={{ margin:'0 0 12px', flexWrap:'wrap' }} />
            {err&&<div style={{ fontSize:10, color:S.danger, marginBottom:10, lineHeight:1.5 }}>{err}</div>}
            <Btn ch={loading?'Creating Checkout…':'Checkout via Shopify'} onClick={handleCheckout} disabled={loading} full />
            <div style={{ fontSize:8, color:S.muted, textAlign:'center', marginTop:8, letterSpacing:1.5 }}>CARD · PAYPAL · APPLE PAY</div>
          </div>
        )}
      </div>
    </>
  );
}

// ── ACCOUNT DRAWER ─────────────────────────────────────────────
function AccountDrawer({ open, onClose, auth, profile, onSignIn, onLogout }) {
  // Orders panel state
  const [view, setView] = useState('home'); // home | orders
  const [orders, setOrders] = useState(null); // null = not loaded, [] = empty
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersErr, setOrdersErr] = useState('');

  // Reset to home view when drawer closes or auth changes
  useEffect(() => { if (!open) setView('home'); }, [open]);
  useEffect(() => { setOrders(null); setView('home'); }, [auth?.session]);

  const loadOrders = async () => {
    if (!auth?.session) return;
    setOrdersLoading(true); setOrdersErr('');
    try {
      const list = await customerOrders(auth.session);
      setOrders(list);
    } catch (e) {
      setOrdersErr('Could not load orders.');
    } finally {
      setOrdersLoading(false);
    }
  };

  const goToOrders = () => {
    setView('orders');
    if (orders === null) loadOrders();
  };


  // Header text varies by view
  const headerLabel = !auth ? 'Sign In' : (view === 'orders' ? 'My Orders' : 'My Account');

  return (
    <>
      {open && <div onClick={onClose} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.7)', zIndex:1099, backdropFilter:'blur(2px)' }} />}
      <div style={{ position:'fixed', top:0, right:0, height:'100vh', width:360, maxWidth:'100vw', background:S.surf, borderLeft:`1px solid ${S.border}`, transform:open?'translateX(0)':'translateX(100%)', transition:'transform 0.25s', zIndex:1100, display:'flex', flexDirection:'column' }}>
        <div style={{ padding:'18px 20px', borderBottom:`1px solid ${S.border}`, display:'flex', justifyContent:'space-between', alignItems:'center', gap:10 }}>
          <div style={{ display:'flex', alignItems:'center', gap:10 }}>
            {view === 'orders' && (
              <button onClick={()=>setView('home')} style={{ background:'none', border:'none', color:S.muted, cursor:'pointer', padding:0, fontSize:14, fontFamily:'inherit' }} aria-label="Back">←</button>
            )}
            <span style={{ fontSize:11, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700 }}>{headerLabel}</span>
          </div>
          <button onClick={onClose} style={{ background:'none', border:'none', color:S.muted, cursor:'pointer', fontSize:22, padding:0, lineHeight:1 }}>×</button>
        </div>

        <div style={{ flex:1, overflow:'auto', padding:'20px' }}>
          {auth && view === 'orders' ? (
            <OrdersView orders={orders} loading={ordersLoading} err={ordersErr} onRefresh={loadOrders} />
          ) : auth ? (
            <div>
              <div style={{ fontSize:14, fontWeight:700, color:S.text, marginBottom:6 }}>{profile?.firstName ? `${profile.firstName} ${profile.lastName||''}`.trim() : (profile?.displayName || 'Welcome')}</div>
              <div style={{ fontSize:11, color:S.muted, marginBottom:24 }}>{profile?.email || ''}</div>
              <button onClick={goToOrders} style={{ display:'block', width:'100%', textAlign:'center', padding:'10px 14px', background:S.bg, border:`1px solid ${S.border}`, borderRadius:2, color:S.text, fontSize:10, letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, cursor:'pointer', fontFamily:'inherit', marginBottom:10 }}>My Orders →</button>
              <button onClick={onLogout} style={{ width:'100%', padding:'10px 14px', background:'transparent', border:`1px solid ${S.border}`, borderRadius:2, color:S.muted, fontSize:10, letterSpacing:1.5, textTransform:'uppercase', fontWeight:700, cursor:'pointer', fontFamily:'inherit' }}>Sign Out</button>
            </div>
          ) : (
            <>
              <div style={{ marginBottom:20, paddingBottom:14, borderBottom:`1px solid ${S.border}` }}>
                <div style={{ fontSize:10, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700 }}>Sign In</div>
              </div>

              <div style={{ fontSize:11, color:S.muted, lineHeight:1.6, marginBottom:18 }}>
                Sign in to sync your wishlist across devices and view your order history. No password needed — we'll email you a code.
              </div>

              <button onClick={onSignIn} style={{ width:'100%', padding:'12px 14px', background:S.accent, border:'none', borderRadius:2, color:'#080808', fontSize:11, letterSpacing:1.5, textTransform:'uppercase', fontWeight:800, cursor:'pointer', fontFamily:'inherit' }}>
                Sign In / Create Account
              </button>

              <div style={{ marginTop:24, padding:'14px', background:S.bg, border:`1px solid ${S.border}`, borderRadius:2, fontSize:10, color:S.muted, lineHeight:1.6 }}>
                New here? An account is created automatically the first time you sign in or place an order. No separate sign-up needed.
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}

// ── ORDERS VIEW ─────────────────────────────────────────────────
function OrdersView({ orders, loading, err, onRefresh }) {
  const fmtDate = (iso) => {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      return d.toLocaleDateString(undefined, { year:'numeric', month:'short', day:'numeric' });
    } catch { return iso; }
  };

  // Status pill color
  const statusStyle = (status) => {
    const s = (status || '').toLowerCase();
    if (s === 'paid' || s === 'fulfilled') return { color: S.accent, label: status };
    if (s === 'pending' || s === 'partially_paid' || s === 'partially_fulfilled') return { color: '#ff8800', label: status };
    if (s === 'refunded' || s === 'voided' || s === 'cancelled') return { color: S.danger, label: status };
    return { color: S.muted, label: status || 'Unfulfilled' };
  };

  if (loading) {
    return <div style={{ textAlign:'center', color:S.muted, fontSize:11, padding:'40px 0' }}>Loading orders…</div>;
  }
  if (err) {
    return (
      <div style={{ textAlign:'center', padding:'24px 0' }}>
        <div style={{ color:S.danger, fontSize:11, marginBottom:14 }}>{err}</div>
        <button onClick={onRefresh} style={{ background:'transparent', border:`1px solid ${S.border}`, color:S.muted, fontSize:10, padding:'8px 14px', borderRadius:2, cursor:'pointer', letterSpacing:1.5, textTransform:'uppercase', fontFamily:'inherit' }}>Try again</button>
      </div>
    );
  }
  if (!orders || orders.length === 0) {
    return (
      <div style={{ textAlign:'center', color:S.muted, fontSize:11, padding:'40px 20px', lineHeight:1.6 }}>
        No orders yet.<br/>When you place an order, it will appear here.
      </div>
    );
  }

  return (
    <div style={{ display:'flex', flexDirection:'column', gap:14 }}>
      {orders.map(o => {
        const finStat = statusStyle(o.financialStatus);
        const fulStat = statusStyle(o.fulfillmentStatus);
        return (
          <div key={o.id} style={{ background:S.bg, border:`1px solid ${S.border}`, borderRadius:2, padding:'14px' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'flex-start', marginBottom:8 }}>
              <div>
                <div style={{ fontSize:12, fontWeight:700, color:S.text }}>Order #{o.number}</div>
                <div style={{ fontSize:10, color:S.muted, marginTop:2 }}>{fmtDate(o.date)}</div>
              </div>
              <div style={{ fontSize:12, fontWeight:800, color:S.accent }}>{o.total}</div>
            </div>

            <div style={{ display:'flex', gap:6, marginBottom:10, flexWrap:'wrap' }}>
              {o.financialStatus && <span style={{ fontSize:8, letterSpacing:1.2, textTransform:'uppercase', color:finStat.color, padding:'3px 6px', border:`1px solid ${finStat.color}`, borderRadius:2 }}>{finStat.label}</span>}
              {o.fulfillmentStatus && <span style={{ fontSize:8, letterSpacing:1.2, textTransform:'uppercase', color:fulStat.color, padding:'3px 6px', border:`1px solid ${fulStat.color}`, borderRadius:2 }}>{fulStat.label}</span>}
            </div>

            <div style={{ display:'flex', flexDirection:'column', gap:6, paddingTop:8, borderTop:`1px solid ${S.border}` }}>
              {o.items.map((it, idx) => (
                <div key={idx} style={{ display:'flex', alignItems:'center', gap:8 }}>
                  {it.imageUrl ? (
                    <img src={it.imageUrl} alt="" style={{ width:30, height:30, objectFit:'cover', borderRadius:2, flexShrink:0 }} />
                  ) : (
                    <div style={{ width:30, height:30, background:S.border, borderRadius:2, flexShrink:0 }} />
                  )}
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ fontSize:11, color:S.text, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{it.title}</div>
                    {it.variantTitle && it.variantTitle !== 'Default Title' && <div style={{ fontSize:9, color:S.muted }}>{it.variantTitle}</div>}
                  </div>
                  <div style={{ fontSize:10, color:S.muted, flexShrink:0 }}>×{it.quantity}</div>
                </div>
              ))}
            </div>

            {o.statusUrl && (
              <a href={o.statusUrl} target="_blank" rel="noopener" style={{ display:'block', marginTop:10, textAlign:'center', padding:'8px', fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', textDecoration:'none', border:`1px solid ${S.border}`, borderRadius:2 }}>Track order →</a>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── WISHLIST DRAWER ────────────────────────────────────────────
function WishlistDrawer({ items, precios, open, onClose, onRemove, onAddToCart, onAddAllToCart, onOpenItem, isLoggedIn, onSignInClick }) {
  const [bulkAdding, setBulkAdding] = useState(false);
  const handleBulkAdd = async () => {
    if (bulkAdding || !onAddAllToCart) return;
    setBulkAdding(true);
    try { await onAddAllToCart(); } finally { setBulkAdding(false); }
  };
  return (
    <>
      {open && <div onClick={onClose} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.7)', zIndex:1099, backdropFilter:'blur(2px)' }} />}
      <div style={{ position:'fixed', top:0, right:0, height:'100vh', width:360, maxWidth:'100vw', background:S.surf, borderLeft:`1px solid ${S.border}`, transform:open?'translateX(0)':'translateX(100%)', transition:'transform 0.25s', zIndex:1100, display:'flex', flexDirection:'column' }}>
        <div style={{ padding:'18px 20px', borderBottom:`1px solid ${S.border}`, display:'flex', justifyContent:'space-between', alignItems:'center' }}>
          <span style={{ fontSize:11, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700 }}>Wishlist {items.length>0 && `(${items.length})`}</span>
          <button onClick={onClose} style={{ background:'none', border:'none', color:S.muted, cursor:'pointer', fontSize:22, padding:0, lineHeight:1 }}>×</button>
        </div>

        {items.length > 1 && (
          <div style={{ padding:'10px 20px', borderBottom:`1px solid ${S.border}` }}>
            <button
              onClick={handleBulkAdd}
              disabled={bulkAdding}
              style={{ width:'100%', background:bulkAdding?S.border:S.accent, color:bulkAdding?S.muted:'#080808', border:'none', borderRadius:2, padding:'9px 12px', fontSize:10, fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', cursor:bulkAdding?'wait':'pointer', fontFamily:'inherit', transition:'background 0.15s' }}>
              {bulkAdding ? 'Adding…' : `+ Add all to cart (${items.length})`}
            </button>
          </div>
        )}

        {!isLoggedIn && items.length > 0 && (
          <div style={{ padding:'10px 20px', background:S.bg, borderBottom:`1px solid ${S.border}`, fontSize:10, color:S.muted, lineHeight:1.5 }}>
            <button onClick={onSignInClick} style={{ background:'none', border:'none', color:S.accent, padding:0, cursor:'pointer', fontFamily:'inherit', fontSize:10, textDecoration:'underline' }}>Sign in</button>
            {' '}to sync this wishlist across your devices.
          </div>
        )}

        <div style={{ flex:1, overflow:'auto' }}>
          {items.length === 0 ? (
            <div style={{ padding:'48px 20px', textAlign:'center', color:S.muted, fontSize:11, lineHeight:1.6 }}>
              <div style={{ fontSize:28, marginBottom:10, opacity:0.4 }}>♡</div>
              Your wishlist is empty.<br/>Tap the heart on any record to save it for later.
            </div>
          ) : (
            <div>
              {items.map(it => (
                <div key={it.handle} style={{ display:'flex', gap:12, padding:'14px 20px', borderBottom:`1px solid ${S.border}` }}>
                  <div onClick={()=>onOpenItem(it)} style={{ width:60, height:60, flexShrink:0, background:S.bg, backgroundImage:it.coverUrl?`url(${it.coverUrl})`:'none', backgroundSize:'cover', backgroundPosition:'center', borderRadius:2, cursor:'pointer' }} />
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:2, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{it.label}</div>
                    <div onClick={()=>onOpenItem(it)} style={{ fontSize:12, fontWeight:700, color:S.text, marginBottom:2, cursor:'pointer', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{it.title}</div>
                    <div style={{ fontSize:10, color:S.muted, marginBottom:6, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{it.artist}</div>
                    <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:6 }}>
                      <span style={{ fontSize:12, fontWeight:800, color:S.accent }}>{precioDe(precios[it.handle])}</span>
                      <div style={{ display:'flex', gap:5 }}>
                        <button onClick={()=>onAddToCart(it)} style={{ background:S.accent, color:'#080808', border:'none', borderRadius:2, padding:'4px 9px', fontSize:9, fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', cursor:'pointer', fontFamily:'inherit' }}>+ Cart</button>
                        <button onClick={()=>onRemove(it.handle)} aria-label="Remove from wishlist" title="Remove from wishlist" style={{ background:'transparent', border:`1px solid ${S.border}`, borderRadius:2, padding:'4px 8px', cursor:'pointer', fontFamily:'inherit', display:'flex', alignItems:'center', justifyContent:'center', color:S.accent }}>
                          <HeartIcon wished={true} size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}


// ── RESET / ACTIVATE PASSWORD PAGE ──────────────────────────────
// Standalone page rendered when the user lands on:
//   /account/reset/<id>/<token>     (forgot-password flow)
//   /account/activate/<id>/<token>  (new-account activation from invitation email)
// Both flows have the same UI shape — pick a password, auto-login on success —
// and differ only in copy and which mutation we call.
function ResetPasswordPage({ mode, resetUrl, onSuccess, onCancel }) {
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const isActivate = mode === 'activate';
  const copy = isActivate ? {
    label: 'Activate Account',
    heading: 'Set up your account',
    intro: "Choose a password to activate your account. You'll be signed in automatically once it's saved.",
    submit: 'Activate & Sign In',
    expiredErr: 'This activation link has expired or already been used. Please contact support for a new one.',
  } : {
    label: 'Reset Password',
    heading: 'Choose a new password',
    intro: "Enter a new password below. You'll be signed in automatically once it's saved.",
    submit: 'Save Password & Sign In',
    expiredErr: 'This reset link has expired or already been used. Please request a new one.',
  };

  const submit = async (e) => {
    e?.preventDefault?.();
    setErr('');
    if (pw.length < 8) { setErr('Password must be at least 8 characters.'); return; }
    if (pw !== pw2) { setErr('Passwords do not match.'); return; }
    setBusy(true);
    try {
      const tk = isActivate
        ? await customerActivateByUrl(resetUrl, pw)
        : await customerResetByUrl(resetUrl, pw);
      onSuccess(tk);
    } catch (e) {
      const msg = e?.message || 'Something went wrong.';
      if (/expired|invalid/i.test(msg)) {
        setErr(copy.expiredErr);
      } else {
        setErr(msg);
      }
    } finally {
      setBusy(false);
    }
  };

  const inputStyle = { background:S.bg, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'11px 14px', fontSize:16, fontFamily:'inherit', outline:'none', width:'100%', boxSizing:'border-box' };

  return (
    <div style={{background:S.bg, minHeight:'100vh', color:S.text, fontFamily:"'Inter',system-ui,sans-serif"}}>
      <Nav onLogo={onCancel}>
        <button onClick={onCancel} style={{background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, letterSpacing:1.5, textTransform:'uppercase', padding:'5px 12px', borderRadius:2, whiteSpace:'nowrap', fontFamily:'inherit'}}>← Shop</button>
      </Nav>
      <div style={{maxWidth:420, margin:'60px auto', padding:'0 20px'}}>
        <div style={{fontSize:11, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700, marginBottom:8}}>{copy.label}</div>
        <h1 style={{fontSize:28, fontWeight:800, color:S.text, margin:'0 0 12px', letterSpacing:-0.5}}>{copy.heading}</h1>
        <p style={{fontSize:13, color:S.muted, lineHeight:1.6, margin:'0 0 28px'}}>{copy.intro}</p>

        <form onSubmit={submit} style={{display:'flex', flexDirection:'column', gap:12}}>
          <input
            type="password"
            required
            autoComplete="new-password"
            placeholder="New password (min 8 characters)"
            value={pw}
            onChange={e=>setPw(e.target.value)}
            style={inputStyle}
          />
          <input
            type="password"
            required
            autoComplete="new-password"
            placeholder="Confirm new password"
            value={pw2}
            onChange={e=>setPw2(e.target.value)}
            style={inputStyle}
          />

          {err && <div style={{fontSize:11, color:S.danger, padding:'4px 0', lineHeight:1.5}}>{err}</div>}

          <button
            type="submit"
            disabled={busy}
            style={{marginTop:6, padding:'14px', background:S.accent, border:'none', borderRadius:2, color:'#080808', fontSize:11, letterSpacing:1.5, textTransform:'uppercase', fontWeight:800, cursor:busy?'wait':'pointer', fontFamily:'inherit', opacity:busy?0.6:1}}
          >
            {busy ? '…' : copy.submit}
          </button>

          <button
            type="button"
            onClick={onCancel}
            style={{background:'none', border:'none', color:S.muted, fontSize:10, cursor:'pointer', textAlign:'center', padding:8, fontFamily:'inherit', textDecoration:'underline'}}
          >
            Cancel and return to shop
          </button>
        </form>
      </div>
    </div>
  );
}


function Filters({ filters, onChange }) {
  // El desplegable sale del modulo compartido y de la SECCION en la que estas,
  // no de recorrer el catalogo. Por eso en la rejilla de house no puede
  // aparecer drum & bass —ni al reves—, y por eso ninguna opcion puede dar cero:
  // se ofrece exactamente lo que existe en esta seccion.
  // Pildoras, no generos: los 'con-discos' solo salen si esta seccion tiene al
  // menos un disco con su tag (ver genres.mjs). Ninguna pildora puede dar cero.
  const seccion = filters.dnb ? 'dnb' : 'house';
  const [conDiscos, setConDiscos] = useState(() => new Set());
  useEffect(() => {
    let vivo = true;
    const candidatos = generosDeSeccion(seccion).filter(g => g.pildora === 'con-discos');
    Promise.all(candidatos.map(g => hayDiscosEnSeccion(g.tag, { forthcoming: !!filters.forthcoming, dnb: !!filters.dnb })
      .then(hay => (hay ? g.id : null))))
      .then(ids => { if (vivo) setConDiscos(new Set(ids.filter(Boolean))); });
    return () => { vivo = false; };
  }, [seccion, filters.forthcoming, filters.dnb]);
  // Los extra, detras de los de la tabla; solo en la vista donde tienen discos.
  const [extra, setExtra] = useState([]);
  useEffect(() => { let vivo = true; generosExtra().then(g => { if (vivo) setExtra(g); }); return () => { vivo = false; }; }, []);
  const vista = filters.forthcoming ? (filters.dnb ? 'forthcoming_dnb' : 'forthcoming_house') : (filters.dnb ? 'dnb' : 'house');
  const canonicas = pildorasDeSeccion(seccion, conDiscos);
  const generos = [...canonicas, ...extra
    .filter(g => g?.id && (g.vistas?.[vista] || 0) > 0 && !canonicas.some(c => c.id === g.id))
    .map(g => ({ id: g.id, label: g.label || g.id }))];
  const sel = (key, opts, placeholder) => (
    <div style={{ position:'relative', flexShrink:0 }}>
      <select value={filters[key]||''} onChange={e=>onChange(key,e.target.value||null)} style={{ appearance:'none', WebkitAppearance:'none', background:filters[key]?S.accent:S.surf, color:filters[key]?'#080808':S.muted, border:`1px solid ${filters[key]?S.accent:S.border}`, borderRadius:20, cursor:'pointer', fontSize:9, fontWeight:filters[key]?700:400, letterSpacing:1.5, padding:'6px 28px 6px 14px', textTransform:'uppercase', fontFamily:'inherit', outline:'none', minWidth:100 }}>
        <option value="">{placeholder}</option>
        {opts.map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <span style={{ position:'absolute', right:10, top:'50%', transform:'translateY(-50%)', pointerEvents:'none', fontSize:8, color:filters[key]?'#080808':S.muted }}>▼</span>
    </div>
  );
  return (
    <div style={{ marginBottom:24 }}>
      <div style={{ display:'flex', gap:8, flexWrap:'wrap' }}>
        {sel('genre', generos, 'All Genres')}
        <div style={{ position:'relative', flexShrink:0 }}>
          <select value={filters.sort||'newest'} onChange={e=>onChange('sort',e.target.value)} style={{ appearance:'none', WebkitAppearance:'none', background:S.surf, color:S.muted, border:`1px solid ${S.border}`, borderRadius:20, cursor:'pointer', fontSize:9, fontWeight:400, letterSpacing:1.5, padding:'6px 28px 6px 14px', textTransform:'uppercase', fontFamily:'inherit', outline:'none', minWidth:120 }}>
            <option value="newest">New Arrivals</option>
            {filters.forthcoming && <option value="release-asc">Soonest Release</option>}
            <option value="price-asc">Price: Low → High</option>
            <option value="price-desc">Price: High → Low</option>
          </select>
          <span style={{ position:'absolute', right:10, top:'50%', transform:'translateY(-50%)', pointerEvents:'none', fontSize:8, color:S.muted }}>▼</span>
        </div>
      </div>
    </div>
  );
}

// ── CLAUDE API ─────────────────────────────────────────────────
function extractJSON(txt) {
  const si = txt.indexOf('[') === -1 ? txt.indexOf('{') : txt.indexOf('{') === -1 ? txt.indexOf('[') : Math.min(txt.indexOf('['), txt.indexOf('{'));
  if (si === -1) throw new Error('No JSON found');
  const open=txt[si], close=open==='['?']':'}';
  let depth=0,inStr=false,esc=false;
  for (let i=si;i<txt.length;i++) {
    const c=txt[i];
    if(esc){esc=false;continue;} if(c==='\\'&&inStr){esc=true;continue;}
    if(c==='"'){inStr=!inStr;continue;} if(inStr) continue;
    if(c===open) depth++; if(c===close){depth--;if(depth===0) return JSON.parse(txt.slice(si,i+1));}
  }
  throw new Error('Malformed JSON');
}

async function claudeJSON(sys, msg, search=false) {
  const body={model:"claude-sonnet-4-20250514",max_tokens:3000,system:sys,messages:[{role:"user",content:msg}]};
  if(search) body.tools=[{type:"web_search_20250305",name:"web_search"}];
  const r=await fetch("https://api.anthropic.com/v1/messages",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  if(!r.ok) throw new Error(`HTTP ${r.status}`);
  const d=await r.json(); if(d.error) throw new Error(d.error.message);
  return extractJSON((d.content||[]).filter(b=>b.type==='text').map(b=>b.text).join(''));
}

const SCHEMA=`{"title":"","artist":"","label":"","genre":"","year":0,"price":18.99,"catalog":"","tracks":[{"t":"","d":""}],"desc":"","coverUrl":"","audioUrl":""}`;
const GLIST='Deep House, Tech House, Afro House, Chicago House, Soulful House, Acid House, Detroit House, Disco House';

// ── DESCRIPTION BUILDERS (shared by all importers) ─────────────
// Customer-first: every product gets a consistent, well-formatted, SEO-friendly
// description. Source notes (from W&S salespapers, Kudos API, DBH CSV) are
// included only when they pass quality checks. No "Pfei ff er" disasters.

// Cleans source notes from PDFs/APIs. Aggressive: prioritises customer-facing
// prose. Strips B2B junk, metadata blocks, distributor footers, embedded
// tracklists, teaser links, copyright/credit lines, and PDF ligature damage.
//
// Philosophy: when we can't be sure something is real prose, drop it. The
// fallback (lead paragraph + tracklist + closing) is always presentable; an
// imperfect description is not.
function cleanSourceNotes(text) {
  if (!text) return '';
  let s = decodeHtmlEntities(text);

  // 1) Strip HTML tags but preserve paragraph breaks
  s = s.replace(/<\/(p|div|li|h[1-6])\s*>/gi, '\n\n');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');

  // 2) Strip well-known footer leakage (W&S salespapers + DBH distributor lines)
  s = s.replace(/\bSicherheits-\s*und\s*Herstellerinformationen[\s\S]*$/i, '');
  s = s.replace(/\bWAS\s*-\s*Word\s+and\s+Sound[\s\S]*$/i, '');
  s = s.replace(/\bWord\s+and\s+Sound[\s\S]*$/i, '');
  s = s.replace(/\bwordandsound\.net[\s\S]*$/i, '');
  s = s.replace(/\b\d+\s+of\s+\d+\s+WAS[\s\S]*$/i, '');
  s = s.replace(/\bWorldwide\s+(?:exclusive\s+)?distributed\s+by[\s\S]*$/i, '');
  s = s.replace(/\bdbh-music\.com[^\s]*/gi, '');
  s = s.replace(/\bsoundcloud\.com\/[^\s]+/gi, '');
  s = s.replace(/\bbandcamp\.com\/[^\s]+/gi, '');
  s = s.replace(/\bbit\.ly\/[^\s]+/gi, '');

  // 3) Strip embedded tracklists ANYWHERE (we render our own from the tracks array)
  // Greedy: starts at "Tracklist:" / "Track list:" / "Tracklisting:" and runs to
  // the next blank line or end of text.
  s = s.replace(/^[ \t]*track\s*list(?:ing)?[^\n]*[:.][\s\S]*?(?=\n\s*\n|$)/gim, '');

  // 4) Strip metadata + credit blocks anywhere.
  // We use a comprehensive list of fields that appear in DBH/W&S/Kudos descriptions.
  // The block detection is greedy: once we enter a meta block, we stay in it
  // through continuation lines until we see a blank or real prose.
  // Separator can be ":", "#", or "." (some labels use period instead of colon).
  const META_FIELDS = new RegExp(
    '^(' + [
      // identification (English + German + caps variants)
      'artists?', 'title', 'titel', 'label', 'labelname',
      'catalogue?\\s*(?:no\\.?|number|nr\\.?)?', 'cat\\.?\\s*no\\.?',
      'cat(?:alog)?', 'release\\s*date', 'rel\\.?\\s*date',
      'format', 'genre', 'style', 'upc', 'barcode',
      // credits
      'distributor', 'distributed', 'press\\s*contact', 'copyright',
      'mastered(?:\\s*by)?', 'remastered(?:\\s*by)?', 'cut\\s*by',
      'artwork(?:\\s*by)?', 'originally\\s*released', 'licensed(?:\\s*from)?',
      'produced(?:\\s*by)?', 'mixed(?:\\s*by)?', 'written(?:\\s*by)?',
      // promo/preview links (with common typos)
      'teaser', 'soundcloud(?:[_\\s-]*teaser)?', 'sc[\\s-]*teaser',
      'shop\\s*teaser', 'bandcamp', 'youtube', 'preview', 'stream',
      'listen', 'buy', 'direct\\s*o[dr]er', 'pre\\s*[- ]?order'
    ].join('|') + ')\\s*[:#.]',
    'i'
  );

  // Also detect lines that start with an UPPERCASE meta field name without a
  // separator at all — e.g. "LABELNAME Pingouin Musique" / "ARTIST Zied Jouini".
  // Used by some labels. We strip the entire line.
  const META_FIELDS_CAPS = /^(?:LABELNAME|ARTISTS?|TITLE|TITEL|LABEL|CATALOGUE(?:\s*NUMBER)?|CATNO|CAT\s*NO|FORMAT|GENRE|RELEASE\s*DATE|TRACKLISTING|UPC|BARCODE|DISTRIBUT(?:OR|ED))\b/;

  // 4b) Strip credit-style lines that are formatted as prose, not "Field: value".
  // Examples: "Distributed by DBH", "Mastered by X", "originally released on Y, 1993.",
  // "cut by Andreas Kauffelt", "artwork by Z". These are not customer-facing.
  s = s.split('\n').filter(line => {
    const t = line.trim();
    if (!t) return true;
    // Match short credit-style lines (under 100 chars, contain typical credit verbs)
    if (t.length < 100 && /^(originally\s+released|distributed\s+by|mastered\s+by|remastered\s+by|cut\s+by|artwork\s+by|produced\s+by|mixed\s+by|written\s+by|licensed\s+from|copyright\s+(?:by\s+|©\s*)?)/i.test(t)) {
      return false;
    }
    // Standalone "Format. 12"" / "Format: 12"" lines (period or colon variant)
    if (t.length < 30 && /^format\s*[:.]\s*\d/i.test(t)) return false;
    // "SC: https://..." preview links (with possibly empty URL)
    if (/^SC\s*:\s*https?:\/\//i.test(t)) return false;
    // Stray "info@..." footer junk
    if (/^info@/i.test(t)) return false;
    // Worldwide-distributed footer (any spelling, including typos like Wporldwide)
    if (/^w[a-z]{0,3}orldwide\s+(?:exclusive\s+)?(?:manufacturing|distribut)/i.test(t)) return false;
    return true;
  }).join('\n');

  // 5) Drop standalone B2B URL lines and apply meta-block stripping in one pass.
  //    Also strip orphaned tracklist line items (A1, A2, B1, B2 etc) that survive
  //    after their "Tracklisting:" header was stripped above.
  const TRACK_LINE = /^[ \t]*[A-Z][12]?[\s.\-–:)]+\S/;          // A1 ... or A. ... or A: ...
  const NUM_TRACK_LINE = /^[ \t]*\d{1,2}[\s.\-–:)]+[A-Z]/;       // "1. Artist - Title"
  {
    const lines = s.split('\n');
    const keep = [];
    let inMetaBlock = false;
    for (const line of lines) {
      const t = line.trim();
      if (!t) {
        if (inMetaBlock) { inMetaBlock = false; continue; }
        keep.push(line);
        continue;
      }
      // Standalone URL line — drop it.
      if (/^https?:\/\/\S+$/i.test(t)) continue;
      // Orphaned tracklist line items
      if (TRACK_LINE.test(t) && t.length < 80) continue;
      if (NUM_TRACK_LINE.test(t) && t.length < 80) continue;
      // Caps-style meta field (e.g. "LABELNAME Pingouin Musique" / "ARTIST Zied Jouini")
      if (META_FIELDS_CAPS.test(t)) { inMetaBlock = true; continue; }
      // Worldwide-distributed footer — match any W-word + exclusive variant + distribution verb.
      // Captures: Worldwide, Worldide, Wporldwide, Wordwide, etc — and with typos
      // in "exclusive" too: excusive, excosive.
      if (/^W[a-z]+\s+(?:exc[a-z]+\s+)?(?:with|by|distribut|manufacturing)/i.test(t)) continue;
      // Standalone "Direct order: ..." / "Direct oder: ..." (with typo)
      if (/^direct\s+o(?:rd|d|r)er[\s:.]/i.test(t)) continue;
      // Standalone "All tracks written/produced/published by ..." credit lines
      if (t.length < 200 && /^(?:all\s+tracks?\s+)?(?:written|produced|composed|published)(?:\s*[&,]\s*\w+)*\s+by\b/i.test(t)) continue;
      // Meta field — start/continue a meta block.
      if (META_FIELDS.test(t)) {
        inMetaBlock = true;
        while (keep.length && !keep[keep.length-1].trim()) keep.pop();
        continue;
      }
      // Continuation of a meta value: short line, no sentence punctuation,
      // while we're still inside a meta block.
      if (inMetaBlock && t.length < 60 && !/[.!?]/.test(t)) continue;
      // Real prose.
      inMetaBlock = false;
      keep.push(line);
    }
    s = keep.join('\n');
  }

  // 6a) Ligaduras tipograficas de verdad, las que el PDF trae como UN caracter
  // (U+FB00–U+FB06). Esto no adivina nada: son equivalencias exactas. Si no se
  // deshacen aqui, el caracter viaja hasta Shopify y cualquier paso que no sea
  // UTF-8 limpio lo convierte en "?" — que es como aparecio "Ancient In?nity".
  s = normalizeLigatures(s);

  // 6b) Safe ligature fixes — only apply where the join is unambiguous:
  // a letter, then space, then a ligature pair, then space, then a lowercase letter.
  // Catches "Pfei ff er" → "Pfeiffer" but doesn't touch "She fi nished"
  // (which would need a dictionary to resolve correctly).
  s = s.replace(/([a-zA-Z])\s+(ff[il]?|fi|fl)\s+([a-z])/g, '$1$2$3');

  // 7) Normalize whitespace, collapse runs of blank lines (intermediate)
  s = s.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim();

  // 8) Final pass: drop paragraph-level junk that survived line-level filtering.
  // A paragraph is junk if it's short and matches credit/footer patterns:
  //   - "Mastering by", "Mixed at", "W+P by", "Vinyl cut by"
  //   - Format declarations: "Format. 12"" / "Format: 12""
  //   - Stray "SC: https://", malformed URLs, "info@"
  //   - "Worldwide ... distributed/manufactured" (any spelling, including typos)
  //   - "Digital only:" lists
  const JUNK_PARA = [
    /\b(?:mastering|mixing|cutting)\s+by\b/i,
    /\bvinyl\s+cut\s+by\b/i,
    /\b(?:additional\s+remix|w\+p|w\/p)\s+by\b/i,
    /\b(?:vocals?|lyrics)\s*\/?\s*(?:lyrics?|vocals?)?\s*by\b/i,
    /\bmastered\s+(?:at|@)\b/i,
    /\bmixed\s+(?:at|@)\b/i,
    /\b(?:w(?:p|porld)?)?worldwide\s+(?:exclusive\s+)?(?:manufacturing|distribut)/i,
    /^\s*format\s*[:.]\s*\d/im,
    /\bSC\s*:\s*https?:\/\//i,
    /\binfo@\b/i,
    /^\s*Digital\s*only\s*:/im,
    /\bLhaudio\.com\b/i,
  ];
  const paragraphs = s.split(/\n{2,}/);
  const kept = paragraphs.filter(p => {
    const t = p.trim();
    if (!t) return false;
    // Short paragraphs that match any junk pattern → drop
    if (t.length < 400 && JUNK_PARA.some(rx => rx.test(t))) return false;
    return true;
  });
  s = kept.join('\n\n').trim();

  return s;
}

// Quality check: should we include the source notes at all?
// We measure damage in the RAW text (before cleaning), because the cleaner
// fixes some patterns and would mask the original damage level.
function notesPassQualityCheck(rawText, cleanedText) {
  if (!cleanedText || cleanedText.length < 50) return false;          // too short = noise
  // Count "obvious break" patterns in the raw text:
  //  - "<letter> fi/fl/ff <letter>"  (Pfei ff er)
  //  - "<letters>fi/fl <space><letter>"  (herfi rst, thefl ipside)
  const raw = String(rawText || '');
  const damageA = (raw.match(/[a-z]\s+(ff[il]?|fi|fl)\s+[a-z]/gi) || []).length;
  const damageB = (raw.match(/[a-z](fi|fl|ff)\s+[a-z]/gi) || []).length;
  const damage = damageA + damageB;
  const wordCount = raw.split(/\s+/).filter(Boolean).length;
  if (wordCount === 0) return false;
  // If more than 2% of words show ligature damage, the cleaning would leave
  // residual artifacts that hurt the customer experience. Better to omit.
  return (damage / wordCount) <= 0.02;
}

// Build the canonical description HTML for a product. Used by all importers
// so every product gets the same clean, SEO-friendly format.
/**
 * Localiza la lista de cortes que el distribuidor escribio en prosa y cuenta
 * cuantos trae. Devuelve null si no hay ninguna.
 *
 * Cuenta las marcas de cara —A1, B2, C1…— que es como las escriben todos. Si el
 * texto dice "Tracklist" pero no lleva marcas contables, se devuelve la posicion
 * con cortes 0: sirve para saber que hay lista, no para recortarla a ciegas.
 */
function localizaTracklistEnProsa(texto) {
  const t = String(texto || '');
  const cab = t.search(/track\s*list(ing)?\s*:?/i);
  // Las marcas de cara, como las escriben los distribuidores de verdad: "A1",
  // "B2", pero tambien "A." y "AA —", que es la convencion de Pampa y de media
  // Europa. Contando solo [A-F]\d se quedaban 40 discos sin poder recortar.
  const marcas = t.match(/(?:^|\s)(?:[A-F]{1,2}\d{1,2}\b|[A-F]{1,2}\s*[.–\-:]\s+)/g) || [];
  if (cab < 0 && marcas.length < 3) return null;
  return { desde: cab, cortes: marcas.length };
}

/**
 * Quita del texto la lista en prosa, desde su cabecera hasta el final del
 * parrafo. Solo se llama cuando el numero de cortes coincide con el JSON.
 */
function recortaTracklistEnProsa(texto, desde) {
  if (desde < 0) return texto;
  const antes = String(texto).slice(0, desde).trimEnd();
  const resto = String(texto).slice(desde);
  // Si tras la lista viene otro parrafo, se conserva.
  const corte = resto.indexOf('\n\n');
  const despues = corte >= 0 ? resto.slice(corte).trimStart() : '';
  return [antes, despues].filter(Boolean).join('\n\n');
}

function buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes }) {
  const parts = [];

  // Ya NO se escribe la frase de cabecera ("X by Y released on Z (año)"): el
  // artista, el titulo, el sello y el año estan impresos JUSTO ENCIMA de la
  // descripcion en la ficha, y repetirlos era ruido en el 90% del catalogo.
  void artist; void label; void year;

  const hayJson = !!(tracks && tracks.length);
  let cleaned = cleanSourceNotes(sourceNotes);

  // ── LA LISTA DE CORTES, UNA SOLA VEZ ──────────────────────────────
  // Con JSON, el reproductor ES la lista: ni nuestro <ol> ni la prosa del
  // distribuidor. Pero la prosa solo se recorta si sus cortes CUADRAN con los
  // del JSON; si no cuadran, puede estar diciendo algo que el JSON no tiene
  // (una cara extra, un bonus) y borrarla seria perder informacion. En ese caso
  // se deja y se avisa.
  if (hayJson) {
    const prosa = localizaTracklistEnProsa(cleaned);
    if (prosa) {
      if (prosa.cortes === tracks.length) {
        cleaned = recortaTracklistEnProsa(cleaned, prosa.desde);
      } else {
        console.warn(`[tracklist] "${String(title || '').slice(0, 40)}": la lista en prosa tiene ${prosa.cortes} cortes y el JSON ${tracks.length} — se deja como esta`);
      }
    }
  }

  const sospechosas = suspectLigatureDamage(cleaned);
  if (sospechosas.length) {
    console.warn(`[ligaduras] "${String(title || '').slice(0, 40)}": ${sospechosas.join(', ')} — revisar antes de subir`);
  }
  if (notesPassQualityCheck(sourceNotes, cleaned)) {
    const paragraphs = cleaned.split(/\n\n+/).map(p => p.trim()).filter(Boolean);
    parts.push(...paragraphs.map(p => `<p>${p.replace(/\n/g, '<br/>')}</p>`));
  }

  // Sin JSON no hay cortes que listar: el <ol> salia del MISMO array que el
  // JSON, asi que "sin JSON" es "sin cortes". Si el distribuidor trajo su lista
  // en prosa, esa es la unica que hay y se queda donde esta.
  // El <script id="tracks"> no se escribe aqui: lo monta cada importer aparte.

  // La coletilla de envio ya no se escribe: estaba en 1227 productos diciendo lo
  // mismo, y la tienda ya lo dice en la cabecera y en el pie.
  return parts.join('');
}


// ── ZIP IMPORTER ───────────────────────────────────────────────
async function loadJSZip() {
  if (window.JSZip) return window.JSZip;
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
    s.onload = () => res(window.JSZip);
    s.onerror = () => rej(new Error('Failed to load JSZip'));
    document.head.appendChild(s);
  });
}

async function loadXLSX() {
  if (window.XLSX) return window.XLSX;
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js';
    s.onload = () => res(window.XLSX);
    s.onerror = () => rej(new Error('Failed to load XLSX'));
    document.head.appendChild(s);
  });
}

function catnoFromFilename(name) {
  let base = name.replace(/\.zip$/i, '').replace(/\s*\(\d+\)\s*$/, '').trim();
  // W&S download names URL-encode punctuation in the catno (e.g. "DBS#1" comes
  // through as "DBS%231"). Decode so the catno round-trips back to the invoice
  // SKU; %23→# then collapses to the same rdKey. Tolerate malformed escapes.
  try { base = decodeURIComponent(base); } catch { /* keep raw on bad % escape */ }
  const m = base.match(/^\d+-(.+)$/);
  return (m ? m[1] : base).toUpperCase().trim();
}

// Expand any .zip files into the same flat File[] the folder picker produces,
// so the Mother Tongue importer reads promopack zips like the DBH/W&S/TV flows
// instead of ignoring them. Each image/audio entry becomes a real File whose
// synthetic relative path is prefixed with the zip's basename, and every entry
// is tagged with _zipBase so buildFolderIndex can resolve ONE catno per zip
// from the pooled names of all its entries — no renaming required, whatever the
// distributor called the zip. macOS AppleDouble junk (__MACOSX, ._*) is dropped
// up front. Non-zip files pass through as-is.
async function expandZips(files) {
  const zips  = files.filter(f => /\.zip$/i.test(f.name));
  const loose = files.filter(f => !/\.zip$/i.test(f.name));
  if (!zips.length) return files;

  const JSZip = await loadJSZip();
  const AUDIO = ['mp3','wav','flac','aac','ogg','m4a'];
  const IMG   = ['jpg','jpeg','png','webp'];
  const extracted = [];

  for (const zf of zips) {
    const zipBase = zf.name.replace(/\.zip$/i, '');
    let zip;
    try { zip = await JSZip.loadAsync(zf); }
    catch (e) { throw new Error(`Could not read "${zf.name}": ${e.message}`); }

    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const parts = entry.name.split('/');
      if (parts.some(p => p === '__MACOSX')) continue;
      const fname = parts[parts.length - 1];
      if (!fname || fname.startsWith('._') || fname === '.DS_Store') continue;

      const extMatch = fname.match(/\.([a-z0-9]+)$/i);
      const ext = (extMatch ? extMatch[1] : '').toLowerCase();
      const isImg = IMG.includes(ext), isAudio = AUDIO.includes(ext);
      if (!isImg && !isAudio) continue;

      const blob = await entry.async('blob');
      const type = blob.type || (isAudio ? 'audio/mpeg' : `image/${ext === 'jpg' ? 'jpeg' : ext}`);
      const file = new File([blob], fname, { type });
      // Prefix with the zip basename so a catno-named zip matches by path segment.
      const relpath = `${zipBase}/${entry.name}`;
      try {
        Object.defineProperty(file, 'webkitRelativePath', { value: relpath, configurable: true });
      } catch { /* engine won't let us shadow the getter — fall back below */ }
      file._relpath = relpath; // read by buildFolderIndex as a safety net
      file._zipBase = zipBase; // groups a zip's entries so one catno resolves all
      extracted.push(file);
    }
  }
  return [...loose, ...extracted];
}

async function loadPDFJS() {
  if (window.pdfjsLib) return window.pdfjsLib;
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    s.onload = () => {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      res(window.pdfjsLib);
    };
    s.onerror = rej;
    document.head.appendChild(s);
  });
}

async function extractSalesPaperText(pdfBlob) {
  try {
    const pdfjsLib = await loadPDFJS();
    const arrayBuffer = await pdfBlob.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    let fullText = '';
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      fullText += content.items.map(i => i.str).join(' ') + '\n';
    }
    // pdf.js flattens the SALESPAPER to a single space-joined string with NO
    // newlines, so a greedy "[^\n\r]+" capture runs PAST the field value into
    // the next fields (e.g. "Genre: House" would capture
    // "House Label: … EAN: … Tracklist: …"). Bound each capture at the next
    // known field marker so we get exactly the field's value. The SALESPAPER
    // DOES contain the real genre ("House", "House / Techno", "Disco" …); the
    // bug was the overrun, not the data. Fixes BOTH importers.
    const FIELD = '(?:Label|EAN|Tracklist|Format|Cat-?No|Release-?Date|Artist|Title|Releasetext|Genre|Style)\\s*:';
    const extractField = (name) => {
      const m = fullText.match(new RegExp(name + '\\s*:\\s*(.+?)\\s*(?:' + FIELD + '|$)', 'i'));
      return m ? m[1].trim() : '';
    };
    const label    = extractField('Label');
    // EAN del SALESPAPER: solo lo usa el ZipImporter de W&S, que abre el ZIP de
    // W&S de ese mismo ArtNo. Rubadub y el Pre-order no: alli el ZIP puede ser
    // de otro distribuidor (otra edicion, otro codigo).
    const ean      = eanDeDistribuidor(extractField('EAN'));
    const genreRaw = extractField('(?:Genre|Style)');
    // Preserve the real W&S genre(s). W&S writes multi-genre as "House /
    // Techno" — we keep BOTH so the record shows under each genre filter and
    // the operator sees the full classification. Split on slash/comma/semicolon,
    // title-case each, dedupe, rejoin comma-separated (Shopify treats each
    // comma-separated value as its own tag). Callers feed this into the Tags
    // list which is itself comma-joined, so the genres land as separate tags.
    let genre = '';
    if (genreRaw) {
      const parts = genreRaw.split(/[\/,;|]/)
        .map(s => s.trim().replace(/\s+/g, ' ').replace(/\b\w/g, c => c.toUpperCase()))
        .filter(Boolean);
      genre = [...new Set(parts)].join(', ');
    }
    const descMatch = fullText.match(/Releasetext:\s*([\s\S]+)/i);
    let desc = '';
    if (descMatch) {
      desc = descMatch[1].trim();
      // Strip GPSR safety block (German "Sicherheits-" intro to manufacturer info)
      desc = desc.replace(/\bSicherheits-\s*und\s*Herstellerinformationen[\s\S]*/i, '').trim();
      // Strip WAS abbreviation (Word and Sound)
      desc = desc.replace(/\bWAS\s*-\s*Word\s+and\s+Sound[\s\S]*/i, '').trim();
      desc = desc.replace(/\bWord\s+and\s+Sound[\s\S]*/i, '').trim();
      desc = desc.replace(/\bwordandsound\.net[\s\S]*/i, '').trim();
      // Strip trailing "WAS -" dangling abbreviation
      desc = desc.replace(/\bWAS\s*-\s*$/i, '').trim();
      // Strip page footer "1 of 1" pattern
      desc = desc.replace(/\b\d+\s+of\s+\d+\s+WAS[\s\S]*/i, '').trim();
      desc = desc.replace(/\s{3,}/g, '\n\n').trim();
    }
    return { desc, label, genre, ean };
  } catch { return { desc: '', label: '', genre: '', ean: '' }; }
}

function ZipImporter() {
  const [excelFile, setExcelFile] = useState(null);
  const [zipFiles, setZipFiles]   = useState([]);
  const [status, setStatus]       = useState('idle');
  const [progress, setProgress]   = useState({ done:0, total:0, current:'' });
  const [results, setResults]     = useState([]);
  const [skippedCount, setSkippedCount] = useState(0);
  // Discos que la factura pide pero cuyo ZIP no se ha soltado. Sin ZIP no hay
  // fila en el CSV, asi que ese disco NO se actualiza en Shopify — y hasta
  // ahora el importer no lo decia: procesaba los que podia y callaba el resto.
  const [missingZips, setMissingZips] = useState([]);
  // Discos de la factura que ya son productos (pre-orders incluidos): fuera del
  // CSV, se suman con Add stock. Antes los pre-orders viajaban en el CSV para
  // "graduar" con Overwrite, que FIJA la cantidad y borraba lo pre-vendido; el
  // tag forthcoming lo quita la graduacion del worker por fecha.
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const [error, setError]         = useState('');
  const [margin, setMargin]       = useState(60);
  const excelRef = useRef(null);
  const zipRef   = useRef(null);

  const assignFiles = (files) => {
    const xlsxFiles = files.filter(f => /\.xlsx?$/i.test(f.name));
    const zips      = files.filter(f => /\.zip$/i.test(f.name));
    if (xlsxFiles[0]) setExcelFile(xlsxFiles[0]);
    if (zips.length)  setZipFiles(prev => {
      const existing = new Set(prev.map(f => f.name));
      return [...prev, ...zips.filter(f => !existing.has(f.name))];
    });
  };

  // ── ZIPs desde W&S (bookmarklet) ──
  // El bookmarklet baja /release/{ArtId}/assets con la sesion de W&S del
  // navegador y los deja en R2 (ws-zips/); aqui se bajan como File con el mismo
  // nombre que da W&S ({ArtId}-{CATNO}.zip) y entran por assignFiles, igual que
  // los soltados a mano. Por que no lo hace el worker: src/wsBookmarklet.mjs.
  const [wsItems, setWsItems]   = useState([]);        // [{artId, artNo}] de la factura, uno por ArtId
  const [wsEstado, setWsEstado] = useState({});        // artId → 'ok' | 'sin_assets' | 'pendiente'
  const [wsCodigo, setWsCodigo] = useState('');
  const [wsMsg, setWsMsg]       = useState('');
  const [wsOcupado, setWsOcupado] = useState(false);
  const bookmarkletRef = useRef(null);
  useEffect(() => {
    // React 19 bloquea href="javascript:" en JSX; se pone a mano.
    if (bookmarkletRef.current) bookmarkletRef.current.setAttribute('href', urlBookmarkletWs());
  });
  useEffect(() => {
    setWsItems([]); setWsEstado({}); setWsCodigo(''); setWsMsg('');
    if (!excelFile) return;
    let vivo = true;
    (async () => {
      try {
        const XLSX = await loadXLSX();
        const wb = XLSX.read(await excelFile.arrayBuffer());
        const hoja = wb.Sheets['invoice'] || wb.Sheets[wb.SheetNames[0]];
        const vistos = new Set();
        const items = [];
        for (const r of XLSX.utils.sheet_to_json(hoja, { defval: '' })) {
          const artId = String(r.ArtId ?? '').trim();
          if (!/^\d+$/.test(artId) || vistos.has(artId)) continue;
          vistos.add(artId);
          items.push({ artId, artNo: String(r.ArtNo || '').trim() });
        }
        if (vivo) setWsItems(items);
      } catch (e) { if (vivo) setWsMsg(`No se pudo leer ArtId del Excel: ${e.message}`); }
    })();
    return () => { vivo = false; };
  }, [excelFile]);

  const wsAplicaEstados = (lista) => setWsEstado(Object.fromEntries((lista || []).map(i => [i.artId, i.estado])));
  const wsJson = async (r, que) => {
    if (!r.ok) throw new Error(`${que} ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`);
    return r.json();
  };
  const wsPreparar = async () => {
    setWsOcupado(true); setWsMsg('');
    try {
      const d = await wsJson(await fetchAdmin(`${WORKER_URL}?action=ws-zips-job`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items: wsItems }),
      }), 'ws-zips-job');
      const codigo = codigoTrabajoWs(WORKER_URL, d.token);
      setWsCodigo(codigo); wsAplicaEstados(d.items);
      try { await navigator.clipboard.writeText(codigo); setWsMsg('Código copiado. Ve a wordandsound.net, pulsa el bookmarklet y pégalo.'); }
      catch { setWsMsg('Copia el código de abajo, ve a wordandsound.net, pulsa el bookmarklet y pégalo.'); }
    } catch (e) { setWsMsg(e.message); }
    setWsOcupado(false);
  };
  const wsActualizar = async () => {
    const d = await wsJson(await fetchAdmin(`${WORKER_URL}?action=ws-zips-status&artids=${wsItems.map(i => i.artId).join(',')}`), 'ws-zips-status');
    wsAplicaEstados(d.items);
    return d.items;
  };
  const wsTraer = async () => {
    setWsOcupado(true); setWsMsg('');
    try {
      const listos = (await wsActualizar()).filter(i => i.estado === 'ok');
      const porId = Object.fromEntries(wsItems.map(i => [i.artId, i.artNo]));
      const files = [];
      for (let k = 0; k < listos.length; k++) {
        const { artId } = listos[k];
        setWsMsg(`Bajando ZIPs ${k + 1} de ${listos.length}…`);
        const r = await fetchAdmin(`${WORKER_URL}?action=ws-zips-get&artid=${artId}`);
        if (!r.ok) throw new Error(`ws-zips-get ${artId}: ${r.status}`);
        files.push(new File([await r.blob()], `${artId}-${porId[artId] || artId}.zip`, { type: 'application/zip' }));
      }
      assignFiles(files);
      setWsMsg(listos.length ? `${listos.length} ZIPs de W&S añadidos.` : 'Aún no hay ZIPs: pulsa el bookmarklet en wordandsound.net.');
    } catch (e) { setWsMsg(e.message); }
    setWsOcupado(false);
  };
  const wsLimpiar = async () => {
    const conAlgo = wsItems.filter(i => wsEstado[i.artId] && wsEstado[i.artId] !== 'pendiente');
    if (!conAlgo.length || !window.confirm(`¿Borrar del almacén los ${conAlgo.length} ZIPs/marcas de W&S de esta factura? Los ya añadidos al importer siguen aquí.`)) return;
    setWsOcupado(true);
    try {
      for (const i of conAlgo) await wsJson(await fetchAdmin(`${WORKER_URL}?action=ws-zips-clean&artid=${i.artId}`, { method: 'POST' }), 'ws-zips-clean');
      await wsActualizar();
      setWsMsg('Almacén limpio.');
    } catch (e) { setWsMsg(e.message); }
    setWsOcupado(false);
  };
  const wsCuenta = (e) => wsItems.filter(i => wsEstado[i.artId] === e).length;
  const wsSinAssets = new Set(wsItems.filter(i => wsEstado[i.artId] === 'sin_assets').map(i => rdKey(i.artNo)));

  // W&S no pone el numero dentro del Excel (InvRef va vacio): va en el nombre,
  // "264564.xlsx" o "53725_263599.xlsx".
  const numeroWs = (excelFile?.name || '').match(/(\d{5,})(?!.*\d{5,})/)?.[1] || '';
  const documento = { tipo: 'factura', numero: claveDocumento('WS', numeroWs), placeholder: 'WS-…' };

  const process = async () => {
    if (!excelFile) return;
    setError(''); setStatus('processing'); setResults([]);
    try {
      setProgress({ done:0, total:0, current:'Loading libraries…' });
      const [JSZip, XLSX] = await Promise.all([loadJSZip(), loadXLSX()]);
      setProgress({ done:0, total:0, current:'Parsing Excel…' });
      const buf = await excelFile.arrayBuffer();
      const wb  = XLSX.read(buf);
      const ws  = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { defval:'' });
      const rowMap = {};
      rows.forEach(r => {
        const catno = String(r.ArtNo || '').toUpperCase().trim();
        if (catno) rowMap[catno] = r;
      });
      const matchedZips = zipFiles.filter(f => rowMap[catnoFromFilename(f.name)]);
      const total = matchedZips.length;

      // Que discos ya estan en la tienda. Va antes que lo demas: un disco en
      // tienda sin ZIP no es un hueco, es una reposicion (Add stock).
      setProgress({ done:0, total:0, current:'Comprobando la tienda…' });
      const vivos = await cargarEnTienda();
      setLiveHandles(vivos);

      // Lo que la factura pide y no se ha soltado. Se calcula ANTES de procesar
      // para que salga aunque el procesado falle a mitad.
      const conZip = new Set(matchedZips.map(f => rdKey(catnoFromFilename(f.name))));
      const sinZip = Object.values(rowMap).filter(r => String(r.ArtNo || '').trim() && !conZip.has(rdKey(String(r.ArtNo || ''))));
      const faltan = sinZip
        .filter(r => !estaEnTienda(vivos, String(r.ArtNo)))
        .map(r => ({ catno: String(r.ArtNo || '').trim(),
                     titulo: String(r.Titel || r.Title || r.Interpret || '').trim() }));
      setMissingZips(faltan);

      const processed = [];
      for (let i = 0; i < matchedZips.length; i++) {
        const zipFile = matchedZips[i];
        const catno   = catnoFromFilename(zipFile.name);
        const row     = rowMap[catno];
        const safeKey = catno.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g,'-').replace(/^-|-$/g,'');
        setProgress({ done:i, total, current:`${catno} — extracting…` });
        let coverUrl='', tracks=[], desc='', pdfLabel='', pdfGenre='', pdfEan='', itemError='';
        try {
          const zip   = await JSZip.loadAsync(zipFile);
          const files = Object.values(zip.files).filter(f => !f.dir);
          const imgFiles  = files.filter(f => /\.(jpg|jpeg|png)$/i.test(f.name));
          const coverFile = imgFiles.find(f => /front|cover|artwork/i.test(f.name.toLowerCase())) || imgFiles[0];
          const pdfFile = files.find(f => /SALESPAPER\.pdf$/i.test(f.name));
          const audioFiles = files.filter(f => /\.(mp3|wav|flac|aac|ogg)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
          if (coverFile) {
            setProgress({ done:i, total, current:`${catno} — uploading cover…` });
            const rawBlob = await coverFile.async('blob');
            const ext     = coverFile.name.split('.').pop().toLowerCase();
            // Resize if needed. resizeImageIfNeeded returns the original blob
            // untouched when within bounds, so this is cheap in the common
            // case. If a resize happens, the output is always JPEG.
            const resizedBlob = await resizeImageIfNeeded(rawBlob, 2000, 0.92);
            const wasResized  = resizedBlob !== rawBlob;
            const outExt      = wasResized ? 'jpg' : ext;
            const outMime     = wasResized ? 'image/jpeg' : (ext==='png' ? 'image/png' : 'image/jpeg');
            coverUrl = await uploadToR2(resizedBlob, `covers/${safeKey}.${outExt}`, outMime);
          }
          if (pdfFile) {
            setProgress({ done:i, total, current:`${catno} — reading press text…` });
            const blob = await pdfFile.async('blob');
            const extracted = await extractSalesPaperText(blob);
            desc=extracted.desc; pdfLabel=extracted.label; pdfGenre=extracted.genre; pdfEan=extracted.ean;
          }
          for (const af of audioFiles) {
            const filename = af.name.split('/').pop();
            const safeFilename = filename.replace(/[^A-Za-z0-9._-]+/g, '-');
            setProgress({ done:i, total, current:`${catno} — uploading ${filename}…` });
            const blob = await af.async('blob');
            const url  = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
            // Clean the track name from W&S filename convention:
            //   "1_1_Various Artists - A1. Dez Andres - The World.mp3"
            //   → "A1. Dez Andres - The World"
            //   "1_1_Taron-Trekka - Black Magic.mp3"
            //   → "A1 Black Magic" (we use track number to add side label A1/A2/B1/B2)
            let trackName = filename.replace(/\.[^.]+$/, '');     // strip extension
            // Strip "{disc}_{track}_" prefix
            const prefixMatch = trackName.match(/^(\d+)_(\d+)_(.+)$/);
            let trackIdx = tracks.length + 1;
            if (prefixMatch) {
              trackIdx = parseInt(prefixMatch[2], 10) || trackIdx;
              trackName = prefixMatch[3];
            }
            // Strip "{album_artist} - " prefix to leave just the track info
            // Pattern variants:
            //   "Various Artists - A1. Dez Andres - The World"  → keep all after first " - "
            //   "Taron-Trekka - Black Magic"                    → keep just "Black Magic"
            // Heuristic: if there's "A1." / "B2." style side designator in the rest,
            // it's a VA — keep everything from the artist name onwards.
            // Otherwise it's single-artist — strip the artist prefix.
            const dashIdx = trackName.indexOf(' - ');
            if (dashIdx > -1) {
              const after = trackName.slice(dashIdx + 3);
              if (/^[A-D]\d?\.?\s/.test(after)) {
                // VA format: "Various Artists - A1. Dez Andres - The World" → "A1. Dez Andres - The World"
                trackName = after;
              } else {
                // Single-artist: "Taron-Trekka - Black Magic" → "Black Magic"
                trackName = after;
              }
            }
            // Add side designator if missing (single-artist case).
            // For an N-track record, split evenly: half on A, half on B.
            // (Most W&S vinyl is 4 tracks → A1 A2 B1 B2; some are 6 → A1 A2 A3 B1 B2 B3.)
            if (!/^[A-D]\d?[\s.:)-]/.test(trackName)) {
              const total = audioFiles.length;
              const halfPoint = Math.ceil(total / 2);
              const sideLetter = trackIdx <= halfPoint ? 'A' : 'B';
              const sideNum = trackIdx <= halfPoint ? trackIdx : trackIdx - halfPoint;
              trackName = `${sideLetter}${sideNum} ${trackName}`;
            }
            // W&S sometimes appends duration as " 06:55" or " (06:55)" at end of filename.
            // Strip into a separate field so the tracklist isn't cluttered.
            let duration = '';
            const durMatch = trackName.match(/\s*\(?(\d{1,2}:\d{2})\)?\s*$/);
            if (durMatch) {
              duration = durMatch[1];
              trackName = trackName.slice(0, durMatch.index);
            }
            tracks.push({ name: trackName.trim(), d: duration, url });
          }
        } catch (e) { itemError = e.message; }
        const title  = String(row.Title  || '');
        const artist = String(row.Artist || '');
        // El EAN de la linea de factura de W&S para este ArtNo; si viene vacio, el
        // de su SALESPAPER. Como texto y con checksum: Math.round(Number()) daba
        // "NaN" con espacios y se comia el 0 de delante de los UPC.
        const ean    = eanDeDistribuidor(row.EAN) || pdfEan;
        const label  = pdfLabel || String(row.Label || row.label || '');
        const genre  = pdfGenre || 'Deep House';
        const year   = row.Releasedate ? new Date(row.Releasedate).getFullYear() : '';
        const rawPrice = parseFloat(row.UnitPrice || 18.99) * (1 + margin / 100);
        const price  = String((Math.ceil(rawPrice) - 0.01).toFixed(2));
        // Peso: regla comun (src/lib/vinyl-weight.mjs) sobre titulo y catalogo.
        const grams  = gramosDesdeFormato(title, catno);
        const qty    = String(row.Qty || '1');
        const handle = catno.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '');
        const descHtml  = buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}</script>` : '';
        processed.push({
          _catno: catno, _title: title, _artist: artist, _coverUrl: coverUrl, _tracks: tracks, _error: itemError,
          _alreadyLive: estaEnTienda(vivos, catno), _ean: ean,   // Add stock lo pone si el disco en tienda no tiene
          'Handle': handle, 'Title': title || catno, 'Body (HTML)': `${descHtml}${audioHtml}`, 'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl', 'Type': '',
          'Tags': ['vinyl', 'source:ws', label ? tagSello(label) : '', ...tagsDeGenero(genre, { sku: catno, title }).tags, String(year)].filter(Boolean).join(', '),
          'Published': 'TRUE', 'Option1 Name': 'Title', 'Option1 Value': 'Default Title', 'Option1 Linked To': '',
          'Option2 Name': '', 'Option2 Value': '', 'Option2 Linked To': '',
          'Option3 Name': '', 'Option3 Value': '', 'Option3 Linked To': '',
          'Variant SKU': catno, 'Variant Grams': grams, 'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': qty, 'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual', 'Variant Price': price,
          'Variant Compare At Price': '', 'Variant Requires Shipping': 'TRUE', 'Variant Taxable': 'TRUE',
          'Unit Price Total Measure': '', 'Unit Price Total Measure Unit': '',
          'Unit Price Base Measure': '', 'Unit Price Base Measure Unit': '',
          'Variant Barcode': ean, 'Image Src': coverUrl, 'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE', 'SEO Title': '', 'SEO Description': '',
          'Variant Image': '', 'Variant Weight Unit': 'kg', 'Variant Tax Code': '', 'Cost per item': '', 'Status': 'active',
        });
        setProgress({ done:i+1, total, current:'' });
      }
      // Reposiciones sin promopack: solo cantidad, para Add stock.
      for (const r of sinZip.filter(r => estaEnTienda(vivos, String(r.ArtNo)))) {
        processed.push({
          _catno: String(r.ArtNo).toUpperCase().trim(), _title: String(r.Title || ''), _artist: String(r.Artist || ''),
          _coverUrl: '', _tracks: [], _error: '', _alreadyLive: true, _ean: eanDeDistribuidor(r.EAN),
          'Body (HTML)': '', 'Variant Inventory Qty': String(r.Qty || '1'),
        });
      }
      setResults(processed);
      autoRecomputeEntities('W&S');
      setSkippedCount(zipFiles.length - matchedZips.length);
      setStatus('review');
    } catch (e) { setError(e.message); setStatus('idle'); }
  };

  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = results.filter(r => !r._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // La factura ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'ws', filas: kept }))) return;
    const CSV_KEYS = rows.length ? Object.keys(rows[0]).filter(k => !k.startsWith('_')) : [];
    const lines = [CSV_KEYS.join(','), ...rows.map(row => CSV_KEYS.map(h => `"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))];
        await descargarCsvDeImporter(lines.join('\n'), 'shopify_import_ws.csv', 'ws');
  };

  const pct=progress.total?Math.round((progress.done/progress.total)*100):0;
  const covered=results.filter(r=>r._coverUrl).length;
  const withAudio=results.filter(r=>r._tracks?.length>0).length;
  const errors=results.filter(r=>r._error).length;
  const enTienda=results.filter(r=>r._alreadyLive).length;

  return (
    <div>
      <p style={{ fontSize:10, color:S.muted, margin:'0 0 14px', lineHeight:1.6 }}>Upload your Word & Sound Excel + all ZIP files together. Covers and audio are uploaded to R2 automatically, then download the Shopify CSV.</p>
      <div onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();assignFiles([...e.dataTransfer.files]);}} style={{ border:`2px dashed ${(excelFile||zipFiles.length)?S.accent:S.border}`, borderRadius:3, padding:'20px', textAlign:'center', marginBottom:14, transition:'border 0.15s' }}>
        <div style={{ fontSize:28, marginBottom:6 }}>📦</div>
        <div style={{ fontSize:11, color:(excelFile||zipFiles.length)?S.accent:S.muted, fontWeight:700, letterSpacing:1, textTransform:'uppercase', marginBottom:10 }}>Drag Excel + ZIPs here, or use buttons below</div>
        <div style={{ display:'flex', gap:8, justifyContent:'center' }}>
          <input ref={excelRef} type="file" accept=".xlsx,.xls" style={{ display:'none' }} onChange={e=>e.target.files[0]&&assignFiles([...e.target.files])} />
          <input ref={zipRef}   type="file" accept=".zip" multiple style={{ display:'none' }} onChange={e=>assignFiles([...e.target.files])} />
          <button onClick={()=>excelRef.current.click()} style={{ background:excelFile?S.accent:S.border, border:'none', color:excelFile?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{excelFile?`✓ ${excelFile.name}`:'+ Excel'}</button>
          <button onClick={()=>zipRef.current.click()} style={{ background:zipFiles.length?S.accent:S.border, border:'none', color:zipFiles.length?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}</button>
          {zipFiles.length>0&&<button onClick={()=>setZipFiles([])} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, padding:'6px 10px', borderRadius:2, fontFamily:'inherit' }}>Clear</button>}
        </div>
      </div>
      {zipFiles.length>0&&<div style={{ maxHeight:100, overflowY:'auto', marginBottom:12, fontSize:9, color:S.muted, fontFamily:'monospace', display:'flex', flexWrap:'wrap', gap:4 }}>{zipFiles.map((f,i)=><span key={i} style={{ background:S.border, padding:'2px 8px', borderRadius:10, color:S.text }}>{catnoFromFilename(f.name)}</span>)}</div>}
      {status==='idle'&&excelFile&&wsItems.length>0&&(
        <div style={{ marginBottom:14, padding:'10px 14px', background:S.bg, border:`1px solid ${S.border}`, borderRadius:3 }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', flexWrap:'wrap', gap:8, marginBottom:6 }}>
            <span style={{ fontSize:10, color:S.accent, fontWeight:700, letterSpacing:1, textTransform:'uppercase' }}>ZIPs desde W&S · {wsItems.length} discos</span>
            <a ref={bookmarkletRef} onClick={e=>e.preventDefault()} title="Arrástralo a la barra de marcadores" style={{ fontSize:9, color:S.text, border:`1px dashed ${S.border}`, borderRadius:10, padding:'2px 10px', textDecoration:'none', cursor:'grab' }}>⇢ W&S ZIPs (arrástrame a marcadores)</a>
          </div>
          {Object.keys(wsEstado).length>0&&(
            <div style={{ fontSize:9, color:S.muted, marginBottom:6 }}>{wsCuenta('ok')} en el almacén · {wsCuenta('sin_assets')} sin assets · {wsCuenta('pendiente')} pendientes</div>
          )}
          <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
            <button disabled={wsOcupado} onClick={wsPreparar} style={{ background:S.border, border:'none', color:S.text, cursor:'pointer', fontSize:9, padding:'6px 12px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>1 · Código para el bookmarklet</button>
            <button disabled={wsOcupado} onClick={wsTraer} style={{ background:S.accent, border:'none', color:'#080808', cursor:'pointer', fontSize:9, padding:'6px 12px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>2 · Traer ZIPs de W&S</button>
            {wsCuenta('ok')+wsCuenta('sin_assets')>0&&<button disabled={wsOcupado} onClick={wsLimpiar} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, padding:'6px 10px', borderRadius:2, fontFamily:'inherit' }}>Borrar del almacén</button>}
          </div>
          {wsCodigo&&<input readOnly value={wsCodigo} onFocus={e=>e.target.select()} style={{ marginTop:8, width:'100%', boxSizing:'border-box', background:S.surf, border:`1px solid ${S.border}`, color:S.muted, fontSize:9, fontFamily:'monospace', padding:'4px 8px', borderRadius:2 }} />}
          {wsMsg&&<div style={{ marginTop:6, fontSize:9, color:S.text }}>{wsMsg}</div>}
          {wsCuenta('sin_assets')>0&&(
            <div style={{ marginTop:8, display:'flex', flexWrap:'wrap', gap:4, alignItems:'center' }}>
              <span style={{ fontSize:9, color:'#ff8800' }}>Sin assets en W&S, usar Bandcamp:</span>
              {wsItems.filter(i=>wsEstado[i.artId]==='sin_assets').map(i=>(
                <span key={i.artId} title={`ArtId ${i.artId}`} style={{ background:'#1a1000', border:'1px solid #ff880066', borderRadius:10, padding:'1px 8px', fontSize:9, fontFamily:'monospace', color:'#ff8800' }}>{i.artNo||i.artId}</span>
              ))}
            </div>
          )}
        </div>
      )}
      {status==='idle'&&excelFile&&(
        <div style={{marginBottom:10}}>
          <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:10}}>
            <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap'}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(Math.max(0,parseFloat(e.target.value)||0))} min="0" max="500" style={{width:70,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:12,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
            <span style={{fontSize:9,color:S.muted}}>→ e.g. €11 × {(1+margin/100).toFixed(2)} = €{(11*(1+margin/100)).toFixed(2)}</span>
          </div>
          <Btn ch={zipFiles.length?`🚀 Process ${zipFiles.length} Releases → Upload to R2`:'🚀 Process (sin ZIPs: solo reposiciones)'} onClick={process} full />
        </div>
      )}
      {status==='processing'&&(
        <div style={{ padding:14, background:S.bg, borderRadius:2, border:`1px solid ${S.border}` }}>
          <div style={{ display:'flex', justifyContent:'space-between', marginBottom:6 }}><span style={{ fontSize:10, color:S.accent, fontWeight:700, letterSpacing:1 }}>PROCESSING…</span><span style={{ fontSize:10, color:S.muted }}>{progress.done} / {progress.total} · {pct}%</span></div>
          <div style={{ height:3, background:S.border, borderRadius:2, overflow:'hidden', marginBottom:8 }}><div style={{ height:'100%', background:S.accent, width:`${pct}%`, transition:'width 0.3s' }} /></div>
          {progress.current&&<div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>→ {progress.current}</div>}
        </div>
      )}
      {error&&<div style={{ marginTop:8, padding:10, background:'#1a0000', border:`1px solid ${S.danger}44`, borderRadius:2, fontSize:10, color:S.danger }}>{error}</div>}
      {status==='review'&&results.length===0&&(
        <div style={{ padding:16, background:'#1a0a00', border:`1px solid #ff8800`, borderRadius:2, fontSize:11, color:'#ff8800', lineHeight:1.6 }}>
          <div style={{fontWeight:700,marginBottom:6}}>⚠ No releases processed</div>
          <div style={{color:S.muted}}>
            None of the {zipFiles.length} ZIP{zipFiles.length!==1?'s':''} matched any catalog number in the Excel invoice.
            Check that the ZIP filename contains a catalog number that appears in the <code>ArtNo</code> column of your Word & Sound xlsx.
          </div>
          <button onClick={()=>{setStatus('idle');setResults([]);}} style={{ marginTop:10, background:'none', border:`1px solid #ff8800`, color:'#ff8800', cursor:'pointer', fontSize:9, letterSpacing:1, textTransform:'uppercase', padding:'5px 12px', borderRadius:2, fontFamily:'inherit' }}>Back</button>
        </div>
      )}
      {status==='review'&&results.length>0&&(
        <div>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:12, flexWrap:'wrap', gap:8 }}>
            <div><span style={{ fontSize:11, color:S.accent, fontWeight:700 }}>✓ {results.length} releases processed</span><span style={{ fontSize:9, color:S.muted, marginLeft:10 }}>{covered} covers · {withAudio} with audio{errors>0?` · ${errors} errors`:''}{ skippedCount>0?` · ${skippedCount} skipped (no Excel match)`:''}{enTienda>0?` · ${enTienda} ya en tienda`:''}</span></div>
            {/* Lo que la factura pide y no viaja en el CSV. Sin ZIP no hay fila, y
                    sin fila ese disco NO se actualiza en Shopify. Antes se
                    procesaba lo que se podia y el resto se callaba. */}
            {missingZips.length>0&&(
              <div style={{marginBottom:12,padding:'10px 14px',background:'#1a1000',border:'1px solid #ff880044',borderRadius:4}}>
                <div style={{fontSize:10,color:'#ff8800',fontWeight:700,marginBottom:4}}>
                  {missingZips.length} de la factura sin ZIP — NO viajan en el CSV
                </div>
                <div style={{fontSize:9,color:S.muted,lineHeight:1.6,marginBottom:6}}>
                  Este importer usa los ZIP como espina dorsal: si no sueltas el promopack de un disco, no se genera su fila y en Shopify se queda como estaba. Búscalos en <code style={{fontFamily:'monospace'}}>Assets/wordandsound/</code> y suéltalos, o acepta que estos se quedan fuera.
                </div>
                <div style={{display:'flex',flexWrap:'wrap',gap:4}}>
                  {missingZips.slice(0,60).map((m,i2)=>(
                    <span key={i2} title={m.titulo} style={{background:S.bg,border:`1px solid ${wsSinAssets.has(rdKey(m.catno))?'#ff880066':S.border}`,borderRadius:10,padding:'1px 8px',fontSize:9,fontFamily:'monospace',color:wsSinAssets.has(rdKey(m.catno))?'#ff8800':S.text}}>{m.catno}{wsSinAssets.has(rdKey(m.catno))?' · sin assets W&S, usar Bandcamp':''}</span>
                  ))}
                  {missingZips.length>60&&<span style={{fontSize:9,color:S.muted}}>y {missingZips.length-60} más</span>}
                </div>
              </div>
            )}
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
          {liveHandles===null&&<div style={{marginBottom:10,fontSize:10,color:S.muted}}>Comprobando cuáles ya existen en la tienda…</div>}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="ws" />
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))', gap:8, maxHeight:500, overflowY:'auto', padding:4 }}>
            {results.map((r,i)=>(
              <div key={i} style={{ background:S.surf, border:`1px solid ${r._error?S.danger:r._coverUrl?S.border:'#ff8800'}`, borderRadius:3, overflow:'hidden' }}>
                <div style={{ position:'relative', paddingBottom:'100%', background:'#1a1a2e' }}>
                  {r._coverUrl?<img src={r._coverUrl} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover' }} onError={e=>e.target.style.display='none'} />:<div style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent:'center', fontSize:24 }}>🎵</div>}
                  {r._error&&<div style={{ position:'absolute', top:4, right:4, background:S.danger, borderRadius:2, fontSize:7, color:'#fff', padding:'2px 5px', fontWeight:700 }}>ERR</div>}
                  {r._tracks?.length>0&&<div style={{ position:'absolute', bottom:4, left:4, background:'rgba(0,0,0,0.75)', borderRadius:2, fontSize:8, color:S.accent, padding:'2px 6px' }}>▶ {r._tracks.length} tracks</div>}
                  {!r._coverUrl&&!r._error&&<div style={{ position:'absolute', top:4, right:4, background:'#ff8800', borderRadius:2, fontSize:7, color:'#080808', padding:'2px 5px', fontWeight:700 }}>NO IMG</div>}
                </div>
                <div style={{ padding:'8px 8px 6px' }}>
                  <div style={{ fontSize:9, color:S.muted, fontFamily:'monospace', marginBottom:2 }}>{r._catno}</div>
                  <div style={{ fontSize:10, fontWeight:700, color:S.text, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._title||r._catno}</div>
                  <div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._artist}</div>
                  {r._error&&<div style={{ fontSize:8, color:S.danger, marginTop:4, lineHeight:1.4 }}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>
          <div style={{ marginTop:14, display:'flex', justifyContent:'flex-end' }}><BotonCsvImporter results={results} onClick={downloadCSV} /></div>
        </div>
      )}
    </div>
  );
}

// ── TRIPLE VISION IMPORTER (Drum & Bass) ──────────────────────
// ── TRIPLE VISION IMPORTER ─────────────────────────────────────
// Drum & Bass importer (Signature, Fokuz, Soul:R via Triple Vision).
// Mirrors ZipImporter, but its inputs are:
//   • the promopack ZIPs (downloaded from xcdn.triplevision.nl) — named {CATNO}.zip
//     internal files: {CATNO}_{pos}.mp3, {CATNO}_front.jpg, {CATNO}_back.jpg, {CATNO}.jpg, {CATNO}.txt
//   • tv_metadata.json — harvested from release pages (artist/title/format/style/released/desc/promopack)
//   • TV_COSTS — the invoice list price per catno (baked in for invoice 202631612)
// Join key across all three is the SPACE-NORMALIZED catno (invoice "FOKUZ 016.2" == CDN "FOKUZ016.2").
// Reuses shared helpers: loadJSZip, uploadToR2, resizeImageIfNeeded, buildDescriptionHtml, Btn, S.

// ── TRIPLE VISION IMPORTER (Drum & Bass) ──────────────────────
// ── TRIPLE VISION helpers (invoice-PDF-driven; nothing hardcoded per-order) ──

// Map a TV "label" string to the storefront label tag (real names in dropdown).
function tvLabelTag(label, catno) {
  const l = (label || '').trim();
  if (l) return l;
  const k = tvKey(catno);
  if (k.startsWith('SOULR'))  return 'Soul:R';
  if (k.startsWith('SIG'))    return 'Signature';
  if (k.startsWith('FOKUZ'))  return 'Fokuz';
  return '';
}


// Normalize a TV style string for the genre tag.
function tvGenre(style) {
  const s = (style || '').toLowerCase();
  if (/liquid/.test(s)) return 'Liquid Funk';
  if (/drum\s*n?\s*bass|dnb|d&b/.test(s)) return 'Drum n Bass';
  return (style || 'Drum n Bass').trim();
}

// Parse a Triple Vision invoice PDF (text layer) into { key: {catno, qty, cost} }.
// Each item line looks like:
//   "0000183841 BLAKE001RP2 - The F Word EP [black vinyl repress] 2 8,89 IL 8 16,36"
//   10-digit productcode, then cat-no + description, then QTY, PRICE, "IL", pct, total.
// We anchor on the trailing "<qty> <price> IL <pct> <total>" and the leading code.
async function parseTvInvoicePdf(pdfBlob) {
  const pdfjsLib = await loadPDFJS();
  const arrayBuffer = await pdfBlob.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  let text = '';
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    // Group items into lines by their y-position so the row stays intact.
    const byLine = {};
    for (const it of content.items) {
      const y = Math.round(it.transform[5]);
      (byLine[y] = byLine[y] || []).push(it.str);
    }
    const ys = Object.keys(byLine).map(Number).sort((a, b) => b - a);
    for (const y of ys) text += byLine[y].join(' ').replace(/\s+/g, ' ').trim() + '\n';
  }
  // Las lineas de articulo (y la suma de las repetidas y los abonos): tvInvoice.mjs.
  const out = parseTvInvoiceLines(text);
  // Numero de factura: la linea "Invoice number:" y, un par de lineas mas abajo
  // (en medio va la direccion), el numero solo: "202632312". La shelf list y el
  // presupuesto no llevan esa linea: sin numero, Add stock lo pide a mano.
  const lineas = text.split('\n');
  const iNum = lineas.findIndex(l => /^Invoice number:?$/i.test(l.trim()));
  const numero = iNum >= 0 ? (lineas.slice(iNum + 1, iNum + 5).find(l => /^\d{6,}$/.test(l.trim())) || '').trim() : '';
  Object.defineProperty(out, '_documento', { value: numero ? { tipo: 'factura', numero: claveDocumento('TV', numero), placeholder: 'TV-…' } : null, enumerable: false });
  return out;
}

function TripleVisionImporter() {
  const [pdfFile, setPdfFile]     = useState(null);   // invoice PDF (cost + qty)
  const [invoice, setInvoice]     = useState(null);   // parsed { key: {catno,qty,cost} }
  const [metaFile, setMetaFile]   = useState(null);   // tv_metadata.json
  const [metaRecords, setMetaRecords] = useState(null);
  const [zipFiles, setZipFiles]   = useState([]);
  const [status, setStatus]       = useState('idle');
  const [progress, setProgress]   = useState({ done:0, total:0, current:'' });
  const [results, setResults]     = useState([]);
  const [error, setError]         = useState('');
  const [margin, setMargin]       = useState(60);
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const pdfRef  = useRef(null);
  const metaRef = useRef(null);
  const zipRef  = useRef(null);

  const assignFiles = async (files) => {
    const pdfs  = files.filter(f => /\.pdf$/i.test(f.name));
    const jsons = files.filter(f => /\.json$/i.test(f.name));
    const zips  = files.filter(f => /\.zip$/i.test(f.name));
    if (pdfs[0]) {
      setPdfFile(pdfs[0]);
      try { setInvoice(await parseTvInvoicePdf(pdfs[0])); }
      catch (e) { setError('Could not read invoice PDF: ' + e.message); }
    }
    if (jsons[0]) {
      setMetaFile(jsons[0]);
      jsons[0].text().then(t => {
        try { const parsed = JSON.parse(t); setMetaRecords(parsed.records || parsed); }
        catch { setError('tv_metadata.json is not valid JSON'); }
      });
    }
    if (zips.length) setZipFiles(prev => {
      const existing = new Set(prev.map(f => f.name));
      return [...prev, ...zips.filter(f => !existing.has(f.name))];
    });
  };

  const process = async () => {
    if (!invoice || !metaRecords) return;
    setError(''); setStatus('processing'); setResults([]);
    try {
      setProgress({ done:0, total:0, current:'Comprobando la tienda…' });
      setLiveHandles(null);
      const vivos = await cargarEnTienda();
      setLiveHandles(vivos);
      setProgress({ done:0, total:0, current:'Loading libraries…' });
      const JSZip = await loadJSZip();

      const metaByKey = {};
      metaRecords.forEach(r => { metaByKey[tvKey(r.catno)] = r; });
      const zipByKey = {};
      zipFiles.forEach(f => { zipByKey[tvKey(f.name.replace(/\.zip$/i,'').replace(/\s*\(\d+\)\s*$/,''))] = f; });

      // SPINE = the invoice. Every invoiced record gets a row, ZIP or not.
      const keys = Object.keys(invoice);
      const total = keys.length;
      const processed = [];

      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const inv = invoice[key];
        // TV factura algunos catnos con un "_" final (FOKUZ065.3_) que ni su CDN
        // ni su ficha llevan: sin el, el ZIP y la metadata tambien casan.
        const sinGuion = key.replace(/_+$/, '');
        const meta = metaByKey[key] || metaByKey[sinGuion] || {};
        const zipFile = zipByKey[key] || zipByKey[sinGuion];
        const safeKey = key.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'');
        setProgress({ done:i, total, current:`${key} — processing…` });

        let coverUrl='', tracks=[], itemError='';
        if (zipFile) {
          try {
            const zip   = await JSZip.loadAsync(zipFile);
            const files = Object.values(zip.files).filter(f => !f.dir);
            const imgFiles  = files.filter(f => /\.(jpg|jpeg|png)$/i.test(f.name));
            const coverFile =
                imgFiles.find(f => /_front\.(jpg|jpeg|png)$/i.test(f.name))
             || imgFiles.find(f => /\/?[^\/]*\.(jpg|jpeg|png)$/i.test(f.name) && !/_back/i.test(f.name) && !/_front/i.test(f.name))
             || imgFiles.find(f => /_back\.(jpg|jpeg|png)$/i.test(f.name))
             || imgFiles[0];
            const audioFiles = files
              .filter(f => /\.(mp3|wav|flac|aac|ogg)$/i.test(f.name))
              .sort((a,b) => a.name.localeCompare(b.name));

            if (coverFile) {
              setProgress({ done:i, total, current:`${key} — uploading cover…` });
              const rawBlob = await coverFile.async('blob');
              const ext     = coverFile.name.split('.').pop().toLowerCase();
              const resizedBlob = await resizeImageIfNeeded(rawBlob, 2000, 0.92);
              const wasResized  = resizedBlob !== rawBlob;
              const outExt      = wasResized ? 'jpg' : ext;
              const outMime     = wasResized ? 'image/jpeg' : (ext==='png' ? 'image/png' : 'image/jpeg');
              coverUrl = await uploadToR2(resizedBlob, `covers/${safeKey}.${outExt}`, outMime);
            }
            for (const af of audioFiles) {
              const filename = af.name.split('/').pop();
              const safeFilename = filename.replace(/[^A-Za-z0-9._-]+/g,'-');
              setProgress({ done:i, total, current:`${key} — uploading ${filename}…` });
              const blob = await af.async('blob');
              const url  = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              let pos = '';
              const m = filename.replace(/\.[^.]+$/,'').match(/_([A-D]\d?)$/i);
              if (m) pos = m[1].toUpperCase();
              const trackName = pos || filename.replace(/\.[^.]+$/,'');
              tracks.push({ name: trackName, d:'', url });
            }
          } catch (e) { itemError = e.message; }
        }

        const title  = String(meta.title  || inv.catno || key);
        const artist = String(meta.artist || '').trim();
        const label  = tvLabelTag(meta.label, key);
        const genre  = tvGenre(meta.style);
        const year   = (meta.released && (meta.released.match(/\b(19|20)\d{2}\b/)||[])[0]) || '';
        const desc   = String(meta.description || '');
        const grams  = gramosDesdeFormato(meta.format, title);   // regla comun (vinyl-weight.mjs)
        const qty    = String(inv.qty || 1);

        // Pricing from invoice cost: ceil(cost * (1+margin)) - 0.01 → ends .99.
        let price = '', priceFlag = '';
        if (typeof inv.cost === 'number') {
          price = String((Math.ceil(inv.cost * (1 + margin/100)) - 0.01).toFixed(2));
        } else {
          priceFlag = 'NO COST IN INVOICE';
        }

        const handle = key.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');
        const descHtml  = buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}</script>` : '';
        const tags = ['vinyl','source:tv', label?tagSello(label):'', ...tagsDeGenero(genre, { sku: key, title }).tags, tvEsDnb(genre)?'dnb':'', String(year)]
          .filter(Boolean).join(', ');

        processed.push({
          _catno: key, _title: title, _artist: artist, _coverUrl: coverUrl, _tracks: tracks,
          _error: itemError, _priceFlag: priceFlag, _noZip: !zipFile, _alreadyLive: estaEnTienda(vivos, key),
          'Handle': handle, 'Title': title || key, 'Body (HTML)': `${descHtml}${audioHtml}`, 'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl', 'Type': '',
          'Tags': tags,
          'Published': 'TRUE', 'Option1 Name': 'Title', 'Option1 Value': 'Default Title', 'Option1 Linked To': '',
          'Option2 Name': '', 'Option2 Value': '', 'Option2 Linked To': '',
          'Option3 Name': '', 'Option3 Value': '', 'Option3 Linked To': '',
          'Variant SKU': key, 'Variant Grams': grams, 'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': qty, 'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual', 'Variant Price': price,
          'Variant Compare At Price': '', 'Variant Requires Shipping': 'TRUE', 'Variant Taxable': 'TRUE',
          'Unit Price Total Measure': '', 'Unit Price Total Measure Unit': '',
          'Unit Price Base Measure': '', 'Unit Price Base Measure Unit': '',
          'Variant Barcode': '', 'Image Src': coverUrl, 'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE', 'SEO Title': '', 'SEO Description': '',
          'Variant Image': '', 'Variant Weight Unit': 'kg', 'Variant Tax Code': '', 'Cost per item': inv.cost!=null?String(inv.cost):'', 'Status': 'active',
        });
        setProgress({ done:i+1, total, current:'' });
      }

      setResults(processed);
      autoRecomputeEntities('Triple Vision');
      setStatus('review');
    } catch (e) { setError(e.message); setStatus('idle'); }
  };

  const documento = invoice?._documento || null;   // {tipo, numero} del PDF, si lo trae

  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = results.filter(r => !r._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // El documento ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'tv', filas: kept }))) return;
    const CSV_KEYS = rows.length ? Object.keys(rows[0]).filter(k => !k.startsWith('_')) : [];
    const lines = [CSV_KEYS.join(','), ...rows.map(row => CSV_KEYS.map(h => `"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))];
        await descargarCsvDeImporter(lines.join('\n'), 'shopify_import_tv.csv', 'tv');
  };

  const pct=progress.total?Math.round((progress.done/progress.total)*100):0;
  const covered=results.filter(r=>r._coverUrl).length;
  const withAudio=results.filter(r=>r._tracks?.length>0).length;
  const errors=results.filter(r=>r._error).length;
  const noPrice=results.filter(r=>r._priceFlag).length;
  const noZip=results.filter(r=>r._noZip).length;
  const invCount = invoice ? Object.keys(invoice).length : 0;
  const ready = invoice && metaRecords;

  return (
    <div>
      <p style={{ fontSize:10, color:S.muted, margin:'0 0 14px', lineHeight:1.6 }}>
        Drum &amp; Bass import (Signature / Fokuz / Soul:R via Triple Vision). Drop the <strong>invoice PDF</strong> (cost + quantity per record), <strong>tv_metadata.json</strong> (from the release-page harvester), and all promopack ZIPs. The invoice is the spine: every invoiced record gets a row — those with a ZIP get cover + audio, the rest come through cover-less (add art in Shopify). Prices = invoice list price × margin.
      </p>
      <div onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();assignFiles([...e.dataTransfer.files]);}} style={{ border:`2px dashed ${ready?S.accent:S.border}`, borderRadius:3, padding:'20px', textAlign:'center', marginBottom:14, transition:'border 0.15s' }}>
        <div style={{ fontSize:28, marginBottom:6 }}>🥁</div>
        <div style={{ fontSize:11, color:ready?S.accent:S.muted, fontWeight:700, letterSpacing:1, textTransform:'uppercase', marginBottom:10 }}>Drag invoice PDF + tv_metadata.json + ZIPs here</div>
        <div style={{ display:'flex', gap:8, justifyContent:'center', flexWrap:'wrap' }}>
          <input ref={pdfRef}  type="file" accept=".pdf,.PDF" style={{ display:'none' }} onChange={e=>e.target.files[0]&&assignFiles([...e.target.files])} />
          <input ref={metaRef} type="file" accept=".json" style={{ display:'none' }} onChange={e=>e.target.files[0]&&assignFiles([...e.target.files])} />
          <input ref={zipRef}  type="file" accept=".zip" multiple style={{ display:'none' }} onChange={e=>assignFiles([...e.target.files])} />
          <button onClick={()=>pdfRef.current.click()} style={{ background:pdfFile?S.accent:S.border, border:'none', color:pdfFile?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{pdfFile?`✓ Invoice (${invCount})`:'+ Invoice PDF'}</button>
          <button onClick={()=>metaRef.current.click()} style={{ background:metaFile?S.accent:S.border, border:'none', color:metaFile?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{metaFile?`✓ Metadata`:'+ Metadata JSON'}</button>
          <button onClick={()=>zipRef.current.click()} style={{ background:zipFiles.length?S.accent:S.border, border:'none', color:zipFiles.length?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}</button>
          {zipFiles.length>0&&<button onClick={()=>setZipFiles([])} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, padding:'6px 10px', borderRadius:2, fontFamily:'inherit' }}>Clear ZIPs</button>}
        </div>
      </div>
      {invoice&&<div style={{fontSize:9,color:S.muted,marginBottom:4}}>Invoice: {invCount} records parsed (cost + qty)</div>}
      {metaRecords&&<div style={{fontSize:9,color:S.muted,marginBottom:8}}>Metadata: {metaRecords.length} releases · ZIPs: {zipFiles.length} (cover-less: {Math.max(0, invCount - zipFiles.length)})</div>}
      {status==='idle'&&ready&&(
        <div style={{marginBottom:10}}>
          <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:10}}>
            <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap'}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(Math.max(0,parseFloat(e.target.value)||0))} min="0" max="500" style={{width:70,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:12,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
            <span style={{fontSize:9,color:S.muted}}>→ e.g. €8.89 × {(1+margin/100).toFixed(2)} → €{(Math.ceil(8.89*(1+margin/100))-0.01).toFixed(2)}</span>
          </div>
          <Btn ch={`🚀 Process ${invCount} Invoiced Records → Upload to R2`} onClick={process} full />
        </div>
      )}
      {status==='processing'&&(
        <div style={{ padding:14, background:S.bg, borderRadius:2, border:`1px solid ${S.border}` }}>
          <div style={{ display:'flex', justifyContent:'space-between', marginBottom:6 }}><span style={{ fontSize:10, color:S.accent, fontWeight:700, letterSpacing:1 }}>PROCESSING…</span><span style={{ fontSize:10, color:S.muted }}>{progress.done} / {progress.total} · {pct}%</span></div>
          <div style={{ height:3, background:S.border, borderRadius:2, overflow:'hidden', marginBottom:8 }}><div style={{ height:'100%', background:S.accent, width:`${pct}%`, transition:'width 0.3s' }} /></div>
          {progress.current&&<div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>→ {progress.current}</div>}
        </div>
      )}
      {error&&<div style={{ marginTop:8, padding:10, background:'#1a0000', border:`1px solid ${S.danger}44`, borderRadius:2, fontSize:10, color:S.danger }}>{error}</div>}
      {status==='review'&&results.length>0&&(
        <div>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:12, flexWrap:'wrap', gap:8 }}>
            <div><span style={{ fontSize:11, color:S.accent, fontWeight:700 }}>✓ {results.length} records processed</span><span style={{ fontSize:9, color:S.muted, marginLeft:10 }}>{covered} covers · {withAudio} with audio{noZip>0?` · ${noZip} cover-less`:''}{errors>0?` · ${errors} errors`:''}{noPrice>0?` · ${noPrice} no price`:''}</span></div>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
          {liveHandles===null&&<div style={{marginBottom:10,fontSize:10,color:S.muted}}>Comprobando cuáles ya existen en la tienda…</div>}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="tv" />
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))', gap:8, maxHeight:500, overflowY:'auto', padding:4 }}>
            {results.map((r,i)=>(
              <div key={i} style={{ background:S.surf, border:`1px solid ${r._error?S.danger:r._coverUrl?S.border:'#ff8800'}`, borderRadius:3, overflow:'hidden' }}>
                <div style={{ position:'relative', paddingBottom:'100%', background:'#1a1a2e' }}>
                  {r._coverUrl?<img src={r._coverUrl} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover' }} onError={e=>e.target.style.display='none'} />:<div style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent:'center', fontSize:24 }}>🥁</div>}
                  {r._error&&<div style={{ position:'absolute', top:4, right:4, background:S.danger, borderRadius:2, fontSize:7, color:'#fff', padding:'2px 5px', fontWeight:700 }}>ERR</div>}
                  {r._priceFlag&&<div style={{ position:'absolute', top:4, left:4, background:S.danger, borderRadius:2, fontSize:7, color:'#fff', padding:'2px 5px', fontWeight:700 }}>NO €</div>}
                  {r._tracks?.length>0&&<div style={{ position:'absolute', bottom:4, left:4, background:'rgba(0,0,0,0.75)', borderRadius:2, fontSize:8, color:S.accent, padding:'2px 6px' }}>▶ {r._tracks.length} tracks</div>}
                  {!r._coverUrl&&!r._error&&<div style={{ position:'absolute', top:4, right:4, background:'#ff8800', borderRadius:2, fontSize:7, color:'#080808', padding:'2px 5px', fontWeight:700 }}>NO IMG</div>}
                </div>
                <div style={{ padding:'8px 8px 6px' }}>
                  <div style={{ fontSize:9, color:S.muted, fontFamily:'monospace', marginBottom:2 }}>{r._catno}</div>
                  <div style={{ fontSize:10, fontWeight:700, color:S.text, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._title||r._catno}</div>
                  <div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._artist}</div>
                  {r._error&&<div style={{ fontSize:8, color:S.danger, marginTop:4, lineHeight:1.4 }}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>
          <div style={{ marginTop:14, display:'flex', justifyContent:'flex-end' }}><BotonCsvImporter results={results} onClick={downloadCSV} /></div>
        </div>
      )}
    </div>
  );
}


// ── RUBADUB IMPORTER (UK distributor; invoice-PDF-driven, GBP) ──
// Rubadub ships no promopacks of their own — ZIPs are sourced from OTHER
// distributors (W&S etc.) and matched to the Rubadub invoice by SKU/catno.
// Inputs:
//   • the Rubadub invoice PDF (the SPINE: SKU + dealer £ cost + qty per line)
//   • the ZIP files (named {…-}{CATNO}.zip, same convention W&S uses)
// Every invoiced disc gets a row. With a matching ZIP → cover + audio; without
// → cover-less (add art in Shopify). Prices = dealer £ × FX → × margin.

// Normalize a catno/SKU for cross-distributor matching: upper-case, strip
// every non-alphanumeric (so "AOS-432-J" ↔ "AOS432J", "DBS#1" ↔ "DBS1",
// "BLNDTROP5.5" ↔ "BLNDTROP55"). Punctuation differs between Rubadub's SKU
// and a W&S filename, so we collapse it on BOTH sides before comparing.
function rdKey(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '').trim();
}

// Parse a Rubadub invoice PDF (text layer) into { key: {sku, qty, cost} }.
// Each item row (grouped by y-position) looks like:
//   "{qty} {item name} {SKU} {HS code?} £{net} £{total}"
// Anchor on the two trailing £-amounts; SKU = last body token before the
// optional HS code / first £. Shipping & fee lines are dropped. Continuation
// lines (a long SKU that wraps, e.g. "echospace012-" + "RE") are rejoined.
async function parseRubadubInvoicePdf(pdfBlob) {
  const pdfjsLib = await loadPDFJS();
  const arrayBuffer = await pdfBlob.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const rawLines = [];
  const pages = [];   // [[{y, cells:[{x,str}]}]] — para leer por columnas
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const byLine = {};
    const cellsByLine = {};
    for (const it of content.items) {
      const y = Math.round(it.transform[5]);
      (byLine[y] = byLine[y] || []).push(it.str);
      if (it.str.trim()) (cellsByLine[y] = cellsByLine[y] || []).push({ x: it.transform[4], str: it.str.trim() });
    }
    const ys = Object.keys(byLine).map(Number).sort((a, b) => b - a);
    for (const y of ys) rawLines.push(byLine[y].join(' ').replace(/\s+/g, ' ').trim());
    pages.push(ys.filter(y => cellsByLine[y]).map(y => ({ y, cells: cellsByLine[y].sort((a, b) => a.x - b.x) })));
  }

  // Por columnas si hay cabecera (factura y presupuesto, ver parseRubadubColumns).
  // El parser de lineas de abajo queda para un PDF sin cabecera reconocible.
  const porColumnas = parseRubadubColumns(pages);
  // El numero del documento, para "Add stock": la idempotencia va por factura.
  // Fuera de las claves (no enumerable) para no aparecer como un disco mas.
  const documento = documentoRubadub(pages);
  if (porColumnas) { Object.defineProperty(porColumnas, '_documento', { value: documento, enumerable: false }); return porColumnas; }

  // qty + body + optional HS + £net + £total
  const LINE = /^(\d+)\s+(.+?)\s+(?:(\d{4}\.\d{2}\.\d{2})\s+)?£([\d.,]+)\s+£([\d.,]+)$/;
  const gbp  = (s) => parseFloat(s.replace(/,/g, ''));

  // Pass 1: rejoin wrapped SKU tails. If a matched row's last body token ends
  // with '-' and the next line is a bare short token, splice it in before the
  // (HS?/£) suffix.
  const merged = [];
  for (let i = 0; i < rawLines.length; i++) {
    let ln = rawLines[i];
    const m = LINE.exec(ln);
    if (m) {
      const body = m[2].trim();
      const last = body.split(/\s+/).pop();
      if (last.endsWith('-') && i + 1 < rawLines.length) {
        const nxt = rawLines[i + 1].trim();
        if (/^[A-Za-z0-9]{1,8}$/.test(nxt)) {
          const cut = m[3] ? ln.indexOf(m[3]) : ln.indexOf('£');
          const head = ln.slice(0, cut).trimEnd();
          const suffix = ln.slice(cut);
          ln = `${head}${nxt} ${suffix}`;
          i++; // consume continuation line
        }
      }
    }
    merged.push(ln);
  }

  const out = {};
  for (const ln of merged) {
    const m = LINE.exec(ln);
    if (!m) continue;
    const qty  = parseInt(m[1], 10);
    const body = m[2].trim();
    const cost = gbp(m[4]);                 // dealer £ (Item net), per unit
    const parts = body.split(/\s+/);
    const sku  = parts.length > 1 ? parts[parts.length - 1] : body;
    // Drop shipping / postage / fee lines (not records).
    if (/Z-?EU|SHIPPING|POSTAGE|CARRIAGE/i.test(sku)) continue;
    const key = rdKey(sku);
    if (!key) continue;
    // item name = body minus the trailing SKU token
    const name = parts.length > 1 ? parts.slice(0, -1).join(' ') : body;
    out[key] = { sku: sku.trim(), name: name.trim(), qty: qty || 1, cost: isNaN(cost) ? null : cost };
  }
  Object.defineProperty(out, '_documento', { value: documento, enumerable: false });
  return out;
}

// Factura o presupuesto de Rubadub, leidos por COLUMNAS a partir de la cabecera.
// Las dos plantillas llevan las mismas columnas en distinto orden:
//   factura      Qty · Item name · SKU · HS Code · Item net · Total net
//   presupuesto  Qty · SKU · Item name · Item net · Total net
// Leer por posicion aguanta SKUs con espacio: "WPA-4/ UR-079" salia como
// "UR-079" en la factura SI-286408 (se tomaba la ultima palabra de la linea) y
// como "EP" en el presupuesto, y asi no casaba con el catno del email.
// null si no hay cabecera reconocible; entonces manda el parser de lineas.
// "Invoice #: SI-286408" (factura) o "Quote#: 384148" (presupuesto), de la
// primera pagina.
function documentoRubadub(pages) {
  for (const r of (pages[0] || [])) {
    const t = r.cells.map(c => c.str).join(' ');
    const fac = t.match(/Invoice\s*#\s*:\s*([A-Z]{1,4}-?\d{3,})/i);
    if (fac) return { tipo: 'factura', numero: fac[1].toUpperCase() };
    const pre = t.match(/Quote\s*#\s*:\s*(\d{3,})/i);
    if (pre) return { tipo: 'presupuesto', numero: pre[1] };
  }
  return { tipo: '', numero: '' };
}

function parseRubadubColumns(pages) {
  const NOMBRES = { 'qty': 'qty', 'sku': 'sku', 'item name': 'name', 'hs code': 'hs', 'item net': 'net', 'total net': 'total' };
  let cols = null;              // [{campo, x}] ordenadas por x
  const filas = [];
  let prev = null;
  for (const rows of pages) {
    let desde = Infinity;
    for (const r of rows) {
      const hallados = r.cells.filter(c => NOMBRES[c.str.toLowerCase()]).map(c => ({ campo: NOMBRES[c.str.toLowerCase()], x: c.x }));
      const campos = new Set(hallados.map(h => h.campo));
      if (['qty', 'sku', 'name', 'net', 'total'].every(f => campos.has(f))) {
        cols = hallados.sort((a, b) => a.x - b.x); desde = r.y; prev = null; break;
      }
    }
    if (!cols) continue;
    for (const r of rows) {
      if (r.y >= desde) continue;
      const celda = {};
      cols.forEach((c, i) => {
        const hasta = i + 1 < cols.length ? cols[i + 1].x - 3 : Infinity;
        const desdeX = i === 0 ? -Infinity : c.x - 3;
        celda[c.campo] = r.cells.filter(t => t.x >= desdeX && t.x < hasta).map(t => t.str).join(' ').trim();
      });
      const esFila = /^\d+$/.test(celda.qty) && celda.sku && /^£[\d.,]+$/.test(celda.net);
      if (!esFila) {
        // Linea de continuacion: la cola de un SKU partido ("DMSR8602-" / "1")
        // o de un nombre largo. Solo se engancha a la fila de justo encima.
        // Una linea con importes (Subtotal, Zero rated, Total…) nunca lo es.
        if (prev && !celda.qty && !celda.net && !r.cells.some(t => t.str.includes('£'))) {
          if (celda.sku && /[-/]$/.test(prev.sku)) prev.sku += celda.sku;
          if (celda.name) prev.name = `${prev.name} ${celda.name}`.trim();
        }
        else prev = null;
        continue;
      }
      if (/Z-?EU|SHIPPING|POSTAGE|CARRIAGE/i.test(celda.sku)) { prev = null; continue; }
      const cost = parseFloat(celda.net.slice(1).replace(/,/g, ''));
      prev = { sku: celda.sku, name: celda.name, qty: parseInt(celda.qty, 10) || 1, cost: isNaN(cost) ? null : cost };
      // Las claves se calculan al final, con las colas de SKU partido ya pegadas.
      filas.push(prev);
    }
  }
  if (!cols) return null;
  const res = {};
  for (const f of filas) {
    const key = rdKey(f.sku);
    if (!key) continue;
    // El mismo SKU en dos lineas (WO-KJHBCS en el presupuesto del 14-09) son
    // dos pedidos: se suman, no se pisan.
    if (res[key]) { res[key].qty += f.qty; continue; }
    res[key] = { ...f };
  }
  return res;
}

// Split a Rubadub "Artist - Title" item name into {artist, title}. Rubadub uses
// both ASCII hyphen and en-dash. First " - "/" – " is the separator.
function rdSplitName(name) {
  const m = String(name || '').match(/^(.*?)\s+[-–]\s+(.+)$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { artist: '', title: String(name || '').trim() };
}

// Invoice key -> dropped ZIP File. Filename -> catno as W&S names them, then
// matchKeysWithSuffix (exact, then a known format suffix). `asignados`
// (nombre de fichero -> clave de la factura) son las asignaciones a mano del
// desplegable y mandan sobre lo automatico.
function rdZipsForInvoice(invoice, zipFiles, asignados = {}) {
  return emparejarZipsRd(invoice, zipFiles, asignados).porClave;
}

// Lo mismo, pero diciendo que paso con CADA ZIP: los que no casan salen con su
// catno, su clave y el motivo, y con sugerencias de discos parecidos que aun no
// tienen ZIP. Antes un ZIP que no casaba solo bajaba la cuenta, sin decir cual
// ni por que, y dos ZIP con la misma clave se pisaban en silencio.
function emparejarZipsRd(invoice, zipFiles, asignados = {}) {
  const claves = Object.keys(invoice || {});
  const porClave = {};
  const sinCasar = [];
  // 1. Asignaciones a mano (solo si la clave destino existe en la factura).
  const manuales = new Set();
  for (const f of zipFiles) {
    const k = asignados[f.name];
    if (k && invoice?.[k] && !porClave[k]) { porClave[k] = f; manuales.add(f.name); }
  }
  // 2. Automatico con el resto.
  const zipPorClave = {};
  for (const f of zipFiles) {
    if (manuales.has(f.name)) continue;
    const catno = catnoFromFilename(f.name);
    const k = rdKey(catno);
    if (!k) { sinCasar.push({ file: f, catno, clave: '', motivo: 'del nombre del fichero no sale ningún catno' }); continue; }
    if (zipPorClave[k]) {
      sinCasar.push({ file: f, catno, clave: k, motivo: `da la misma clave que ${zipPorClave[k].name}; solo se usa uno` });
      continue;
    }
    zipPorClave[k] = f;
  }
  const libres = claves.filter(k => !porClave[k]);
  const casados = matchKeysWithSuffix(libres, Object.keys(zipPorClave));
  const usadas = new Set();
  for (const [k, zk] of casados) { porClave[k] = zipPorClave[zk]; usadas.add(zk); }
  for (const [zk, f] of Object.entries(zipPorClave)) {
    if (usadas.has(zk)) continue;
    const catno = catnoFromFilename(f.name);
    const ocupada = claves.includes(zk) && porClave[zk];
    sinCasar.push({
      file: f, catno, clave: zk,
      motivo: ocupada
        ? `su clave ${zk} es la de ${invoice[zk].sku}, que ya tiene otro ZIP (${porClave[zk].name})`
        : `su clave ${zk} no coincide con ningún SKU de la factura, ni añadiéndole un sufijo de formato (${FORMAT_SUFFIXES.join(', ')})`,
    });
  }
  // Sugerencias: discos sin ZIP con la clave mas parecida.
  const sinZip = claves.filter(k => !porClave[k]);
  for (const x of sinCasar) {
    x.sugerencias = x.clave
      ? sinZip.map(k => ({ k, d: distanciaEdicion(k, x.clave) }))
          .filter(o => o.d <= Math.max(2, Math.floor(Math.max(o.k.length, x.clave.length) / 3)))
          .sort((a, b) => a.d - b.d).slice(0, 3).map(o => o.k)
      : [];
  }
  return { porClave, sinCasar, manuales };
}

function distanciaEdicion(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

// Estados de "Find ZIPs", por catno de la factura. Los seis de resultado mas
// los de paso; nada se queda sin estado.
const RD_FIND_ESTADOS = {
  'ok':          { label: 'encontrado',             color: '#c8ff00' },
  'sin-correo':  { label: 'sin correo',             color: '#ff4040' },
  'sin-enlace':  { label: 'correo sin enlace',      color: '#ff8800' },
  'caducado':    { label: 'enlace caducado',        color: '#ff4040' },
  'no-zip':      { label: 'no era un ZIP',          color: '#ff4040' },
  'error':       { label: 'fallo',                  color: '#ff4040' },
  'buscando':    { label: 'buscando…',              color: '#585858' },
  'bajando':     { label: 'bajando…',               color: '#585858' },
  'manual':      { label: 'ZIP ya soltado',         color: '#585858' },
  'live':        { label: 'en tienda — no se busca', color: '#585858' },   // el detalle dice por que
};

function RubadubImporter() {
  const [pdfFile, setPdfFile]   = useState(null);   // invoice PDF (SKU + cost + qty)
  const [invoice, setInvoice]   = useState(null);   // parsed { key: {sku,name,qty,cost} }
  const [zipFiles, setZipFiles] = useState([]);
  const [status, setStatus]     = useState('idle');
  const [progress, setProgress] = useState({ done:0, total:0, current:'' });
  const [results, setResults]   = useState([]);
  const [error, setError]       = useState('');
  const [margin, setMargin]     = useState(60);
  const [fx, setFx]             = useState(1.15);    // GBP→EUR
  // Genero por disco (useGeneroPorDisco). Antes un campo "Genre" para toda la
  // tanda, con "Deep House" por defecto: todo disco cuyo ZIP no traia
  // SALESPAPER (6 de cada 7 de Rubadub) salia como Deep House.
  const genero = useGeneroPorDisco();
  const salespaperLeido = useRef(new WeakMap());   // File -> genero crudo del SALESPAPER
  const [liveHandles, setLiveHandles] = useState(null); // null = not fetched yet
  const [mailSecret, setMailSecret] = useMailSecret();  // compartido con Pre-order
  const [find, setFind]         = useState({});     // invoice key -> {estado, detalle, email}
  // Lo que el email de cada disco aporta y el promopack no: Rubadub no mete la
  // portada en el ZIP (FE005, FE008, UR-029r, WPA-4/ UR-079: solo MP3) y casi
  // nunca notas. invoice key -> { coverUrl, desc, email }
  const [delCorreo, setDelCorreo] = useState({});
  const [documento, setDocumento] = useState(null);
  const [asignados, setAsignados] = useState({});    // nombre de ZIP -> clave de la factura, a mano   // {tipo:'factura'|'presupuesto', numero} del PDF
  const [finding, setFinding]   = useState(false);
  const [findPhase, setFindPhase] = useState('');
  const [findError, setFindError] = useState('');
  // El campo del secreto se queda mientras se escribe; solo se omite si ya venia
  // pegado de Pre-order al abrir el tab.
  const [pideSecreto] = useState(() => !mailSecretStore.v);
  const pdfRef = useRef(null);
  const zipRef = useRef(null);

  const assignFiles = async (files) => {
    const pdfs = files.filter(f => /\.pdf$/i.test(f.name));
    const zips = files.filter(f => /\.zip$/i.test(f.name));
    if (pdfs[0]) {
      setPdfFile(pdfs[0]);
      setFind({}); setFindError(''); setDelCorreo({}); genero.reset();
      try { const inv = await parseRubadubInvoicePdf(pdfs[0]); setInvoice(inv); setDocumento(inv._documento || null); }
      catch (e) { setError('Could not read invoice PDF: ' + e.message); }
      // An invoiced record may already be a live product — typically one this
      // shop created as a pre-order weeks earlier, when the record was ordered.
      // Shopify's CSV import matches on Handle ALONE, so such a row either
      // silently overwrites that product (blank columns wipe its cover and
      // body, and its Qty is SET, not added, erasing the oversell demand
      // ledger) or creates a straight duplicate when the handles disagree.
      // Neither is acceptable, so matched rows are held out of the CSV.
      setLiveHandles(null);
      fetchLiveHandles()
        .then(setLiveHandles)
        .catch(() => setLiveHandles(new Set()));   // on failure: never block the import
    }
    if (zips.length) setZipFiles(prev => {
      const existing = new Set(prev.map(f => f.name));
      return [...prev, ...zips.filter(f => !existing.has(f.name))];
    });
  };

  // Genero preseleccionado ANTES de procesar: de cada ZIP casado se lee solo su
  // SALESPAPER. Una vez por fichero; process() lo vuelve a leer igualmente.
  useEffect(() => {
    if (!invoice) return;
    let vivo = true;
    (async () => {
      let JSZip = null;
      for (const [k, f] of Object.entries(rdZipsForInvoice(invoice, zipFiles, asignados))) {
        if (!vivo) return;
        if (salespaperLeido.current.has(f)) { genero.anotarCrudo(k, salespaperLeido.current.get(f)); continue; }
        let crudo = '';
        try {
          JSZip = JSZip || await loadJSZip();
          const zip = await JSZip.loadAsync(f);
          const sp = Object.values(zip.files).find(x => !x.dir && /SALESPAPER\.pdf$/i.test(x.name));
          if (sp) crudo = (await extractSalesPaperText(await sp.async('blob'))).genre || '';
        } catch { /* ZIP ilegible: se vera al procesar */ }
        salespaperLeido.current.set(f, crudo);
        if (vivo) genero.anotarCrudo(k, crudo);
      }
    })();
    return () => { vivo = false; };
  }, [invoice, zipFiles, asignados, genero.anotarCrudo]);

  // ── Find ZIPs ──────────────────────────────────────────────
  // Rubadub no manda promopacks con la factura: el ZIP de cada disco esta en su
  // email de anuncio, tras "Download Zip". Para cada catno de la factura sin ZIP
  // se busca su anuncio INDIVIDUAL en el archivo del worker, se toma el enlace
  // de SU bloque (no el primero del email), se resuelve y se baja por el proxy
  // directamente al importer, nombrado por la clave de la factura — los
  // promopacks de Rubadub no llevan el catno dentro, asi que el nombre lo pone
  // quien descarga.
  const findZips = async () => {
    if (!invoice || !mailSecret.trim() || finding) return;
    const keys = Object.keys(invoice);
    const esLive = (k) => !!liveHandles && liveHandles.has(rdKey(invoice[k].sku));
    const conZip = rdZipsForInvoice(invoice, zipFiles, asignados);
    // Los discos en tienda NO se excluyen sin mas: si a su producto en Shopify le
    // falta portada o audio, su ZIP es justo lo que necesita "Completar". Solo se
    // dejan fuera los que Shopify ya tiene completos (o los que no se pueden
    // comprobar, y se dice por que). El CSV los sigue excluyendo a todos.
    const liveSinZip = keys.filter(k => !conZip[k] && esLive(k));
    const buscar = keys.filter(k => !conZip[k] && !esLive(k));
    const skuEnShopify = (k) => liveHandles?.skuReal?.get(k) || invoice[k].sku;
    const estado = {};
    keys.forEach(k => { estado[k] = conZip[k] ? { estado: 'manual' } : esLive(k) ? { estado: 'buscando', detalle: 'en tienda: comprobando en Shopify' } : { estado: 'buscando' }; });
    setFind(estado);
    const set = (k, v) => setFind(prev => ({ ...prev, [k]: v }));
    if (!buscar.length && !liveSinZip.length) return;
    setFinding(true); setFindError('');

    if (liveSinZip.length) {
      setFindPhase('comprobando en Shopify los discos en tienda');
      try {
        const r = await fetchAdmin(`${WORKER_URL}?action=product-media`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dry: true, items: liveSinZip.map(k => ({ sku: skuEnShopify(k) })) }),
        }, mailSecret);
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `el worker respondió ${r.status}`);
        const porSku = new Map((d.resultados || []).map(x => [x.sku, x]));
        for (const k of liveSinZip) {
          const x = porSku.get(skuEnShopify(k));
          if (x?.estado === 'completo') {
            set(k, { estado: 'live', detalle: 'Shopify ya tiene portada y audio' });
          } else if (x && x.tieneImagen !== undefined) {
            const falta = [!x.tieneImagen && 'portada', !x.tieneAudio && 'audio'].filter(Boolean).join(' y ');
            set(k, { estado: 'buscando', detalle: `en tienda sin ${falta}` });
            buscar.push(k);
          } else {
            set(k, { estado: 'live', detalle: `no se pudo comprobar en Shopify: ${x?.motivo || 'sin respuesta para ese SKU'}` });
          }
        }
      } catch (e) {
        for (const k of liveSinZip) set(k, { estado: 'live', detalle: `no se pudo comprobar en Shopify: ${e.message}` });
      }
      if (!buscar.length) { setFinding(false); setFindPhase(''); return; }
    }

    // Lee y parsea emails en tandas de 8; devuelve rdKey(catno) -> [{row, e}].
    const leer = async (lista, fase) => {
      const out = new Map();
      for (let i = 0; i < lista.length; i += 8) {
        setFindPhase(`${fase} ${Math.min(i + 8, lista.length)}/${lista.length}`);
        const tanda = await Promise.all(lista.slice(i, i + 8).map(async e => ({ e, html: await mailFetchBody(mailSecret, e.name) })));
        for (const { e, html } of tanda) {
          let rows = [];
          try { rows = parseDistributorEmail(html, { emailDate: parseLocalDate(e.date) || new Date() }); }
          catch { /* un email raro no tumba la busqueda */ }
          for (const row of rows) {
            if (row.source !== 'rd' || !row.catno) continue;
            const k = rdKey(row.catno);
            if (!out.has(k)) out.set(k, []);
            out.get(k).push({ row, e });
          }
        }
      }
      return out;
    };

    try {
      setFindPhase('leyendo el índice del archivo');
      const idx = await mailFetchIndex(mailSecret);
      const rd = idx.filter(e => e.prefix === 'RD' && e.kind === 'material');

      // 1. Anuncios individuales (revisiones incluidas; Fwd/Re, no).
      const porCatno = await leer(rd.filter(e => !e.digest), 'leyendo anuncios');
      const indiv = matchKeysWithSuffix(buscar, [...porCatno.keys()]);
      const tieneEnlace = (k) => indiv.has(k) && porCatno.get(indiv.get(k)).some(c => c.row._zipLinks.length);

      // 2. Digests, solo para lo que no tiene anuncio propio con enlace: pesan
      // 1,5 MB cada uno. Los imports de Rubadub no tienen anuncio propio, solo
      // salen en "Imports Shipping Today" — 12 de 20 en el presupuesto del
      // 14-09. Es seguro porque el enlace es el del bloque del disco y el
      // parser descarta los que comparten dos discos.
      const faltan = buscar.filter(k => !tieneEnlace(k));
      const porDigest = faltan.length ? await leer(rd.filter(e => e.digest), 'leyendo digests') : new Map();
      const enDigest = matchKeysWithSuffix(faltan, [...porDigest.keys()]);

      // 3. Por catno: anuncio propio con enlace > digest con enlace > lo que
      // haya sin enlace. Dentro de cada grupo, el email mas reciente.
      const conEnlace = [];
      const reciente = (a, b) => (b.e.date || '').localeCompare(a.e.date || '');
      for (const k of buscar) {
        const propios = indiv.has(k) ? porCatno.get(indiv.get(k)) : [];
        const digests = enDigest.has(k) ? porDigest.get(enDigest.get(k)) : [];
        const candidatos = [
          ...propios.filter(c => c.row._zipLinks.length).sort(reciente),
          ...digests.filter(c => c.row._zipLinks.length).sort(reciente),
          ...[...propios, ...digests].filter(c => !c.row._zipLinks.length).sort(reciente),
        ];
        const c = candidatos[0];
        if (!c) { set(k, { estado: 'sin-correo' }); continue; }
        // Portada y prosa, cada una de la mejor fuente que la tenga: el email
        // que trae el ZIP puede ser un digest sin imagenes y el anuncio propio,
        // sin enlace, tener la portada. Anuncio propio antes que digest.
        const fuentes = [...propios.slice().sort(reciente), ...digests.slice().sort(reciente)];
        const conPortada = fuentes.find(x => x.row.coverUrl);
        const conProsa = fuentes.find(x => x.row._desc);
        if (conPortada || conProsa) {
          setDelCorreo(prev => ({ ...prev, [k]: {
            coverUrl: conPortada?.row.coverUrl || '', desc: conProsa?.row._desc || '',
            email: (conPortada || conProsa).e.subject,
          } }));
        }
        if (!c.row._zipLinks.length) {
          set(k, { estado: 'sin-enlace', email: c.e.subject,
                   detalle: c.row._zipShared ? `su enlace es el mismo que el de ${c.row._zipShared.join(', ')}` : '' });
          continue;
        }
        conEnlace.push({ k, c });
      }

      // 4. Resolver y bajar, de uno en uno: cada promopack puede pasar de 100 MB.
      setFindPhase('resolviendo enlaces');
      const res = await resolveZipLinks(mailSecret, conEnlace.flatMap(x => x.c.row._zipLinks));
      for (let i = 0; i < conEnlace.length; i++) {
        const { k, c } = conEnlace[i];
        const email = c.e.subject;
        const links = c.row._zipLinks.map(u => res.get(u));
        const bueno = links.find(y => y && (y.kind === 'dropbox' || y.kind === 'tvassets'));
        if (!bueno) {
          const y = links[0];
          let host = '';
          try { host = y?.dest ? new URL(y.dest).hostname : ''; } catch { /* dest raro */ }
          set(k, host
            ? { estado: 'no-zip', email, detalle: `el enlace lleva a ${host}, no a Dropbox` }
            : { estado: 'error', email, detalle: y?.error || 'el tracker de Mailchimp no redirige a ningún sitio' });
          continue;
        }
        setFindPhase(`bajando ${i + 1}/${conEnlace.length}`);
        set(k, { estado: 'bajando', email });
        const got = await fetchZipViaProxy(mailSecret, bueno.dest);
        if (!got.ok) { set(k, { estado: got.estado, email, detalle: got.detalle }); continue; }
        const file = new File([got.blob], `${k}.zip`, { type: 'application/zip' });
        setZipFiles(prev => [...prev.filter(f => f.name !== file.name), file]);
        set(k, { estado: 'ok', email, detalle: `${(got.blob.size / 1048576).toFixed(1)} MB${c.e.digest ? ' · desde digest' : ''}` });
      }
    } catch (e) {
      // Nada a medias en silencio: lo que seguia pendiente pasa a fallo.
      setFindError(e.message);
      setFind(prev => Object.fromEntries(Object.entries(prev).map(([k, v]) =>
        [k, v.estado === 'buscando' || v.estado === 'bajando' ? { ...v, estado: 'error', detalle: e.message } : v])));
    } finally {
      setFinding(false); setFindPhase('');
    }
  };

  const process = async () => {
    if (!invoice) return;
    setError(''); setStatus('processing'); setResults([]);
    try {
      setProgress({ done:0, total:0, current:'Loading libraries…' });
      const JSZip = await loadJSZip();

      // SPINE = the invoice. Every invoiced disc gets a row, ZIP or not. The ZIP
      // per SKU comes from the same matcher the missing-ZIP notice uses, so the
      // preview and the result can never disagree.
      const keys = Object.keys(invoice);
      const zipForKey = rdZipsForInvoice(invoice, zipFiles, asignados);
      const total = keys.length;
      const processed = [];

      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const inv = invoice[key];
        const zipFile = zipForKey[key];
        const safeKey = key.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'');
        setProgress({ done:i, total, current:`${inv.sku} — processing…` });

        let coverUrl='', tracks=[], desc='', pdfLabel='', pdfGenre='', itemError='';
        if (zipFile) {
          try {
            const zip   = await JSZip.loadAsync(zipFile);
            const files = Object.values(zip.files).filter(f => !f.dir);
            const imgFiles  = files.filter(f => /\.(jpg|jpeg|png)$/i.test(f.name));
            const coverFile = imgFiles.find(f => /front|cover|artwork/i.test(f.name.toLowerCase())) || imgFiles[0];
            const salesPdf  = files.find(f => /SALESPAPER\.pdf$/i.test(f.name));
            const audioFiles = files.filter(f => /\.(mp3|wav|flac|aac|ogg)$/i.test(f.name)).sort((a,b)=>a.name.localeCompare(b.name));

            if (coverFile) {
              setProgress({ done:i, total, current:`${inv.sku} — uploading cover…` });
              const rawBlob = await coverFile.async('blob');
              const ext     = coverFile.name.split('.').pop().toLowerCase();
              const resizedBlob = await resizeImageIfNeeded(rawBlob, 2000, 0.92);
              const wasResized  = resizedBlob !== rawBlob;
              const outExt      = wasResized ? 'jpg' : ext;
              const outMime     = wasResized ? 'image/jpeg' : (ext==='png' ? 'image/png' : 'image/jpeg');
              coverUrl = await uploadToR2(resizedBlob, `covers/${safeKey}.${outExt}`, outMime);
            }
            if (salesPdf) {
              setProgress({ done:i, total, current:`${inv.sku} — reading press text…` });
              const blob = await salesPdf.async('blob');
              const extracted = await extractSalesPaperText(blob);
              desc=extracted.desc; pdfLabel=extracted.label; pdfGenre=extracted.genre;
            }
            for (const af of audioFiles) {
              const filename = af.name.split('/').pop();
              const safeFilename = filename.replace(/[^A-Za-z0-9._-]+/g,'-');
              setProgress({ done:i, total, current:`${inv.sku} — uploading ${filename}…` });
              const blob = await af.async('blob');
              const url  = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              // Same W&S filename cleanup as ZipImporter (ZIPs come from W&S).
              let trackName = filename.replace(/\.[^.]+$/, '');
              const prefixMatch = trackName.match(/^(\d+)_(\d+)_(.+)$/);
              let trackIdx = tracks.length + 1;
              if (prefixMatch) { trackIdx = parseInt(prefixMatch[2],10) || trackIdx; trackName = prefixMatch[3]; }
              const dashIdx = trackName.indexOf(' - ');
              if (dashIdx > -1) trackName = trackName.slice(dashIdx + 3);
              if (!/^[A-D]\d?[\s.:)-]/.test(trackName)) {
                const tot = audioFiles.length, half = Math.ceil(tot/2);
                const sideLetter = trackIdx <= half ? 'A' : 'B';
                const sideNum = trackIdx <= half ? trackIdx : trackIdx - half;
                trackName = `${sideLetter}${sideNum} ${trackName}`;
              }
              let duration = '';
              const durMatch = trackName.match(/\s*\(?(\d{1,2}:\d{2})\)?\s*$/);
              if (durMatch) { duration = durMatch[1]; trackName = trackName.slice(0, durMatch.index); }
              tracks.push({ name: trackName.trim(), d: duration, url });
            }
          } catch (e) { itemError = e.message; }
        }

        // Lo que el ZIP no trae, del email del disco (Find ZIPs). Portada: se
        // sube a R2 por mirror, nunca enlazada a Mailchimp; si falla, se dice en
        // la fila. Descripcion: la prosa del email, que el parser ya extrae.
        const correo = delCorreo[key];
        if (!coverUrl && correo?.coverUrl) {
          setProgress({ done:i, total, current:`${inv.sku} — portada del email…` });
          try {
            const ext = (correo.coverUrl.split('?')[0].match(/\.(jpe?g|png|webp)$/i)?.[1] || 'jpg').toLowerCase().replace('jpeg', 'jpg');
            const r = await fetchAdmin(`${WORKER_URL}?action=mirror`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: correo.coverUrl, key: `covers/${safeKey}.${ext}` }),
            }, mailSecret);
            const d = await r.json().catch(() => ({}));
            if (r.ok && d.url) coverUrl = d.url;
            else itemError = [itemError, `portada del email sin subir: ${d.error || `HTTP ${r.status}`}`].filter(Boolean).join(' · ');
          } catch (e) {
            itemError = [itemError, `portada del email sin subir: ${e.message}`].filter(Boolean).join(' · ');
          }
        }
        if (!desc && correo?.desc) desc = correo.desc;

        const { artist, title } = rdSplitName(inv.name);
        const label = pdfLabel || '';
        const grams = gramosDesdeFormato(inv.name, key);   // regla comun (vinyl-weight.mjs)
        const qty   = String(inv.qty || 1);

        // Pricing: dealer £ × FX → × margin → ceil − 0.01 (ends .99).
        let price = '', priceFlag = '';
        if (typeof inv.cost === 'number') {
          const eur = inv.cost * fx * (1 + margin/100);
          price = String((Math.ceil(eur) - 0.01).toFixed(2));
        } else {
          priceFlag = 'NO COST IN INVOICE';
        }
        const costEur = typeof inv.cost === 'number' ? (inv.cost * fx).toFixed(2) : '';

        // HANDLE — DEUDA CONOCIDA, divergente a proposito de momento.
        // Este handle sale de `key` (rdKey: solo alfanumericos), asi que
        // "YORE-011LTD" -> "yore011ltd". El PreorderImporter conserva los
        // separadores y genera "yore-011ltd" para el MISMO disco. Se decidio no
        // unificarlos: no compra dedup (eso lo da el cotejo con
        // fetchLiveHandles, que compara por rdKey y casa las dos formas) y
        // añadiria una tercera convencion a las dos que ya conviven en la
        // tienda. Antes de "arreglarlo", tres cosas que no son obvias:
        //   1. Las URLs NO salen del handle. El slug de routing se recalcula en
        //      parseProduct() con makeSlug(artist, title, catalog), de
        //      lib/ficha-seo.mjs, la misma que usa scripts/prerender.mjs para
        //      las paginas estaticas. Cambiar handles no rompe URLs; tocar
        //      makeSlug si.
        //   2. fetchShopifyProductByHandle() (carrito/wishlist) busca por el
        //      handle REAL del producto. Cada producto conserva el handle con el
        //      que nacio, asi que cambiar la convencion no rompe los vivos —
        //      pero deja la tienda con dos convenciones para siempre.
        //   3. Shopify empareja el import CSV SOLO por Handle. Dos handles
        //      distintos del mismo catno = dos productos, mismo SKU. Shopify no
        //      exige SKUs unicos y no deduplica por SKU.
        // Los otros importers (TV, MT, Rush Hour) tienen su propia copia de
        // esto; si algun dia se unifica, es un barrido, no un parche local.
        const handle = key.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');
        const descHtml  = buildDescriptionHtml({ artist, title, label, year:'', tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}</script>` : '';
        const tags = ['vinyl','source:rd', label?tagSello(label):'', ...genero.tags(key, pdfGenre, { sku: key, title: inv.name || key })].filter(Boolean).join(', ');

        // Compared on the normalized key, so "YORE-011LTD" on the invoice finds
        // the live product whether it was created as yore011ltd or yore-011ltd.
        const alreadyLive = liveHandles ? liveHandles.has(rdKey(inv.sku)) : false;

        processed.push({
          _catno: inv.sku, _title: title, _artist: artist, _coverUrl: coverUrl, _tracks: tracks,
          _error: itemError, _priceFlag: priceFlag, _noZip: !zipFile,
          _alreadyLive: alreadyLive,
          'Handle': handle, 'Title': title || inv.sku, 'Body (HTML)': `${descHtml}${audioHtml}`, 'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl', 'Type': '',
          'Tags': tags,
          'Published': 'TRUE', 'Option1 Name': 'Title', 'Option1 Value': 'Default Title', 'Option1 Linked To': '',
          'Option2 Name': '', 'Option2 Value': '', 'Option2 Linked To': '',
          'Option3 Name': '', 'Option3 Value': '', 'Option3 Linked To': '',
          'Variant SKU': inv.sku, 'Variant Grams': grams, 'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': qty, 'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual', 'Variant Price': price,
          'Variant Compare At Price': '', 'Variant Requires Shipping': 'TRUE', 'Variant Taxable': 'TRUE',
          'Unit Price Total Measure': '', 'Unit Price Total Measure Unit': '',
          'Unit Price Base Measure': '', 'Unit Price Base Measure Unit': '',
          'Variant Barcode': '', 'Image Src': coverUrl, 'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE', 'SEO Title': '', 'SEO Description': '',
          'Variant Image': '', 'Variant Weight Unit': 'kg', 'Variant Tax Code': '', 'Cost per item': costEur, 'Status': 'active',
        });
        setProgress({ done:i+1, total, current:'' });
      }

      setResults(processed);
      autoRecomputeEntities('Rubadub');
      setStatus('review');
    } catch (e) { setError(e.message); setStatus('idle'); }
  };

  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Rows already in the shop never travel. That makes Shopify's "Overwrite
    // products with matching handles" checkbox irrelevant for them: there is
    // no row to match, so neither answer can damage the existing product.
    const kept = results.filter(r => !r._alreadyLive);
    // Sin filas nuevas no hay CSV (el boton ya no se muestra; esto es por si acaso).
    if (!kept.length) { alert('No hay CSV que generar: todos los discos de la factura ya están en la tienda. Usa Add stock y Completar media.'); return; }
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // La factura ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'rd', filas: kept }))) return;
    const CSV_KEYS = Object.keys(rows[0]).filter(k => !k.startsWith('_'));
    const lines = [CSV_KEYS.join(','), ...rows.map(row => CSV_KEYS.map(h => `"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))];
        await descargarCsvDeImporter(lines.join('\n'), 'shopify_import_rd.csv', 'rd');
  };

  const pct=progress.total?Math.round((progress.done/progress.total)*100):0;
  const covered=results.filter(r=>r._coverUrl).length;
  const withAudio=results.filter(r=>r._tracks?.length>0).length;
  const errors=results.filter(r=>r._error).length;
  const noPrice=results.filter(r=>r._priceFlag).length;
  const noZip=results.filter(r=>r._noZip).length;
  const liveRows = results.filter(r=>r._alreadyLive);
  const invCount = invoice ? Object.keys(invoice).length : 0;
  const ready = !!invoice;
  const sampleCost = invoice ? (Object.values(invoice).find(r=>typeof r.cost==='number')?.cost || 9.99) : 9.99;
  // Cover-less de verdad: los catnos de la factura que no casan con ningun ZIP,
  // con el mismo emparejador que usa process(). Antes era facturas − ZIPs
  // sueltos, que bajaba al soltar ZIPs que no eran de la factura.
  const emparejado = invoice ? emparejarZipsRd(invoice, zipFiles, asignados) : { porClave: {}, sinCasar: [], manuales: new Set() };
  const zipMatch = emparejado.porClave;
  const sinZip = invoice ? Object.keys(invoice).filter(k => !zipMatch[k]) : [];
  const isLiveKey = (k) => !!liveHandles && liveHandles.has(rdKey(invoice[k].sku));
  const findRows = Object.entries(find);

  return (
    <div>
      <p style={{ fontSize:10, color:S.muted, margin:'0 0 14px', lineHeight:1.6 }}>
        Rubadub (UK). Suelta la <strong>factura o el presupuesto en PDF</strong> (SKU, coste £ y cantidad): manda el PDF, y cada disco que trae sale en el CSV. Los ZIP con portada y audio no vienen con la factura: <strong>Find ZIPs</strong> busca cada catno en los emails de Rubadub archivados en el worker —su anuncio o, si no tiene, un digest— y los baja aquí directamente. Los que no encuentre se pueden arrastrar a mano; sin ZIP, el disco entra sin portada ni audio. Precio = coste £ × FX × margen.
      </p>
      <div onDragOver={e=>e.preventDefault()} onDrop={e=>{e.preventDefault();assignFiles([...e.dataTransfer.files]);}} style={{ border:`2px dashed ${ready?S.accent:S.border}`, borderRadius:3, padding:'20px', textAlign:'center', marginBottom:14, transition:'border 0.15s' }}>
        <div style={{ fontSize:28, marginBottom:6 }}>💿</div>
        <div style={{ fontSize:11, color:ready?S.accent:S.muted, fontWeight:700, letterSpacing:1, textTransform:'uppercase', marginBottom:10 }}>Suelta aquí el PDF de Rubadub (y ZIPs a mano si hace falta)</div>
        <div style={{ display:'flex', gap:8, justifyContent:'center', flexWrap:'wrap' }}>
          <input ref={pdfRef} type="file" accept=".pdf,.PDF" style={{ display:'none' }} onChange={e=>{ const fs=[...e.target.files]; e.target.value=''; fs[0]&&assignFiles(fs); }} />
          <input ref={zipRef} type="file" accept=".zip" multiple style={{ display:'none' }} onChange={e=>{ const fs=[...e.target.files]; e.target.value=''; assignFiles(fs); }} />
          <button onClick={()=>pdfRef.current.click()} style={{ background:pdfFile?S.accent:S.border, border:'none', color:pdfFile?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{pdfFile?`✓ Invoice (${invCount})`:'+ Invoice PDF'}</button>
          <button onClick={()=>zipRef.current.click()} style={{ background:zipFiles.length?S.accent:S.border, border:'none', color:zipFiles.length?'#080808':S.muted, cursor:'pointer', fontSize:9, padding:'6px 14px', borderRadius:2, letterSpacing:1, textTransform:'uppercase', fontFamily:'inherit', fontWeight:700 }}>{zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}</button>
          {zipFiles.length>0&&<button onClick={()=>{ setZipFiles([]); setAsignados({}); }} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, padding:'6px 10px', borderRadius:2, fontFamily:'inherit' }}>Clear ZIPs</button>}
        </div>
      </div>
      {invoice&&<div style={{fontSize:9,color:S.muted,marginBottom:4}}>Invoice: {invCount} records parsed (SKU + £ cost + qty)</div>}
      {invoice&&<div style={{fontSize:9,color:S.muted,marginBottom:8}}>ZIPs: {zipFiles.length} · casan con la factura: {invCount - sinZip.length} · cover-less: {sinZip.length}{emparejado.sinCasar.length?` · sin casar: ${emparejado.sinCasar.length}`:''}{emparejado.manuales.size?` · asignados a mano: ${emparejado.manuales.size}`:''}</div>}
      {invoice&&emparejado.sinCasar.length>0&&(
        <div style={{marginBottom:12,padding:10,borderRadius:3,border:'1px solid #ff440066',background:'#1a0500'}}>
          <div style={{fontSize:10,color:'#ff8800',fontWeight:700,marginBottom:6}}>{emparejado.sinCasar.length} ZIP sin casar con la factura — no se usarán salvo que los asignes</div>
          {emparejado.sinCasar.map(x => (
            <div key={x.file.name} style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap',fontSize:9,padding:'4px 0',borderTop:`1px solid ${S.border}`}}>
              <span style={{fontFamily:'monospace',color:S.text}}>{x.file.name}</span>
              <span style={{color:S.muted}}>catno «{x.catno}» · {x.motivo}</span>
              <select value="" onChange={e=>{ const k=e.target.value; if (k) setAsignados(prev=>({ ...prev, [x.file.name]: k })); }}
                style={{marginLeft:'auto',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'3px 6px',fontSize:10,fontFamily:'inherit',maxWidth:280}}>
                <option value="">Asignar a…</option>
                {x.sugerencias.length>0&&<optgroup label="Parecidos sin ZIP">{x.sugerencias.map(k=><option key={'s'+k} value={k}>{invoice[k].sku} — {invoice[k].name}</option>)}</optgroup>}
                <optgroup label="Todos los discos de la factura">
                  {Object.keys(invoice).map(k=><option key={k} value={k}>{invoice[k].sku}{zipMatch[k]?' (ya tiene ZIP)':''} — {invoice[k].name}</option>)}
                </optgroup>
              </select>
            </div>
          ))}
        </div>
      )}
      {invoice&&emparejado.manuales.size>0&&(
        <div style={{marginBottom:10,fontSize:9,color:S.muted}}>
          Asignados a mano: {Object.entries(asignados).filter(([n])=>emparejado.manuales.has(n)).map(([n,k])=>`${n} → ${invoice[k]?.sku}`).join(' · ')}
          <button onClick={()=>setAsignados({})} style={{marginLeft:8,background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:8,padding:'1px 6px',borderRadius:2,fontFamily:'inherit'}}>deshacer</button>
        </div>
      )}
      {invoice&&(
        <div style={{marginBottom:12,padding:10,borderRadius:3,border:`1px solid ${sinZip.length?'#ff880066':S.border}`,background:sinZip.length?'#1a0a00':S.surf}}>
          {sinZip.length ? (
            <div style={{fontSize:10,color:'#ff8800',lineHeight:1.6,marginBottom:8}}>
              <b>{sinZip.length} de {invCount} sin ZIP</b> — entrarán sin portada ni audio:{' '}
              <span style={{fontFamily:'monospace'}}>{sinZip.map(k => `${invoice[k].sku}${isLiveKey(k)?' (en tienda)':''}`).join(', ')}</span>
            </div>
          ) : (
            <div style={{fontSize:10,color:S.accent,marginBottom:8}}>Todos los discos de la factura tienen ZIP.</div>
          )}
          {sinZip.length>0&&(
            <div style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}>
              {pideSecreto&&(
                <input type="password" value={mailSecret} onChange={e=>setMailSecret(e.target.value)}
                  onKeyDown={e=>{if(e.key==='Enter')findZips();}} placeholder="BOOTSTRAP_AUTH_SECRET"
                  style={{flex:'1 1 220px',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'6px 10px',fontSize:11,fontFamily:'monospace',outline:'none'}} />
              )}
              <button onClick={findZips} disabled={finding||!mailSecret.trim()} style={{background:finding||!mailSecret.trim()?S.border:S.accent,border:'none',color:finding||!mailSecret.trim()?S.muted:'#080808',cursor:finding?'wait':'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
                {finding?(findPhase||'Buscando…'):'Find ZIPs'}
              </button>
              <span style={{fontSize:9,color:S.muted}}>busca cada catno en los emails archivados (anuncio o digest) y baja su ZIP aquí{!mailSecret?' · mismo secreto que el Archivo de emails':''}</span>
            </div>
          )}
          {findError&&<div style={{marginTop:8,fontSize:10,color:S.danger}}>{findError}</div>}
          <div style={{marginTop:10,maxHeight:360,overflowY:'auto',overflowX:'auto'}}>
            <table style={{width:'100%',borderCollapse:'collapse',fontSize:9}}>
              <thead>
                <tr style={{color:S.muted,textAlign:'left',letterSpacing:1,textTransform:'uppercase'}}>
                  <th style={{padding:'4px 8px 4px 0',fontWeight:700}}>SKU</th>
                  <th style={{padding:'4px 8px',fontWeight:700}}>Disco</th>
                  <th style={{padding:'4px 8px',fontWeight:700}}>ZIP</th>
                  <th style={{padding:'4px 8px',fontWeight:700}}>Género</th>
                </tr>
              </thead>
              <tbody>
                {Object.keys(invoice).map(k => {
                  const inv = invoice[k];
                  const f = find[k];
                  const live = isLiveKey(k);
                  // ZIP: el estado de Find ZIPs si lo hay; si no, lo que haya soltado.
                  const est = f && f.estado !== 'manual' && f.estado !== 'live'
                    ? (RD_FIND_ESTADOS[f.estado] || RD_FIND_ESTADOS.error)
                    : zipMatch[k] ? { label: 'ZIP', color: S.accent }
                    : live ? RD_FIND_ESTADOS.live
                    : { label: 'sin ZIP', color: '#ff8800' };
                  // Tambien en 'live': ahi el detalle es el porque no se busca.
                  const detalle = f && f.estado !== 'manual' ? [f.detalle, f.email].filter(Boolean).join(' · ') : '';
                  return (
                    <tr key={k} style={{borderTop:`1px solid ${S.border}`,opacity:live?0.55:1}}>
                      <td style={{padding:'4px 8px 4px 0',fontFamily:'monospace',color:S.text,whiteSpace:'nowrap'}}>{inv.sku}</td>
                      <td style={{padding:'4px 8px',color:S.muted,maxWidth:260,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={inv.name}>{inv.name}</td>
                      <td style={{padding:'4px 8px'}} title={detalle}>
                        <span style={{color:est.color,fontWeight:700,whiteSpace:'nowrap'}}>{est.label}</span>
                        {detalle&&<span style={{color:S.muted}}> · {detalle}</span>}
                        {delCorreo[k]&&(delCorreo[k].coverUrl||delCorreo[k].desc)&&(
                          <span style={{color:S.muted}} title={delCorreo[k].email}> · del email: {[delCorreo[k].coverUrl&&'portada', delCorreo[k].desc&&'texto'].filter(Boolean).join(' y ')}</span>
                        )}
                      </td>
                      <td style={{padding:'4px 8px',whiteSpace:'nowrap'}}>
                        {live
                          ? <span style={{color:S.muted}}>en tienda — fuera del CSV</span>
                          : zipMatch[k] && !genero.leido(k)
                            ? <span style={{color:S.muted}}>leyendo SALESPAPER…</span>
                            : <SelectorGenero clave={k} genero={genero} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {!finding&&findRows.some(([,v])=>!['ok','manual','live'].includes(v.estado))&&(
              <div style={{fontSize:9,color:S.muted,marginTop:6}}>Los que fallan se pueden arrastrar a mano como siempre.</div>
            )}
            <div style={{fontSize:9,color:S.muted,marginTop:6,lineHeight:1.6}}>
              Género: preseleccionado si el SALESPAPER trae uno que resuelve; si no, vacío. Vacío y «sin género» entran sin género; lo que el SALESPAPER traiga y no resuelva va a la cola.
            </div>
          </div>
        </div>
      )}
      {zipFiles.length>0&&<div style={{ maxHeight:80, overflowY:'auto', marginBottom:12, fontSize:9, color:S.muted, fontFamily:'monospace', display:'flex', flexWrap:'wrap', gap:4 }}>{zipFiles.map((f,i)=>{const k=rdKey(catnoFromFilename(f.name));const hit=invoice&&invoice[k];return <span key={i} style={{ background:hit?S.border:'#3a1a00', padding:'2px 8px', borderRadius:10, color:hit?S.text:'#ff8800' }}>{catnoFromFilename(f.name)}{hit?'':' ?'}</span>;})}</div>}
      {status==='idle'&&ready&&(
        <div style={{marginBottom:10}}>
          <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:10,flexWrap:'wrap'}}>
            <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap'}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(Math.max(0,parseFloat(e.target.value)||0))} min="0" max="500" style={{width:64,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:12,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
            <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap'}}>GBP→EUR</span>
            <input type="number" step="0.01" value={fx} onChange={e=>setFx(Math.max(0.01,parseFloat(e.target.value)||1))} style={{width:64,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:12,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
          </div>
          <div style={{fontSize:9,color:S.muted,marginBottom:10}}>→ e.g. £{sampleCost} × {fx} × {(1+margin/100).toFixed(2)} → €{(Math.ceil(sampleCost*fx*(1+margin/100))-0.01).toFixed(2)}</div>
          <Btn ch={`🚀 Process ${invCount} Invoiced Records → Upload to R2`} onClick={process} full />
        </div>
      )}
      {status==='processing'&&(
        <div style={{ padding:14, background:S.bg, borderRadius:2, border:`1px solid ${S.border}` }}>
          <div style={{ display:'flex', justifyContent:'space-between', marginBottom:6 }}><span style={{ fontSize:10, color:S.accent, fontWeight:700, letterSpacing:1 }}>PROCESSING…</span><span style={{ fontSize:10, color:S.muted }}>{progress.done} / {progress.total} · {pct}%</span></div>
          <div style={{ height:3, background:S.border, borderRadius:2, overflow:'hidden', marginBottom:8 }}><div style={{ height:'100%', background:S.accent, width:`${pct}%`, transition:'width 0.3s' }} /></div>
          {progress.current&&<div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>→ {progress.current}</div>}
        </div>
      )}
      {error&&<div style={{ marginTop:8, padding:10, background:'#1a0000', border:`1px solid ${S.danger}44`, borderRadius:2, fontSize:10, color:S.danger }}>{error}</div>}
      {status==='review'&&results.length>0&&(
        <div>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:12, flexWrap:'wrap', gap:8 }}>
            <div><span style={{ fontSize:11, color:S.accent, fontWeight:700 }}>✓ {results.length} records processed</span><span style={{ fontSize:9, color:S.muted, marginLeft:10 }}>{covered} covers · {withAudio} with audio{noZip>0?` · ${noZip} cover-less`:''}{errors>0?` · ${errors} errors`:''}{noPrice>0?` · ${noPrice} no price`:''}{liveRows.length>0?` · ${liveRows.length} ya en tienda`:''}</span></div>
            {results.length - liveRows.length > 0
              ? <Btn ch={`⬇ Download Shopify CSV (${results.length - liveRows.length})`} onClick={downloadCSV} />
              : <span style={{fontSize:9,color:S.muted,maxWidth:360,lineHeight:1.5}} title="El CSV solo crea productos nuevos">Sin CSV: los {liveRows.length} discos ya están en la tienda. Para ellos, Add stock y Completar media (abajo).</span>}
          </div>
          {liveHandles===null&&(
            <div style={{marginBottom:10,padding:'8px 12px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4,fontSize:10,color:S.muted}}>
              Comprobando cuáles ya existen en la tienda…
            </div>
          )}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="rd" />
          <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))', gap:8, maxHeight:500, overflowY:'auto', padding:4 }}>
            {results.map((r,i)=>(
              <div key={i} style={{ background:S.surf, border:`1px solid ${r._error?S.danger:r._coverUrl?S.border:'#ff8800'}`, borderRadius:3, overflow:'hidden' }}>
                <div style={{ position:'relative', paddingBottom:'100%', background:'#1a1a2e' }}>
                  {r._coverUrl?<img src={r._coverUrl} alt="" style={{ position:'absolute', inset:0, width:'100%', height:'100%', objectFit:'cover' }} onError={e=>e.target.style.display='none'} />:<div style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent:'center', fontSize:24 }}>💿</div>}
                  {r._error&&<div style={{ position:'absolute', top:4, right:4, background:S.danger, borderRadius:2, fontSize:7, color:'#fff', padding:'2px 5px', fontWeight:700 }}>ERR</div>}
                  {r._priceFlag&&<div style={{ position:'absolute', top:4, left:4, background:S.danger, borderRadius:2, fontSize:7, color:'#fff', padding:'2px 5px', fontWeight:700 }}>NO £</div>}
                  {r._tracks?.length>0&&<div style={{ position:'absolute', bottom:4, left:4, background:'rgba(0,0,0,0.75)', borderRadius:2, fontSize:8, color:S.accent, padding:'2px 6px' }}>▶ {r._tracks.length} tracks</div>}
                  {!r._coverUrl&&!r._error&&<div style={{ position:'absolute', top:4, right:4, background:'#ff8800', borderRadius:2, fontSize:7, color:'#080808', padding:'2px 5px', fontWeight:700 }}>NO IMG</div>}
                </div>
                <div style={{ padding:'8px 8px 6px' }}>
                  <div style={{ fontSize:9, color:S.muted, fontFamily:'monospace', marginBottom:2 }}>{r._catno}</div>
                  <div style={{ fontSize:10, fontWeight:700, color:S.text, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._title||r._catno}</div>
                  <div style={{ fontSize:9, color:S.muted, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r._artist}</div>
                  {r._error&&<div style={{ fontSize:8, color:S.danger, marginTop:4, lineHeight:1.4 }}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>
          <div style={{ marginTop:14, display:'flex', justifyContent:'flex-end' }}>{results.length - liveRows.length > 0
              ? <Btn ch={`⬇ Download Shopify CSV (${results.length - liveRows.length})`} onClick={downloadCSV} />
              : <span style={{fontSize:9,color:S.muted,maxWidth:360,lineHeight:1.5}} title="El CSV solo crea productos nuevos">Sin CSV: los {liveRows.length} discos ya están en la tienda. Para ellos, Add stock y Completar media (abajo).</span>}</div>
        </div>
      )}
    </div>
  );
}
// ── EDIT MODAL ─────────────────────────────────────────────────
const GENRE_OPTS=['Deep House','Tech House','Afro House','Chicago House','Soulful House','Acid House','Detroit House','Disco House'];
function EditModal({ record, onSave, onClose }) {
  const [f,setF]=useState({...record});
  const set=(k,v)=>setF(p=>({...p,[k]:v}));
  const inp=(label,key,type='text',opts=null)=>(
    <div style={{marginBottom:14}}>
      <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:5}}>{label}</div>
      {opts?<select value={f[key]||''} onChange={e=>set(key,e.target.value)} style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:12,fontFamily:'inherit',outline:'none'}}>{opts.map(o=><option key={o} value={o}>{o}</option>)}</select>
      :type==='textarea'?<textarea value={f[key]||''} onChange={e=>set(key,e.target.value)} rows={3} style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:12,fontFamily:'inherit',outline:'none',resize:'vertical',boxSizing:'border-box'}} />
      :<input type={type} value={f[key]||''} onChange={e=>set(key,type==='number'?parseFloat(e.target.value)||0:e.target.value)} style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />}
    </div>
  );
  return (
    <div onClick={onClose} style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.88)',display:'flex',alignItems:'center',justifyContent:'center',zIndex:2000,padding:20,backdropFilter:'blur(4px)'}}>
      <div onClick={e=>e.stopPropagation()} style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:4,width:'100%',maxWidth:580,maxHeight:'90vh',overflow:'auto'}}>
        <div style={{padding:'20px 24px 0',display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:20}}>
          <div style={{fontSize:11,fontWeight:800,letterSpacing:2,textTransform:'uppercase'}}>Edit Release</div>
          <button onClick={onClose} style={{background:'none',border:'none',color:S.muted,cursor:'pointer',fontSize:20}}>×</button>
        </div>
        <div style={{padding:'0 24px 24px'}}>
          <div style={{display:'flex',gap:14,marginBottom:20,alignItems:'flex-start'}}>
            <div style={{width:80,height:80,borderRadius:2,flexShrink:0,background:`linear-gradient(${f.g})`,backgroundImage:coverSrc(f.coverUrl)?`url(${coverSrc(f.coverUrl)})`:'none',backgroundSize:'cover',backgroundPosition:'center'}} />
            <div style={{flex:1}}><div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:5}}>Cover Image URL</div><input value={f.coverUrl||''} onChange={e=>set('coverUrl',e.target.value)} placeholder="https://…" style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:11,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} /></div>
          </div>
          <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'0 16px'}}>
            <div>{inp('Title','title')}</div><div>{inp('Artist','artist')}</div>
            <div>{inp('Label','label')}</div><div>{inp('Catalog #','catalog')}</div>
            <div>{inp('Genre','genre','text',GENRE_OPTS)}</div><div>{inp('Year','year','number')}</div>
            <div>{inp('Price (€)','price','number')}</div><div>{inp('Stock','stock','number')}</div>
          </div>
          {inp('Description','desc','textarea')}
          <div style={{marginBottom:20}}><div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:5}}>Audio Snippet URL</div><input value={f.audio||''} onChange={e=>set('audio',e.target.value)} placeholder="https://… .mp3 or .ogg" style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:11,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />{f.audio&&<AudioPlayer src={f.audio} />}</div>
          <div style={{marginBottom:20}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:8}}><div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase'}}>Tracklist</div><button onClick={()=>set('tracks',[...(f.tracks||[]),{t:'',d:''}])} style={{background:S.border,border:'none',color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1,textTransform:'uppercase',padding:'3px 10px',borderRadius:2}}>+ Track</button></div>
            {(f.tracks||[]).map((t,i)=>(
              <div key={i} style={{display:'flex',gap:8,marginBottom:6}}>
                <input value={t.t} onChange={e=>set('tracks',f.tracks.map((x,j)=>j===i?{...x,t:e.target.value}:x))} placeholder="Track title" style={{flex:1,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'6px 10px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                <input value={t.d} onChange={e=>set('tracks',f.tracks.map((x,j)=>j===i?{...x,d:e.target.value}:x))} placeholder="0:00" style={{width:60,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'6px 8px',fontSize:11,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
                <button onClick={()=>set('tracks',f.tracks.filter((_,j)=>j!==i))} style={{background:'none',border:'none',color:S.muted,cursor:'pointer',fontSize:14,padding:'0 4px'}}>×</button>
              </div>
            ))}
          </div>
          <div style={{display:'flex',gap:10,justifyContent:'flex-end'}}><Btn ch="Cancel" variant="ghost" onClick={onClose} /><Btn ch="Save Changes" onClick={()=>{onSave(f);onClose();}} /></div>
        </div>
      </div>
    </div>
  );
}

// ── KUDOS IMPORTER ─────────────────────────────────────────────
function KudosImporter() {
  const [pickingRows, setPickingRows] = useState([]);
  const [enrichment, setEnrichment]   = useState({});
  const [pickFile, setPickFile]       = useState(null);
  const [jsonFile, setJsonFile]       = useState(null);
  const [step2Ready, setStep2Ready]   = useState(false);
  const [scriptCopied, setScriptCopied] = useState(false);
  const [fx, setFx]         = useState(1.15);
  const [margin, setMargin] = useState(60);
  const [minRetail, setMinRetail] = useState(9.99);
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const pickRef = useRef(null);
  const jsonRef = useRef(null);

  function parseCSV(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    const rows=[]; let cur=[],field='',inQ=false,i=0; const len=text.length;
    while(i<len){const ch=text[i];if(inQ){if(ch==='"'){if(text[i+1]==='"'){field+='"';i+=2;continue;}inQ=false;i++;continue;}field+=ch;i++;continue;}if(ch==='"'){inQ=true;i++;continue;}if(ch===','){cur.push(field);field='';i++;continue;}if(ch==='\r'){i++;continue;}if(ch==='\n'){cur.push(field);rows.push(cur);cur=[];field='';i++;continue;}field+=ch;i++;}
    if(field.length>0||cur.length>0){cur.push(field);rows.push(cur);}
    return rows;
  }

  function decodeHtml(s){if(!s)return'';const t=document.createElement('textarea');t.innerHTML=s;return t.value;}

  function loadPicking(text, filename) {
    const rows = parseCSV(text);
    if (rows.length < 2) return;
    const h = rows[0].map(c=>c.trim().toUpperCase());
    const g = (names) => { for(const n of names){const i=h.indexOf(n);if(i>=0)return i;} return -1; };
    const ci = { sku:g(['SKU']), upc:g(['UPC']), format:g(['FORMAT']), title:g(['DESCRIPTION/TITLE','TITLE']), artist:g(['DESCRIPTION/ARTIST','ARTIST']), requested:g(['REQUESTED']), fulfilled:g(['FULFILLED']) };
    if (ci.sku < 0 || ci.upc < 0) { alert('Missing SKU/UPC columns'); return; }
    const parsed = [];
    for (let r=1;r<rows.length;r++) {
      const row=rows[r]; const sku=(row[ci.sku]||'').trim(); if(!sku) continue;
      parsed.push({ sku, upc:(row[ci.upc]||'').trim(), format:ci.format>=0?(row[ci.format]||'').trim():'', title:ci.title>=0?(row[ci.title]||'').trim():'', artist:ci.artist>=0?(row[ci.artist]||'').trim():'', requested:ci.requested>=0?parseInt(row[ci.requested])||0:1, fulfilled:ci.fulfilled>=0?parseInt(row[ci.fulfilled])||0:1, isBlack:/BLACK/i.test(row[ci.sku]||'') });
    }
    setPickingRows(parsed); setPickFile(filename); setStep2Ready(true);
    // Que discos del picking ya estan en la tienda (reposiciones).
    setLiveHandles(null);
    cargarEnTienda().then(setLiveHandles);
  }

  function loadEnrichment(text, filename) {
    try { setEnrichment(JSON.parse(text)); setJsonFile(filename); }
    catch(e) { alert('Invalid JSON: '+e.message); }
  }

  function generateScript() {
    const upcs = pickingRows.filter(r=>!r.isBlack&&r.fulfilled>0).map(r=>r.upc).filter(Boolean);
    return `(async()=>{const upcs=${JSON.stringify(upcs)};const results={};let done=0;for(const upc of upcs){done++;console.log(\`[\${done}/\${upcs.length}] \${upc}\`);try{const r=await fetch('/api/kudos_lookup.json?upc='+upc);const d=await r.json();if(d.results&&d.results[0])results[upc]=d.results[0];else console.warn('No result '+upc);}catch(e){console.error(e)}if(done<upcs.length)await new Promise(r=>setTimeout(r,300));}const blob=new Blob([JSON.stringify(results,null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='kudos-enrichment.json';document.body.appendChild(a);a.click();document.body.removeChild(a);URL.revokeObjectURL(url);console.log('Done! '+Object.keys(results).length+'/'+upcs.length);})();`;
  }

  function copyScript() {
    const script = generateScript();
    navigator.clipboard.writeText(script).then(()=>setScriptCopied(true)).catch(()=>{
      const ta=document.createElement('textarea');ta.value=script;document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);setScriptCopied(true);
    });
  }

  function getEnriched(r) {
    const e=enrichment[r.upc]; if(!e) return null;
    const fmt=e.formats?(e.formats[r.sku]||Object.values(e.formats)[0]):null;
    return {api:e,fmt};
  }

  // Una fila por disco del picking, con las claves comunes de los importers
  // (_catno, _title, _artist, _coverUrl, _tracks, 'Variant SKU', 'Variant
  // Inventory Qty', 'Body (HTML)'), para marcar los que ya estan en tienda. Las
  // etiquetas NO van aqui: resolver el genero apunta los desconocidos para la
  // cola, y esto se calcula en cada render; se ponen solo al exportar.
  const m=margin/100;
  function filaKudos(r) {
    const en=getEnriched(r); const api=en?en.api:null; const fmt=en?en.fmt:null;
    const artist=api?decodeHtml(api.main_artist):r.artist; const title=api?decodeHtml(api.title):r.title;
    // La API de Kudos devuelve los valores con entidades HTML. El sello ya se
    // decodificaba; el genero no, y por eso en el catalogo hay un tag literal
    // "Soul/R&amp;B" en cuatro discos. Los tres salen de la misma fuente y se
    // tratan igual.
    const label=api?decodeHtml(api.label):''; const genre=api?decodeHtml(api.genre):''; const subgenre=api?decodeHtml(api.subgenre):'';
    const handle=r.sku.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');
    const dealerGBP=fmt?parseFloat(fmt.dealer)||0:0; const dealerEUR=dealerGBP>0?dealerGBP*fx:0;
    const rawRetail=dealerEUR>0?dealerEUR*(1+m):0;
    const formatDisplay=fmt?fmt.display:r.format;
    const is2LP=/2[\s-]?(?:x\s*)?lp|double\s*lp|3[\s-]?lp|2xlp/i.test(title)||/2[\s-]?(?:x\s*)?lp|2xlp/i.test(formatDisplay);
    // Floor applies only to single 12" releases. 7" can legitimately retail below the
    // floor; 2LPs have higher dealer prices so the formula already lifts them past it.
    const isTwelveInch = !is2LP && /(?:^|[^0-9])12\s*[″'"]?|12\s*inch|^lp$/i.test(formatDisplay);
    const flooredRetail = rawRetail > 0
      ? (isTwelveInch ? Math.max(rawRetail, minRetail) : rawRetail)
      : 0;
    const retailP = flooredRetail > 0 ? (Math.ceil(flooredRetail) - 0.01).toFixed(2) : '';
    const costEUR=dealerEUR>0?dealerEUR.toFixed(2):'';
    const grams=gramosDesdeFormato(formatDisplay, title);   // regla comun (vinyl-weight.mjs)
    let bodyHtml='';
    let audioTracksJson = '';
    if(api){
      // Build tracklist for the helper: include duration in `d` field
      const tracksForHelper = api.tracks
        ? Object.values(api.tracks).sort((a,b)=>a.sequence-b.sequence).map(t=>({
            name: decodeHtml(t.title),
            d: t.duration || ''
          }))
        : [];
      // Build inline audio tracks JSON (separate from description, for the modal player)
      if(api.tracks){
        const audioArr = Object.values(api.tracks)
          .sort((a,b)=>a.sequence-b.sequence)
          .filter(t=>t.audio_clip)
          .map(t=>({ name: decodeHtml(t.title), url: t.audio_clip.replace(/\.ka$/,'.mp3') }));
        if(audioArr.length){
          audioTracksJson = '<script type="application/json" id="tracks">'+JSON.stringify(audioArr)+'<\/script>';
        }
      }
      // Year — try common API fields
      const releaseYear = api.release_date ? new Date(api.release_date).getFullYear()
                        : api.year ? parseInt(api.year)
                        : undefined;
      bodyHtml = buildDescriptionHtml({
        artist, title, label,
        year: releaseYear,
        tracks: tracksForHelper,
        // Las notas vienen de la misma API con entidades HTML que el resto.
        sourceNotes: decodeHtml(api.b2c_notes || api.b2b_notes || ''),
      }) + audioTracksJson;
    } else {
      bodyHtml = buildDescriptionHtml({ artist, title, label });
    }
    const imgUrl=api?(api.img_url||'').replace(/\.ki$/,'.jpg'):'';
    const tracksMedia = api&&api.tracks
      ? Object.values(api.tracks).sort((a,b)=>a.sequence-b.sequence).filter(t=>t.audio_clip)
          .map(t=>({ name: decodeHtml(t.title), d: t.duration || '', url: t.audio_clip.replace(/\.ka$/,'.mp3') }))
      : [];
    return {
      _r: r, _catno: r.sku, _title: title, _artist: artist, _label: label, _genero: [genre,subgenre].filter(Boolean).join(', '),
      _coverUrl: imgUrl, _tracks: tracksMedia, _handle: handle, _grams: grams, _retail: retailP, _cost: costEUR,
      _alreadyLive: estaEnTienda(liveHandles, r.sku),
      'Variant SKU': r.sku, 'Variant Inventory Qty': String(r.fulfilled), 'Body (HTML)': bodyHtml||'<p></p>',
    };
  }

  async function exportShopify() {
    // Sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    if (liveHandles===null) { alert('Todavía se está comprobando qué discos ya están en la tienda. Espera un momento y repite.'); return; }
    const cols=['Handle','Title','Body (HTML)','Vendor','Product Category','Type','Tags','Published','Option1 Name','Option1 Value','Option1 Linked To','Option2 Name','Option2 Value','Option2 Linked To','Option3 Name','Option3 Value','Option3 Linked To','Variant SKU','Variant Grams','Variant Inventory Tracker','Variant Inventory Qty','Variant Inventory Policy','Variant Fulfillment Service','Variant Price','Variant Compare At Price','Variant Requires Shipping','Variant Taxable','Variant Barcode','Image Src','Image Position','Image Alt Text','Gift Card','SEO Title','SEO Description','Variant Image','Variant Weight Unit','Variant Tax Code','Cost per item','Status'];
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = filas.filter(x => !x._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    const csvRows=[cols];
    kept.forEach(x=>{
      const r=x._r;
      // El genero y el subgenero de Kudos son dos campos de la misma API: se
      // juntan y se resuelven de una vez, para que "House" + "Deep House" no
      // escriba dos tags que dicen lo mismo.
      const tags=['vinyl','kudos'];if(x._label)tags.push('label:'+x._label);tags.push(...tagsDeGenero(x._genero, { sku: r.sku, title: x._title }).tags);
      const imgUrl=x._coverUrl, title=x._title, artist=x._artist;
      csvRows.push([x._handle,title+' - '+artist,x['Body (HTML)'],artist,'Media > Music & Sound Recordings > Vinyl','',tags.join(', '),'TRUE','Title','Default Title','','','','','','','',r.sku,x._grams,'shopify',String(r.fulfilled),'continue','manual',x._retail,'','TRUE','TRUE',r.upc,imgUrl,imgUrl?'1':'',imgUrl?title+' - '+artist:'','FALSE','','','','g','',x._cost,'active']);
    });
    // El picking ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'kudos', filas: kept }))) return;
    const ent = await withEntityColumnsArray(cols, csvRows.slice(1));
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const csv=[ent.cols, ...ent.rows].map(row=>row.map(cell=>{const s=String(cell==null?'':cell);return s.includes(',')||s.includes('"')||s.includes('\n')?'"'+s.replace(/"/g,'""')+'"':s;}).join(',')).join('\n');
        await descargarCsvDeImporter(csv, 'shopify-kudos-'+new Date().toISOString().slice(0,10)+'.csv', 'kudos', { bom:true, tipo:'text/csv;charset=utf-8' });
    autoRecomputeEntities('Kudos');
  }

  const importable  = pickingRows.filter(r=>!r.isBlack&&r.fulfilled>0);
  const filas = useMemo(() => importable.map(filaKudos), [pickingRows, enrichment, fx, margin, minRetail, liveHandles]);   // eslint-disable-line react-hooks/exhaustive-deps
  const enTienda = filas.filter(x => x._alreadyLive).length;
  // El numero va en el nombre del fichero: "K235566 Picking Summary.csv".
  const documento = { tipo: 'factura', etiqueta: 'picking', placeholder: 'KUDOS-K…',
    numero: claveDocumento('KUDOS', (pickFile || '').match(/\b(K\d{5,})\b/i)?.[1] || '') };
  const excluded    = pickingRows.filter(r=>r.isBlack).length;
  const unfulfilled = pickingRows.filter(r=>!r.isBlack&&r.fulfilled<=0).length;
  const enrichedCount = importable.filter(r=>getEnriched(r)).length;

  const baseStep = { borderRadius:6, padding:'18px 14px', textAlign:'center', transition:'all 0.2s', flex:1, minWidth:160 };
  const stepDone = { ...baseStep, border:`2px solid ${S.accent}`, background:'rgba(200,255,0,0.03)', cursor:'pointer' };
  const stepIdle = { ...baseStep, border:`2px dashed ${S.border}`, background:S.bg, cursor:'pointer' };
  const stepOff  = { ...baseStep, border:`2px dashed ${S.border}`, background:S.bg, cursor:'not-allowed', opacity:0.4 };

  return (
    <div>
      <p style={{fontSize:10,color:S.muted,margin:'0 0 16px',lineHeight:1.6}}>
        3-step: upload Kudos picking CSV → run enrichment script on b2b.kudosdistribution.co.uk → upload JSON → export Shopify CSV.
      </p>

      <div style={{display:'flex',gap:10,marginBottom:16,flexWrap:'wrap'}}>
        {/* Step 1 */}
        <div style={pickFile?stepDone:stepIdle} onClick={()=>pickRef.current.click()}>
          <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:6}}>Step 1</div>
          <div style={{fontSize:22,marginBottom:6}}>📋</div>
          <div style={{fontSize:11,fontWeight:700,color:pickFile?S.accent:S.text,marginBottom:4}}>Picking Summary CSV</div>
          <div style={{fontSize:9,color:S.muted}}>{pickFile||'K######_Picking_Summary.csv'}</div>
          <input ref={pickRef} type="file" accept=".csv" style={{display:'none'}} onChange={e=>{const f=e.target.files[0];if(!f)return;const rd=new FileReader();rd.onload=()=>loadPicking(rd.result,f.name);rd.readAsText(f,'UTF-8');e.target.value='';}} />
        </div>

        {/* Step 2 */}
        <div style={scriptCopied?stepDone:(step2Ready?stepIdle:stepOff)}>
          <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:6}}>Step 2</div>
          <div style={{fontSize:22,marginBottom:6}}>💻</div>
          <div style={{fontSize:11,fontWeight:700,color:S.text,marginBottom:4}}>Run Enrichment Script</div>
          <div style={{fontSize:9,color:S.muted,marginBottom:10}}>Paste in Kudos B2B console</div>
          <button disabled={!step2Ready} onClick={e=>{e.stopPropagation();copyScript();}} style={{background:scriptCopied?S.accent:S.border,border:'none',color:scriptCopied?'#080808':S.muted,cursor:step2Ready?'pointer':'not-allowed',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {scriptCopied?'✓ Copied!':'Copy Script'}
          </button>
        </div>

        {/* Step 3 */}
        <div style={jsonFile?stepDone:(step2Ready?stepIdle:stepOff)} onClick={()=>step2Ready&&jsonRef.current.click()}>
          <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:6}}>Step 3</div>
          <div style={{fontSize:22,marginBottom:6}}>📤</div>
          <div style={{fontSize:11,fontWeight:700,color:jsonFile?S.accent:S.text,marginBottom:4}}>Upload Enrichment JSON</div>
          <div style={{fontSize:9,color:S.muted}}>{jsonFile||'kudos-enrichment.json'}</div>
          <input ref={jsonRef} type="file" accept=".json" style={{display:'none'}} onChange={e=>{const f=e.target.files[0];if(!f)return;const rd=new FileReader();rd.onload=()=>loadEnrichment(rd.result,f.name);rd.readAsText(f,'UTF-8');e.target.value='';}} />
        </div>
      </div>

      {/* Controls */}
      {pickFile && (
        <div style={{display:'flex',gap:14,alignItems:'center',flexWrap:'wrap',padding:'12px 16px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4,marginBottom:10}}>
          {[['GBP→EUR',fx,setFx,0.01],['Margin %',margin,setMargin,1],['12" floor €',minRetail,setMinRetail,0.5]].map(([label,val,setter,step])=>(
            <div key={label} style={{display:'flex',alignItems:'center',gap:6}}>
              <span style={{fontSize:10,color:S.muted,whiteSpace:'nowrap'}}>{label}</span>
              <input type="number" value={val} step={step} onChange={e=>setter(parseFloat(e.target.value)||val)} style={{width:72,padding:'5px 8px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,color:S.text,fontFamily:'monospace',fontSize:12,textAlign:'center',outline:'none'}} />
            </div>
          ))}
          <div style={{flex:1}} />
          {filas.length>0&&enTienda===filas.length
            ? <span style={{fontSize:9,color:S.muted,maxWidth:300,lineHeight:1.5}}>Sin CSV: los {enTienda} discos ya están en la tienda. Add stock y Completar media (abajo).</span>
            : <Btn ch={`⬇ Export Shopify CSV (${filas.length-enTienda})`} onClick={exportShopify} disabled={importable.length===0||liveHandles===null} />}
        </div>
      )}

      {/* Stats */}
      {pickFile && (
        <div style={{display:'flex',gap:16,flexWrap:'wrap',padding:'8px 14px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4,marginBottom:12,fontSize:10,fontFamily:'monospace'}}>
          <span>Total: <b style={{color:S.text}}>{pickingRows.length}</b></span>
          <span>Import: <b style={{color:S.accent}}>{importable.length}</b></span>
          <span>2000Black: <b style={{color:S.danger}}>{excluded}</b></span>
          <span>Unfulfilled: <b style={{color:'#ff8800'}}>{unfulfilled}</b></span>
          <span>Enriched: <b style={{color:S.accent}}>{enrichedCount}/{importable.length}</b></span>
          <span>Ya en tienda: <b style={{color:enTienda>0?'#ff8800':S.muted}}>{liveHandles===null?'…':enTienda}</b>{enTienda>0?' (fuera del CSV)':''}</span>
        </div>
      )}
      {pickFile && <EnTiendaBloque results={filas} live={liveHandles} documento={documento} source="kudos" />}

      {/* Table */}
      {pickingRows.length > 0 && (
        <div style={{overflowX:'auto',border:`1px solid ${S.border}`,borderRadius:4}}>
          <table style={{width:'100%',borderCollapse:'collapse',fontSize:12}}>
            <thead>
              <tr>{['','SKU','Artist','Title','Label','Fmt','Qty','Dealer €','Retail €','Tracks','Status'].map(h=>(
                <th key={h} style={{textAlign:'left',padding:'8px 10px',fontSize:9,textTransform:'uppercase',letterSpacing:0.5,color:S.muted,borderBottom:`1px solid ${S.border}`,whiteSpace:'nowrap',background:S.surf}}>{h}</th>
              ))}</tr>
            </thead>
            <tbody>
              {pickingRows.map((r,i)=>{
                const en=getEnriched(r); const api=en?en.api:null; const fmt=en?en.fmt:null;
                const artist=api?(api.main_artist||r.artist):r.artist;
                const title=api?(api.title||r.title):r.title;
                const label=api?api.label:'';
                const dealerGBP=fmt?parseFloat(fmt.dealer)||0:0;
                const dealerEUR=dealerGBP>0?(dealerGBP*fx).toFixed(2):'—';
                const rawR=dealerGBP>0?dealerGBP*fx*(1+margin/100):0;
                const retail=rawR>0?'€'+(Math.ceil(rawR)-0.01).toFixed(2):'—';
                const trackCount=api&&api.tracks?Object.keys(api.tracks).length:0;
                const imgUrl=api?(api.img_url||'').replace(/\.ki$/,'.jpg'):'';
                const opacity=r.isBlack||r.fulfilled<=0?0.35:1;
                let statusEl;
                if(r.isBlack) statusEl=<span style={{fontSize:9,padding:'2px 6px',borderRadius:2,background:'#2a1a1a',color:S.danger}}>2000Black</span>;
                else if(r.fulfilled<=0) statusEl=<span style={{fontSize:9,padding:'2px 6px',borderRadius:2,background:'#2a2218',color:'#e8c840'}}>Unfulfilled</span>;
                else if(api) statusEl=<span style={{fontSize:9,padding:'2px 6px',borderRadius:2,background:'#1a2a1e',color:'#3ecf7a'}}>Enriched</span>;
                else statusEl=<span style={{fontSize:9,padding:'2px 6px',borderRadius:2,background:S.border,color:S.muted}}>Pending</span>;
                return (
                  <tr key={i} style={{opacity,borderBottom:`1px solid ${S.border}`}}>
                    <td style={{padding:'4px 8px',width:44}}>
                      {imgUrl?<img src={imgUrl} alt="" style={{width:36,height:36,objectFit:'cover',borderRadius:3,display:'block'}} onError={e=>e.target.style.display='none'} />:<div style={{width:36,height:36,borderRadius:3,background:S.border,display:'flex',alignItems:'center',justifyContent:'center',fontSize:14}}>🎵</div>}
                    </td>
                    <td style={{padding:'4px 10px',fontFamily:'monospace',fontSize:10,color:S.muted}}>{r.sku}</td>
                    <td style={{padding:'4px 10px',maxWidth:160,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',fontWeight:600,color:S.text}}>{artist}</td>
                    <td style={{padding:'4px 10px',maxWidth:180,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',color:S.muted}}>{title}</td>
                    <td style={{padding:'4px 10px',fontSize:10,color:'#e8c840',maxWidth:100,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{label}</td>
                    <td style={{padding:'4px 10px',fontSize:10,color:S.muted}}>{fmt?fmt.display:r.format}</td>
                    <td style={{padding:'4px 10px',fontFamily:'monospace',fontSize:11,color:r.fulfilled>0?'#3ecf7a':S.danger}}>{r.fulfilled}/{r.requested}</td>
                    <td style={{padding:'4px 10px',fontFamily:'monospace',fontSize:11,color:S.muted}}>{dealerEUR!=='—'?'€'+dealerEUR:dealerEUR}</td>
                    <td style={{padding:'4px 10px',fontFamily:'monospace',fontSize:11,color:S.accent}}>{retail}</td>
                    <td style={{padding:'4px 10px',fontSize:10,color:S.muted}}>{trackCount>0?trackCount+' tracks':''}</td>
                    <td style={{padding:'4px 10px'}}>{statusEl}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ── DBH IMPORTER ───────────────────────────────────────────────
function DBHImporter() {
  const [csvFile, setCsvFile]   = useState(null);
  const [zipFiles, setZipFiles] = useState([]);
  const [csvRows, setCsvRows]   = useState([]);
  const [status, setStatus]     = useState('idle');
  const [progress, setProgress] = useState({ done:0, total:0, current:'' });
  const [results, setResults]   = useState([]);
  const [error, setError]       = useState('');
  const [margin, setMargin]     = useState(60);
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const [bandejaAviso, setBandejaAviso] = useState('');
  const csvRef = useRef(null);
  const zipRef = useRef(null);

  function parseDBHCsv(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    // Parse CSV with semicolon delimiter, handling quoted multiline fields
    const rows = []; let cur = [], field = '', inQ = false, i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"' && text[i+1] === '"') { field += '"'; i += 2; continue; }
        if (ch === '"') { inQ = false; i++; continue; }
        field += ch; i++; continue;
      }
      if (ch === '"') { inQ = true; i++; continue; }
      if (ch === ';') { cur.push(field); field = ''; i++; continue; }
      if (ch === '\r') { i++; continue; }
      if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; i++; continue; }
      field += ch; i++;
    }
    if (field || cur.length) { cur.push(field); rows.push(cur); }
    if (rows.length < 2) return [];
    const headers = rows[0].map(h => h.trim());
    return rows.slice(1).map(vals => {
      const obj = {};
      headers.forEach((h, i) => obj[h] = (vals[i] || '').trim());
      return obj;
    }).filter(r => r['Catalog']);
  }

  function decodeHtml(s) {
    if (!s) return '';
    return s.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&rsquo;/g,"'").replace(/&lsquo;/g,"'").replace(/&ndash;/g,'–').replace(/&mdash;/g,'—').replace(/&hellip;/g,'…').replace(/&nbsp;/g,' ').replace(/&ldquo;/g,'"').replace(/&rdquo;/g,'"').replace(/&bdquo;/g,'„').replace(/&euro;/g,'€');
  }

  /**
   * Normaliza los nombres de DBH a la forma que el modulo conoce. Ya NO
   * inventa: antes, un disco sin genero —o con un genero cualquiera que
   * llevara la palabra "house"— se etiquetaba "Deep House" por defecto, y por
   * eso DBH no tenia nunca valores desconocidos: el 100% resuelto era un
   * artefacto. Lo que no reconozca sale tal cual y acaba en la cola.
   */
  function catnoFromZip(name) {
    return name.replace(/\.zip$/i,'').replace(/\s*\(\d+\)\s*$/,'').trim().toUpperCase();
  }

  const loadCsv = (file) => {
    const rd = new FileReader();
    rd.onload = () => {
      const rows = parseDBHCsv(rd.result);
      setCsvRows(rows);
      setCsvFile(file.name);
    };
    rd.readAsText(file, 'UTF-8');
  };

  const assignZips = (files) => {
    const zips = [...files].filter(f => /\.zip$/i.test(f.name));
    setZipFiles(prev => {
      const existing = new Set(prev.map(f=>f.name));
      return [...prev, ...zips.filter(f=>!existing.has(f.name))];
    });
  };

  const process = async () => {
    if (!csvRows.length) return;
    setError(''); setStatus('processing'); setResults([]);

    try {
      setProgress({ done:0, total:0, current:'Comprobando la tienda…' });
      setLiveHandles(null);
      const vivos = await cargarEnTienda();
      setLiveHandles(vivos);
      const JSZip = await loadJSZip();
      const total = csvRows.length;
      const processed = [];

      // Build zip map by catalog number
      const zipMap = {};
      zipFiles.forEach(f => { zipMap[catnoFromZip(f.name)] = f; });
      // Lo que se pidio desde la bandeja de escucha (disco ya disponible): su
      // audio y portada salen de alli si no hay ZIP, y el disco pasa a cargado.
      setProgress({ done:0, total:0, current:'Mirando la bandeja de escucha…' });
      const bandeja = await pedidosDeBandeja(csvRows.filter(r => parseInt(r['QTY Shipped'] || 0) > 0).map(r => String(r['Catalog'] || '').toUpperCase().trim()));
      setBandejaAviso(bandeja.aviso);
      const enTiendaDeBandeja = [];

      for (let i = 0; i < csvRows.length; i++) {
        const row = csvRows[i];
        const qtyShipped = parseInt(row['QTY Shipped'] || 0);
        if (qtyShipped === 0) { setProgress({ done:i+1, total, current:'' }); continue; } // skip presale
        const isPresale = false;
        const catno   = row['Catalog'].toUpperCase().trim();
        const title   = decodeHtml(row['Title'] || '');
        const artist  = decodeHtml(row['Artist'] || '');
        const label   = decodeHtml(row['Label'] || '');
        // Tal cual (DBH, 2026-11-03): sin mapGenre, que hacia "Techno - Acid" → "Acid House".
        const genre   = decodeHtml(row['Genre'] || '').trim();
        const year    = row['Release Date'] ? new Date(row['Release Date']).getFullYear() : '';
        const ppu     = parseFloat(row['PPU'] || 0);
        const rawPrice = ppu * (1 + margin / 100);
        const price   = (Math.ceil(rawPrice) - 0.01).toFixed(2);
        const format  = row['Format'] || '';
        const grams   = gramosDesdeFormato(format, title);   // regla comun (vinyl-weight.mjs)
        const tags    = row['Tags'] || '';
        const desc    = decodeHtml(row['Description'] || '');
        const handle  = catno.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');

        setProgress({ done:i, total, current:`${catno} — processing…` });

        let coverUrl = '';
        let tracks   = [];
        let itemError = '';

        // Try to find matching ZIP
        const zipFile = zipMap[catno] || zipFiles.find(f => {
          const zcat = catnoFromZip(f.name);
          return zcat.includes(catno) || catno.includes(zcat);
        });

        // Sanitize catno for use in URLs/R2 keys: replace any char that's not
        // alphanumeric/dash/underscore with '-'. Keeps SKU/handle untouched.
        const safeKey = catno.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g,'-').replace(/^-|-$/g,'');

        if (zipFile) {
          try {
            setProgress({ done:i, total, current:`${catno} — extracting ZIP…` });
            const zip   = await JSZip.loadAsync(zipFile);
            const files = Object.values(zip.files).filter(f=>!f.dir);

            // Cover image
            const imgFiles  = files.filter(f=>/\.(jpg|jpeg|png)$/i.test(f.name));
            const coverFile = imgFiles.find(f=>/front|cover|artwork/i.test(f.name.toLowerCase())) || imgFiles[0];
            if (coverFile) {
              setProgress({ done:i, total, current:`${catno} — uploading cover…` });
              const blob = await coverFile.async('blob');
              const ext  = coverFile.name.split('.').pop().toLowerCase();
              coverUrl = await uploadToR2(blob, `covers/${safeKey}.${ext}`, ext==='png'?'image/png':'image/jpeg');
            }

            // Audio
            const audioFiles = files.filter(f=>/\.(mp3|wav|flac|aac|ogg)$/i.test(f.name)).sort((a,b)=>a.name.localeCompare(b.name));
            for (const af of audioFiles) {
              const filename = af.name.split('/').pop();
              const safeFilename = filename.replace(/[^A-Za-z0-9._-]+/g, '-');
              setProgress({ done:i, total, current:`${catno} — uploading ${filename}…` });
              const blob = await af.async('blob');
              const url  = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              tracks.push({ name: filename.replace(/\.[^.]+$/,''), url });
            }
          } catch(e) { itemError = e.message; }
        }
        const deBandeja = bandeja.mapa.get(rdKey(catno));
        const yaEnTienda = estaEnTienda(vivos, catno);
        if (deBandeja && yaEnTienda) enTiendaDeBandeja.push({ clave: deBandeja.clave, como: vivos.skuReal?.get(rdKey(catno)) || catno });
        else if (deBandeja && !zipFile) {
          try {
            setProgress({ done:i, total, current:`${catno} — copiando audio de la bandeja…` });
            const r = await fetchAdmin(`${WORKER_URL}?action=listen-promote`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clave: deBandeja.clave, safeKey, handle }),
            });
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
            tracks = d.tracks || [];
            coverUrl = d.coverUrl || '';
          } catch (e) { itemError = `bandeja de escucha: ${e.message}`; }
        }

        // Build description HTML using shared helper
        const descHtml  = buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}<\/script>` : '';

        const shopifyTags = ['vinyl','source:dbh', label?tagSello(label):'', ...tagsDeGenero(genre, { sku: catno, title, libre: true }).tags, String(year), tags?tags:''].filter(Boolean).join(', ');

        processed.push({
          _catno: catno, _title: title, _artist: artist,
          _coverUrl: coverUrl, _tracks: tracks, _error: itemError,
          _isPresale: isPresale, _zipFound: !!zipFile || (!!deBandeja && !yaEnTienda && tracks.length > 0), _alreadyLive: yaEnTienda,
          _bandeja: deBandeja ? deBandeja.clave : '',
          'Handle': handle,
          'Title': title || catno,
          'Body (HTML)': `${descHtml}${audioHtml}`,
          'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl',
          'Type': '',
          'Tags': shopifyTags,
          'Published': 'TRUE',
          'Option1 Name':'Title','Option1 Value':'Default Title','Option1 Linked To':'',
          'Option2 Name':'','Option2 Value':'','Option2 Linked To':'',
          'Option3 Name':'','Option3 Value':'','Option3 Linked To':'',
          'Variant SKU': catno,
          'Variant Grams': grams,
          'Variant Inventory Tracker': 'shopify',
          // Lo que llega en ESTE envio. "QTY Ordered" daba de alta, en un envio
          // parcial, unidades que no habian llegado.
          'Variant Inventory Qty': String(qtyShipped),
          'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual',
          'Variant Price': price,
          'Variant Compare At Price': '',
          'Variant Requires Shipping': 'TRUE',
          'Variant Taxable': 'TRUE',
          'Unit Price Total Measure':'','Unit Price Total Measure Unit':'',
          'Unit Price Base Measure':'','Unit Price Base Measure Unit':'',
          'Variant Barcode': '',
          'Image Src': coverUrl,
          'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE','SEO Title':'','SEO Description':'',
          'Variant Image':'','Variant Weight Unit':'kg',
          'Variant Tax Code':'','Cost per item': ppu ? ppu.toFixed(2) : '','Status':'active',
        });

        setProgress({ done:i+1, total, current:'' });
      }

      // Lo pedido que ya estaba en la tienda: no se copia nada (va por Add stock),
      // pero sale de "Para pedir" como cargado.
      for (const x of enTiendaDeBandeja) {
        try {
          const r = await fetchAdmin(`${WORKER_URL}?action=listen-decide`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clave: x.clave, decision: 'cargado', en_tienda: x.como }),
          });
          if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
        } catch (e) { setBandejaAviso(a => `${a ? a + ' · ' : ''}${x.clave} ya en tienda, pero no se pudo marcar cargado en la bandeja (${e.message})`); }
      }
      setResults(processed);
      autoRecomputeEntities('DBH');
      setStatus('review');
    } catch(e) {
      setError(e.message);
      setStatus('idle');
    }
  };

  // El numero del pedido va en el nombre: "DBH-Music_Order_89005-2026-09-17.csv".
  const documento = { tipo: 'factura', etiqueta: 'pedido', placeholder: 'DBH-…',
    numero: claveDocumento('DBH', (csvFile || '').match(/Order_(\d+)/i)?.[1] || '') };

  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = results.filter(r => !r._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // El documento ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'dbh', filas: kept }))) return;
    const CSV_KEYS = rows.length ? Object.keys(rows[0]).filter(k=>!k.startsWith('_')) : [];
    const lines = [CSV_KEYS.join(','), ...rows.map(row=>CSV_KEYS.map(h=>`"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))];
        await descargarCsvDeImporter(lines.join('\n'), 'dbh_shopify_import.csv', 'dbh');
  };

  const pct       = progress.total ? Math.round((progress.done/progress.total)*100) : 0;
  const covered   = results.filter(r=>r._coverUrl).length;
  const withAudio = results.filter(r=>r._tracks?.length>0).length;
  const presales  = csvRows.filter(r=>parseInt(r['QTY Shipped']||0)===0).length;
  const noZip     = results.filter(r=>!r._zipFound).length;
  const errors    = results.filter(r=>r._error).length;

  return (
    <div>
      <p style={{fontSize:10,color:S.muted,margin:'0 0 14px',lineHeight:1.6}}>
        Upload your DBH order CSV + ZIP files. Description and price come from the CSV. ZIPs provide cover art and audio snippets.
      </p>

      {/* Drop zone */}
      <div
        onDragOver={e=>e.preventDefault()}
        onDrop={e=>{e.preventDefault();const files=[...e.dataTransfer.files];const csv=files.find(f=>/\.csv$/i.test(f.name));if(csv)loadCsv(csv);assignZips(files);}}
        style={{border:`2px dashed ${(csvFile||zipFiles.length)?S.accent:S.border}`,borderRadius:3,padding:'20px',textAlign:'center',marginBottom:14,transition:'border 0.15s'}}
      >
        <div style={{fontSize:28,marginBottom:6}}>🏠</div>
        <div style={{fontSize:11,color:(csvFile||zipFiles.length)?S.accent:S.muted,fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:10}}>
          Drag DBH order CSV + ZIPs here
        </div>
        <div style={{display:'flex',gap:8,justifyContent:'center'}}>
          <input ref={csvRef} type="file" accept=".csv" style={{display:'none'}} onChange={e=>{if(e.target.files[0])loadCsv(e.target.files[0]);e.target.value='';}} />
          <input ref={zipRef} type="file" accept=".zip" multiple style={{display:'none'}} onChange={e=>{assignZips(e.target.files);e.target.value='';}} />
          <button onClick={()=>csvRef.current.click()} style={{background:csvFile?S.accent:S.border,border:'none',color:csvFile?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {csvFile?`✓ ${csvFile}`:'+ Order CSV'}
          </button>
          <button onClick={()=>zipRef.current.click()} style={{background:zipFiles.length?S.accent:S.border,border:'none',color:zipFiles.length?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}
          </button>
          {zipFiles.length>0&&<button onClick={()=>setZipFiles([])} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'6px 10px',borderRadius:2,fontFamily:'inherit'}}>Clear</button>}
        </div>
      </div>

      {/* CSV preview */}
      {csvRows.length>0&&status==='idle'&&(
        <div style={{marginBottom:12,fontSize:10,color:S.muted,display:'flex',gap:16,flexWrap:'wrap',padding:'8px 14px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4}}>
          <span>Releases: <b style={{color:S.text}}>{csvRows.length}</b></span>
          <span>ZIPs matched: <b style={{color:S.accent}}>{csvRows.filter(r=>zipFiles.some(f=>catnoFromZip(f.name).includes(r['Catalog'].toUpperCase())||r['Catalog'].toUpperCase().includes(catnoFromZip(f.name)))).length}/{csvRows.length}</b></span>
          <span>Presale (QTY=0): <b style={{color:'#ff8800'}}>{csvRows.filter(r=>parseInt(r['QTY Shipped']||0)===0).length}</b></span>
        </div>
      )}

      {/* Margin + process */}
      {csvRows.length>0&&status==='idle'&&(
        <div style={{display:'flex',gap:12,alignItems:'center',marginBottom:12,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:10,color:S.muted}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(parseFloat(e.target.value)||60)} style={{width:70,padding:'5px 8px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,color:S.text,fontFamily:'monospace',fontSize:12,textAlign:'center',outline:'none'}} />
          </div>
          <span style={{fontSize:9,color:S.muted}}>e.g. €8.80 × {(1+margin/100).toFixed(2)} = €{(8.80*(1+margin/100)).toFixed(2)} → €{(Math.ceil(8.80*(1+margin/100))-0.01).toFixed(2)}</span>
          <div style={{flex:1}}/>
          <Btn ch={`🚀 Process ${csvRows.length} releases`} onClick={process} full />
        </div>
      )}

      {/* Progress */}
      {status==='processing'&&(
        <div style={{padding:14,background:S.bg,borderRadius:2,border:`1px solid ${S.border}`,marginBottom:12}}>
          <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
            <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>PROCESSING…</span>
            <span style={{fontSize:10,color:S.muted}}>{progress.done} / {progress.total} · {pct}%</span>
          </div>
          <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden',marginBottom:8}}>
            <div style={{height:'100%',background:S.accent,width:`${pct}%`,transition:'width 0.3s'}} />
          </div>
          {progress.current&&<div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>→ {progress.current}</div>}
        </div>
      )}

      {error&&<div style={{marginBottom:12,padding:10,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger}}>{error}</div>}

      {/* Results */}
      {status==='review'&&results.length>0&&(
        <div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,flexWrap:'wrap',gap:8}}>
            <div>
              <span style={{fontSize:11,color:S.accent,fontWeight:700}}>✓ {results.length} releases</span>
              <span style={{fontSize:9,color:S.muted,marginLeft:10}}>
                {covered} covers · {withAudio} audio
                {presales>0?` · ${presales} presale`:''}
                {noZip>0?` · ${noZip} no ZIP`:''}
                {errors>0?` · ${errors} errors`:''}
              </span>
            </div>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>

          {liveHandles===null&&<div style={{marginBottom:10,fontSize:10,color:S.muted}}>Comprobando cuáles ya existen en la tienda…</div>}
          {(bandejaAviso || results.some(r => r._bandeja)) && (
            <div style={{marginBottom:10,padding:'8px 12px',border:`1px solid ${bandejaAviso?'#ff880055':S.border}`,borderRadius:4,fontSize:10,color:bandejaAviso?'#ff8800':S.muted}}>
              {results.some(r => r._bandeja) && <>🎧 Pedidos desde la bandeja de escucha: {results.filter(r => r._bandeja && !r._alreadyLive && r._tracks?.length).length} con su audio y portada (pasan a Cargados)
                {results.some(r => r._bandeja && r._alreadyLive) && <>, {results.filter(r => r._bandeja && r._alreadyLive).length} ya en tienda (Add stock)</>}. </>}
              {bandejaAviso}
            </div>
          )}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="dbh" />
          <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))',gap:8,maxHeight:500,overflowY:'auto',padding:4}}>
            {results.map((r,i)=>(
              <div key={i} style={{background:S.surf,border:`1px solid ${r._error?S.danger:r._coverUrl?S.border:'#ff8800'}`,borderRadius:3,overflow:'hidden'}}>
                <div style={{position:'relative',paddingBottom:'100%',background:'#1a1a2e'}}>
                  {r._coverUrl
                    ?<img src={r._coverUrl} alt="" style={{position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'cover'}} onError={e=>e.target.style.display='none'} />
                    :<div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',fontSize:24}}>🎵</div>
                  }
                  {r._tracks?.length>0&&<div style={{position:'absolute',bottom:4,left:4,background:'rgba(0,0,0,0.75)',borderRadius:2,fontSize:8,color:S.accent,padding:'2px 6px'}}>▶ {r._tracks.length}</div>}
                  {r._isPresale&&<div style={{position:'absolute',top:4,left:4,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>PRESALE</div>}
                  {r._error&&<div style={{position:'absolute',top:4,right:4,background:S.danger,borderRadius:2,fontSize:7,color:'#fff',padding:'2px 5px',fontWeight:700}}>ERR</div>}
                  {!r._coverUrl&&!r._error&&<div style={{position:'absolute',top:4,right:4,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>{r._zipFound?'NO IMG':'NO ZIP'}</div>}
                </div>
                <div style={{padding:'8px 8px 6px'}}>
                  <div style={{fontSize:9,color:S.muted,fontFamily:'monospace',marginBottom:2}}>{r._catno}</div>
                  <div style={{fontSize:10,fontWeight:700,color:S.text,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._title||r._catno}</div>
                  <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._artist}</div>
                  <div style={{fontSize:10,color:S.accent,marginTop:3,fontWeight:700}}>€{r['Variant Price']}</div>
                  {r._error&&<div style={{fontSize:8,color:S.danger,marginTop:4,lineHeight:1.4}}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>

          <div style={{marginTop:14,display:'flex',justifyContent:'flex-end'}}>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
        </div>
      )}
    </div>
  );
}

// Pide al Worker las fichas de mothertonguerecords.com para una lista de
// catnos (?action=mt-enrich). El navegador no puede hacerlo por su cuenta: esa
// web no manda cabeceras CORS, ni en las paginas ni en su Store API.
//
// Se trocea en tandas por dos motivos: el endpoint acepta 10 catnos por llamada
// (por el limite de subpeticiones de un Worker) y detras hay el WordPress de un
// distribuidor pequeno, no una API pensada para aguantar carga.
const MT_ENRICH_LOTE = 8;
const MT_ENRICH_PAUSA_MS = 400;
async function pedirFichasMT(catnos, onProgreso) {
  const lista = [...new Set(catnos.map(c => String(c || '').trim()).filter(Boolean))];
  const releases = [];
  const errores = [];
  for (let i = 0; i < lista.length; i += MT_ENRICH_LOTE) {
    const lote = lista.slice(i, i + MT_ENRICH_LOTE);
    onProgreso?.(i, lista.length);
    const r = await fetchAdmin(
      `${WORKER_URL}?action=mt-enrich&catnos=${encodeURIComponent(lote.join(','))}`);
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error(`mt-enrich ${r.status}: ${t.slice(0, 200)}`);
    }
    const d = await r.json();
    releases.push(...(d.releases || []));
    errores.push(...(d.errors || []));
    onProgreso?.(Math.min(i + lote.length, lista.length), lista.length);
    if (i + MT_ENRICH_LOTE < lista.length) {
      await new Promise(res => setTimeout(res, MT_ENRICH_PAUSA_MS));
    }
  }
  return { releases, errores };
}

// Mezcla dos fuentes de metadatos dejando ganar a la segunda, pero solo en los
// campos que traiga con valor: un listener al que le falte el sello no debe
// borrar el que ya trajo la ficha web.
function conValor(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    if (Array.isArray(v) && !v.length) continue;
    out[k] = v;
  }
  return out;
}

// ── MOTHER TONGUE IMPORTER ─────────────────────────────────────
// Importa con la factura PDF y nada mas. Las otras dos entradas siguen
// existiendo, pero son opcionales y solo sirven para sobreescribir:
//   1. Invoice PDF      → catno, qty, dealer price (with discount detection)  [OBLIGATORIO]
//   2. ?action=mt-enrich → artist, title, label, format, description, GENRES,
//                         portada y snippets, leidos de la ficha del producto
//                         en mothertonguerecords.com por el Worker
//   3. Listener HTML    → opcional; pisa campo a campo lo que traiga la ficha
//   4. Distributor folder → opcional; si trae audio para un catno, manda sobre
//                         los snippets de la web (son los ficheros del sello)
//
// Folder is dropped via webkitdirectory; we walk every file and index by
// "normalized catno" (uppercase, alphanumeric only). Tolerates the chaotic
// distributor structure: covers can be flat or in subfolders (Artwork/,
// snippets/, CLIPS/, MP3/, THIS/THAT, drive-download-*/, etc.).
//
// Five product policy decisions (frozen 2026-05-07):
//   D1. Tag policy is label-only — no operational `mothertongue` tag exposed
//       to customers. The `label:` prefix already identifies the imprint.
//   D2. Releases with no listener metadata (no artist, no title) come out as
//       Status=draft so customers don't see catno-only placeholders.
//   D3. If no real sleeve cover is available (folder + listener), accept a
//       side-label/spindle/promo image as last resort rather than no image.
//   D4. Genre tags come from the WooCommerce categories scraped per product.
//       Filter out operational categories (What's New / Distribution / We Dig)
//       and split slash-separated multi-genres ("House / Electronic" → both).
//   D5. Cover priority: folder real-sleeve → listener real-sleeve →
//       folder anything → listener anything → empty.
function MotherTongueImporter() {
  const [pdfFile, setPdfFile]       = useState(null);
  const [htmlFile, setHtmlFile]     = useState(null);
  const [folderFiles, setFolderFiles] = useState([]); // raw File[] from webkitdirectory
  const [invoiceItems, setInvoiceItems] = useState([]); // [{catno, qty, dealerPrice}]
  const [releaseMeta, setReleaseMeta]   = useState({}); // catnoNorm → meta del listener (opcional)
  const [fichasMT, setFichasMT]         = useState({}); // catnoNorm → ficha de mt-enrich
  const [fallosMT, setFallosMT]         = useState([]); // catnos que la web no resolvio
  const [folderIndex, setFolderIndex]   = useState({}); // catnoNorm → {covers:[File], audio:[File]}
  const [status, setStatus]   = useState('idle');
  const [progress, setProgress] = useState({ done:0, total:0, current:'' });
  const [results, setResults] = useState([]);
  const [error, setError]     = useState('');
  const [margin, setMargin]   = useState(75);   // 75 es el estandar de MT (confirmado 2026-09-28)
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const [documento, setDocumento] = useState(null);       // {tipo, numero} del PDF
  const pdfRef    = useRef(null);
  const htmlRef   = useRef(null);
  const folderRef = useRef(null);

  // Normalize catno for matching: uppercase + alphanumeric only.
  // "BLDT007r" → "BLDT007R"; "MT-NERO-002" → "MTNERO002"; "WW-019" → "WW019".
  const normCatno = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  // ── PDF PARSER ────────────────────────────────────────────────
  // Mother Tongue invoices have a 7-column table:
  //   CÓDIGO | DESCRIPCIÓN | CANTIDAD | DESCUENTO | PRECIO POR UNIDAD | IMPORTE | % IVA
  //
  // Three line patterns appear in the wild — the parser handles all of them:
  //   1. Single-line item (no discount, short title):
  //      "BLACKLP010 dego - love was never your goal 2 € 12.08 € 24.16 0"
  //   2. Multi-line title (no discount, long title): title wraps but the catno
  //      line still carries qty + prices.
  //   3. Discount item (10% promo): the catno line has only "qty 10% 0", and
  //      the discounted unit price (3-decimal, e.g. "€ 7.911") sits on a
  //      SIBLING line just above; the original (struck-through) price is below.
  //
  // Heuristics that took several iterations to land:
  //   - "qty" is the integer immediately preceding the FIRST €-prefixed number
  //     (NOT just the first integer — defends against titles like "(2024 Reissue)"
  //     or "33.10.3402 Labyrinths" that contain numbers).
  //   - Discounted unit price is identified by 3-decimal format ("7.911"); we
  //     scan ±20px Y for the closest sibling line containing one.
  //   - Trailing "0" on a candidate line is required as the % IVA marker —
  //     prevents legal-text lines like "Decreto legge 331/93" from registering
  //     as items even though "legge" passes the catno regex.
  async function parseInvoicePDF(file) {
    const pdfjsLib = await loadPDFJS();
    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    const lines = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const c = await page.getTextContent();
      const vp = page.getViewport({ scale: 1 });
      const byY = new Map();
      for (const it of c.items) {
        const x = it.transform[4];
        const y = vp.height - it.transform[5];
        const s = String(it.str || '');
        if (!s) continue;
        const key = Math.round(y / 4) * 4;
        if (!byY.has(key)) byY.set(key, []);
        byY.get(key).push({ s, x, x1: x + (it.width || 0) });
      }
      for (const [y, toks] of byY.entries()) {
        toks.sort((a, b) => a.x - b.x);
        let text = '', lastX = null;
        for (const t of toks) {
          if (lastX !== null && t.x - lastX > 1.0) text += ' ';
          text += t.s;
          lastX = t.x1;
        }
        lines.push({ page: p, y, text: text.trim() });
      }
    }
    lines.sort((a, b) => a.page - b.page || a.y - b.y);

    const SKIP_PATTERNS = [
      /^Mother Tongue srl/i, /^Lungadige/i, /^N\.?i\.?f\.?/i,
      /^FACTURA/i, /^Factura/i, /^info@/i, /^tel:/i,
      /^OBJETO/i, /^MAILORDER/i, /^CÓDIGO/i, /^DESCRIPCIÓN/i,
      /^Ordine/i, /^EMAIL\b/i, /^DESTINATARIO/i, /^Telsnap/i,
      /^Avenida/i, /^\d{5}\s*Madrid/i, /^Spain\s*$/i,
      /^NOTE\b/i, /\bPlease use the invoice/i, /^In riferimento/i,
      /^FORMA DE PAGO/i, /^Bonifico/i, /^IBAN/i, /^SWIFT/i,
      /^PLAZOS/i, /^RESUMEN DE IVA/i, /^GRAVABLE/i,
      /^Gravable/i, /^Non\s+imponibile/i,
      /^0%\s*-\s*Non\s+imponibile/i,
      /^legge\s+\d/i,
      /^Documento/i, /^SH001\b/i, /^SHIPPING\s*$/i, /^HS CODE/i,
      /^vinyl\s+records\s*$/i, /^N\.I\.F\./i,
    ];
    const skip = (t) => SKIP_PATTERNS.some(rx => rx.test(t));

    const items = [];
    const CATNO_RX = /^([A-Za-z0-9][A-Za-z0-9._\-]{2,29})/;

    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (!ln.text) continue;
      if (skip(ln.text)) continue;

      const m = CATNO_RX.exec(ln.text);
      if (!m) continue;
      const catno = m[1];
      if (!/[A-Za-z]/.test(catno)) continue;
      const rest = ln.text.slice(catno.length);

      const allNums = [];
      const numRx = /(\d+(?:[.,]\d+)?)/g;
      let nm;
      while ((nm = numRx.exec(rest)) !== null) {
        const raw = nm[1];
        allNums.push({
          val: parseFloat(raw.replace(',', '.')),
          decimal: raw.includes('.') || raw.includes(','),
          idx: nm.index,
        });
      }
      if (allNums.length === 0 || allNums[allNums.length - 1].val !== 0) continue;

      const euroPrices = [];
      const euroRx = /€\s*(\d+(?:[.,]\d+)?)/g;
      let em;
      while ((em = euroRx.exec(rest)) !== null) {
        euroPrices.push({
          val: parseFloat(em[1].replace(',', '.')),
          idx: em.index + em[0].indexOf(em[1]),
        });
      }

      const discountMatch = rest.match(/(\d{1,2})%/);
      const hasDiscount = !!discountMatch;
      let qty = null, dealerPrice = null;

      if (hasDiscount) {
        const pct = parseInt(discountMatch[1]);
        const pctIdx = allNums.findIndex(n => n.val === pct && !n.decimal);
        if (pctIdx > 0) qty = Math.round(allNums[pctIdx - 1].val);
        let bestDy = Infinity, bestPrice = null;
        for (let j = 0; j < lines.length; j++) {
          if (j === i) continue;
          if (lines[j].page !== ln.page) continue;
          const dy = Math.abs(lines[j].y - ln.y);
          if (dy > 20) continue;
          const pm = lines[j].text.match(/(\d+\.\d{3})/);
          if (pm && dy < bestDy) {
            bestDy = dy;
            bestPrice = parseFloat(pm[1]);
          }
        }
        dealerPrice = bestPrice;
      } else {
        if (euroPrices.length >= 1) {
          const firstPriceIdx = euroPrices[0].idx;
          const qtyCandidates = allNums.filter(n =>
            n.idx < firstPriceIdx && !n.decimal && n.val >= 1 && n.val <= 99
          );
          if (qtyCandidates.length > 0) {
            qty = Math.round(qtyCandidates[qtyCandidates.length - 1].val);
            dealerPrice = euroPrices[0].val;
          }
        }
      }

      if (qty && dealerPrice && qty > 0 && dealerPrice > 0 && qty < 100) {
        items.push({ catno, qty, dealerPrice });
      }
    }
    // "FACTURA n°. 962/2026 de 2026-08-28" es la llegada; "ORDEN n°. 481/2026"
    // es el pedido y no suma stock.
    const cabecera = lines.map(l => l.text).join('\n');
    const fac = cabecera.match(/FACTURA\s*n[°º]?\.?\s*(\d+)\s*\/\s*(\d{4})/i);
    const ord = cabecera.match(/ORDEN\s*n[°º]?\.?\s*(\d+)\s*\/\s*(\d{4})/i);
    const documento = fac ? { tipo: 'factura', numero: claveDocumento('MT', `${fac[1]}-${fac[2]}`) }
                    : ord ? { tipo: 'presupuesto', numero: claveDocumento('MT-ORDEN', `${ord[1]}-${ord[2]}`) }
                    : null;
    Object.defineProperty(items, '_documento', { value: documento, enumerable: false });
    return items;
  }

  // ── HTML LISTENER PARSER ──────────────────────────────────────
  // Extracts `const RELEASES = [...]` and indexes by normalized catno.
  // The listener now (post 2026-05-07) carries a `genres` array per release.
  async function parseListenerHTML(file) {
    const text = await file.text();
    const m = text.match(/const\s+RELEASES\s*=\s*(\[[\s\S]*?\]);/);
    if (!m) throw new Error('Could not find RELEASES array in HTML file');
    let data;
    try { data = JSON.parse(m[1]); }
    catch (e) { throw new Error('RELEASES JSON parse failed: ' + e.message); }

    // Index by normalized catno; on duplicates, prefer the entry with most data.
    const score = (r) =>
      (r.cover ? 4 : 0) + (r.tracks?.length ? 2 : 0) +
      (r.description ? 1 : 0) + (r.genres?.length ? 1 : 0);
    const map = {};
    for (const r of data) {
      const key = normCatno(r.cat);
      if (!key) continue;
      if (!map[key] || score(r) > score(map[key])) map[key] = r;
    }
    return map;
  }

  // ── FOLDER INDEXER ────────────────────────────────────────────
  // Matches a distributor folder's files to invoice catnos by catno *substring*
  // (longest catno wins) so real-world names resolve WITHOUT renaming:
  // "TLM041_promopack.zip", "01 - CAT-016 - The Soul Pops.mp3" and
  // "GT01-A1-Useless-Technology.mp3" all map to TLM041 / CAT-016 / GT01.
  // Zip-extracted files (tagged with _zipBase by expandZips) are resolved
  // per-zip using ALL of the zip's entry names as pooled evidence — so a single
  // catno-bearing file (usually the cover, e.g. "CAT-016-front.jpg") pins every
  // track in that zip even when the zip name is an opaque hash and the audio
  // filenames carry no catno.
  function buildFolderIndex(files, knownCatnos) {
    const index = {};
    const knownNorm = [...new Set(knownCatnos.map(normCatno).filter(Boolean))]
      .sort((a, b) => b.length - a.length);            // longest catno first
    const SKIP_FILE = (n) =>
      n.startsWith('._') || n === '.DS_Store' || n === 'Thumbs.db';
    const SKIP_DIR  = (seg) => seg === '__MACOSX';
    const classify = (fname) => {
      const ext = (fname.match(/\.([a-z0-9]+)$/i) || ['', ''])[1].toLowerCase();
      if (['jpg','jpeg','png','webp'].includes(ext)) return 'covers';
      if (['mp3','wav','flac','aac','ogg','m4a'].includes(ext)) return 'audio';
      return null;
    };

    // Longest known catno appearing as a substring of any candidate string;
    // ties broken by how many candidates contain it.
    const resolve = (cands) => {
      const norm = cands.map(normCatno).filter(Boolean);
      let best = null;
      for (const k of knownNorm) {
        let count = 0;
        for (const c of norm) if (c.includes(k)) count++;
        if (count > 0 && (!best || k.length > best.k.length ||
            (k.length === best.k.length && count > best.count))) {
          best = { k, count };
        }
      }
      return best ? best.k : null;
    };

    const add = (key, kind, f) => {
      if (!key || !kind) return;
      if (!index[key]) index[key] = { covers: [], audio: [] };
      index[key][kind].push(f);
    };

    // Split into loose files vs zip-extracted groups.
    const zipGroups = {};
    const loose = [];
    for (const f of files) {
      const path  = f.webkitRelativePath || f._relpath || f.name;
      const segs  = path.split('/');
      const fname = segs[segs.length - 1];
      if (SKIP_FILE(fname) || segs.some(SKIP_DIR)) continue;
      if (!classify(fname)) continue;
      if (f._zipBase) {
        if (!zipGroups[f._zipBase]) zipGroups[f._zipBase] = [];
        zipGroups[f._zipBase].push(f);
      } else {
        loose.push(f);
      }
    }

    // Loose files: resolve each from its own path segments.
    for (const f of loose) {
      const path = f.webkitRelativePath || f._relpath || f.name;
      add(resolve(path.split('/')), classify(f.name), f);
    }

    // Zip groups: one catno per zip, pooled evidence across all entries + name.
    for (const [zipBase, group] of Object.entries(zipGroups)) {
      const evidence = [zipBase];
      for (const f of group) {
        for (const seg of (f._relpath || f.name).split('/')) evidence.push(seg);
      }
      const key = resolve(evidence);
      if (!key && typeof console !== 'undefined') {
        console.warn(`[MT] Could not map zip "${zipBase}" to any invoice catno — its ${group.length} file(s) were skipped.`);
      }
      for (const f of group) add(key, classify(f.name), f);
    }
    return index;
  }

  // ── COVER-CANDIDATE CLASSIFIER ────────────────────────────────
  // Decision D5: pick a real sleeve image first; fall back to label/spindle
  // only if nothing better exists. These predicates classify a filename or URL
  // into one of three buckets:
  //   - "real":  explicit front/sleeve/cover/artwork (use first)
  //   - "label": center sticker, side-A/B image, promo sheet (use last)
  //   - "back":  back cover (skip — never use)
  // Names that match nothing fall through to a "neutral" category and are
  // treated as "real" by default (better than nothing).
  const isBack = (s) => /\bback\b|_back\b|-back\b/i.test(s);
  const isLabel = (s) => {
    const l = s.toLowerCase();
    return (
      // Side-letter markers — A/B/C/D side labels
      /\bside[-_\s]*[abcd]\b/i.test(l) ||
      /\b[abcd][-_\s]*side\b/i.test(l) ||
      /[-_]([abcd])[-_\s]*(?:side|label)?(?:\.|$|[-_\s])/i.test(l) ||
      // Explicit center-label names
      /\blabel[\s_-]*[abcd]?\b/i.test(l) ||
      /\bspindle\b/i.test(l) ||
      /\bsticker\b/i.test(l) ||
      /\bcenter[\s_-]*label\b/i.test(l) ||
      // Promo/press-release/info-sheet (Mother Tongue style)
      /\bpromo\b/i.test(l) ||
      /\bpress[\s_-]*release\b/i.test(l) ||
      /\binfo[\s_-]*sheet\b/i.test(l) ||
      /\brelease[\s_-]*info\b/i.test(l) ||
      /\bone[\s_-]*sheet\b/i.test(l) ||
      // Mother Tongue WordPress slug patterns: -sideA-, _side-a, sideA-scaled
      /side[-_]?[ab]/i.test(l)
    );
  };
  const isRealSleeve = (s) => {
    const l = s.toLowerCase();
    if (isBack(s)) return false;
    if (isLabel(s)) return false;
    return /(\bfront\b|\bcover\b|\bsleeve\b|\bartwork\b|\bjacket\b|\bart\b|\bmain\b)/i.test(l);
  };

  // ── COVER SELECTION FROM FOLDER ───────────────────────────────
  // Two-pass strategy reflecting D5:
  //   Pass 1: find a clearly "real" sleeve image. If found, return it.
  //   Pass 2: nothing real — split images into "neutral" (no marker) vs label.
  //           Prefer neutral over label (some folders just have generic names
  //           like "BLACKLP010.jpg" which are usually the front sleeve).
  //   Pass 3: only labels left → return the largest one (the front-of-vinyl
  //           shot, if any, tends to be larger). D3 says we accept this.
  function selectCover(images) {
    if (!images || images.length === 0) return null;
    const usable = images.filter(f => !isBack(f.name));
    if (usable.length === 0) return null;
    const real = usable.filter(f => isRealSleeve(f.name));
    if (real.length > 0) {
      return real.slice().sort((a,b) => b.size - a.size)[0];
    }
    const neutral = usable.filter(f => !isLabel(f.name));
    if (neutral.length > 0) {
      return neutral.slice().sort((a,b) => b.size - a.size)[0];
    }
    // Only labels remain — D3: accept anyway as last resort.
    return usable.slice().sort((a,b) => b.size - a.size)[0];
  }

  // Listener URL classifier — same predicates applied to the URL string.
  // mothertonguerecords.com sometimes only hosts side-label photos; if so,
  // we still try to use them as last resort per D3 / D5.
  function classifyListenerUrl(url) {
    if (!url) return 'none';
    if (isBack(url)) return 'back';
    if (isRealSleeve(url)) return 'real';
    if (isLabel(url)) return 'label';
    return 'neutral';
  }

  // ── AUDIO ORDERING ────────────────────────────────────────────
  function orderAudio(audioFiles) {
    if (!audioFiles || audioFiles.length === 0) return [];
    const byBase = {};
    for (const f of audioFiles) {
      const base = f.name.replace(/\.[^.]+$/, '').toLowerCase();
      const ext  = (f.name.match(/\.([a-z0-9]+)$/i) || [,''])[1].toLowerCase();
      const score = ext === 'mp3' ? 3 : ext === 'm4a' ? 2 : ext === 'wav' ? 1 : 0;
      if (!byBase[base] || score > byBase[base].score) byBase[base] = { f, score };
    }
    const filtered = Object.values(byBase).map(x => x.f);
    const keyOf = (f) => {
      const path = f.webkitRelativePath || f.name;
      const inThis = /\/THIS\//i.test(path);
      const inThat = /\/THAT\//i.test(path);
      const fname = f.name;
      let side = 99, num = 999;
      let m;
      if ((m = fname.match(/^(?:\d+\s*[-_.]?\s*)?Side\s+([A-D])[.\s]+(\d+)/i))) {
        side = m[1].toUpperCase().charCodeAt(0) - 65;
        num  = parseInt(m[2]);
      } else if ((m = fname.match(/^(?:\d+\s*[-_.]?\s*)?([A-D])\s*(\d+)\b/i))) {
        side = m[1].toUpperCase().charCodeAt(0) - 65;
        num  = parseInt(m[2]);
      } else if ((m = fname.match(/^([A-D])\s+Side\b/i))) {
        side = m[1].toUpperCase().charCodeAt(0) - 65;
        num  = 0;
      } else if ((m = fname.match(/^(\d+)[.\s_-]/))) {
        side = inThat ? 1 : (inThis ? 0 : 50);
        num  = parseInt(m[1]);
      } else {
        side = inThat ? 1 : (inThis ? 0 : 99);
      }
      return [side, num, fname.toLowerCase()];
    };
    return filtered.slice().sort((a,b) => {
      const ka = keyOf(a), kb = keyOf(b);
      return (ka[0]-kb[0]) || (ka[1]-kb[1]) || (ka[2] < kb[2] ? -1 : ka[2] > kb[2] ? 1 : 0);
    });
  }

  // Nombre de pista desde el fichero: trackNameFromFilename, en
  // houseonly-worker/.../lib/track-names.mjs (compartido con la bandeja de escucha).

  // ── GENRE TAG NORMALIZATION ───────────────────────────────────
  // Decision D4: WooCommerce categories include some operational ones
  // ("What's New", "Distribution (Wholesale)", "We Dig", "International")
  // that aren't real genres and shouldn't appear as customer-facing tags.
  // Plus, multi-genre values come slash-separated ("House / Electronic" or
  // "Soul / Hip Hop / RnB") — split them so customers can filter by atomic
  // genres.
  const NON_GENRE_CATEGORIES = new Set([
    "what's new", 'whats new', 'distribution (wholesale)',
    'distribution', 'wholesale', 'we dig', 'international',
    'all releases', 'releases', 'shop', 'mailorder',
  ]);
  function normalizeGenres(rawGenres) {
    if (!Array.isArray(rawGenres)) return [];
    const out = new Set();
    for (const raw of rawGenres) {
      if (!raw) continue;
      // Split "House / Electronic" → ["House", "Electronic"]
      for (const piece of String(raw).split(/\s*\/\s*/)) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        if (NON_GENRE_CATEGORIES.has(trimmed.toLowerCase())) continue;
        out.add(trimmed);
      }
    }
    return Array.from(out);
  }


  // ── INPUT HANDLERS ────────────────────────────────────────────
  const onPdf = async (file) => {
    if (!file) return;
    setError(''); setStatus('parsing');
    try {
      const items = await parseInvoicePDF(file);
      setInvoiceItems(items);
      setDocumento(items._documento ? { ...items._documento, placeholder: 'MT-…' } : null);
      setPdfFile(file.name);
      // Otra factura, otras fichas: si no se limpian, procesar la segunda
      // reutilizaria las de la primera y los discos nuevos saldrian sin nada.
      setFichasMT({});
      setFallosMT([]);
      setStatus('idle');
    } catch (e) {
      setError('PDF parse error: ' + e.message); setStatus('idle');
    }
  };

  const onHtml = async (file) => {
    if (!file) return;
    setError(''); setStatus('parsing');
    try {
      const map = await parseListenerHTML(file);
      setReleaseMeta(map);
      setHtmlFile(file.name);
      setStatus('idle');
    } catch (e) {
      setError('HTML parse error: ' + e.message); setStatus('idle');
    }
  };

  const onFolder = async (filesList) => {
    const arr = Array.from(filesList || []);
    const hasZip = arr.some(f => /\.zip$/i.test(f.name));
    if (!hasZip) { setFolderFiles(arr); return; }
    // Promopack zips present — expand them (JSZip) so their audio/covers are
    // indexed just like loose files. Show a transient status while unzipping.
    setError('');
    setProgress({ done: 0, total: 0, current: 'Unzipping promopacks…' });
    setStatus('processing');
    try {
      const expanded = await expandZips(arr);
      setFolderFiles(expanded);
    } catch (e) {
      setError('ZIP read error: ' + e.message);
      setFolderFiles(arr.filter(f => !/\.zip$/i.test(f.name)));
    } finally {
      setStatus('idle');
      setProgress({ done: 0, total: 0, current: '' });
    }
  };

  useEffect(() => {
    if (!folderFiles.length || !invoiceItems.length) {
      setFolderIndex({});
      return;
    }
    const idx = buildFolderIndex(folderFiles, invoiceItems.map(i => i.catno));
    setFolderIndex(idx);
  }, [folderFiles, invoiceItems]);

  // ── PROCESSING PIPELINE ───────────────────────────────────────
  const process = async () => {
    if (!invoiceItems.length) { setError('Need invoice PDF first'); return; }
    setError(''); setStatus('processing'); setResults([]);
    try {
      setProgress({ done:0, total:0, current:'Comprobando la tienda…' });
      setLiveHandles(null);
      const vivos = await cargarEnTienda();
      setLiveHandles(vivos);
      const total = invoiceItems.length;
      const processed = [];

      // ── FICHAS DE LA WEB DE MT ───────────────────────────
      // Antes del bucle, porque van en tandas y con pausa: mezclarlas dentro
      // del bucle convertiria una peticion por tanda en una por disco.
      let fichas = fichasMT;
      if (!Object.keys(fichas).length) {
        setProgress({ done: 0, total: invoiceItems.length, current: 'consultando mothertonguerecords.com…' });
        const { releases, errores } = await pedirFichasMT(
          invoiceItems.map(it => it.catno),
          (hechos, cuantos) => setProgress({
            done: hechos, total: cuantos, current: `fichas ${hechos}/${cuantos}…`,
          }),
        );
        fichas = {};
        for (const rel of releases) fichas[normCatno(rel.catno)] = rel;
        setFichasMT(fichas);
        setFallosMT(errores);
        if (errores.length) {
          console.warn('[MT] sin ficha web:', errores.map(e => `${e.catno} (${e.error})`).join(' · '));
        }
      }

      for (let i = 0; i < invoiceItems.length; i++) {
        const item = invoiceItems[i];
        const key  = normCatno(item.catno);
        // La ficha web es la base; el listener, si lo hay, pisa campo a campo.
        // `fmt_norm` es el nombre que espera el calculo del peso mas abajo.
        const ficha = fichas[key] || {};
        const meta = {
          ...ficha,
          fmt_norm: ficha.format_hint || '',
          ...conValor(releaseMeta[key] || {}),
        };
        const assets = folderIndex[key] || { covers: [], audio: [] };
        setProgress({ done:i, total, current:`${item.catno} — preparing…` });

        // ── METADATA + D1 (no operational tag) + D2 (draft fallback) ──
        const rawArtist = (meta.artist || '').trim();
        const rawTitle  = (meta.title  || '').trim();
        const labelMeta = (meta.label  || '').trim();
        const fmtNorm   = meta.fmt_norm || meta.format || '';
        const grams     = gramosDesdeFormato(fmtNorm, rawTitle);   // regla comun (vinyl-weight.mjs)

        // Vendor cleanup: V.A. (Various Artists) doesn't help in the storefront —
        // substitute the label name when available. Skip the "House Only" fallback;
        // empty Vendor is fine in Shopify.
        let artist = rawArtist;
        if (/^V\.?\s*A\.?$/i.test(artist) || /^V\.?\s*A\.?\s*\(/i.test(artist) || /^Various/i.test(artist)) {
          artist = labelMeta || 'Various Artists';
        } else if (artist.length > 50) {
          // Take first artist before "/", "feat", "ft.", ","
          const firstArtist = artist.split(/\s*(?:\/|feat\.?|ft\.?|,)\s*/i)[0].trim();
          if (firstArtist && firstArtist.length >= 3) artist = firstArtist;
        }

        // Title cleanup: strip "...." artifacts, strip lone "/", fall back to catno.
        let title = rawTitle.replace(/\s*\.{3,}\s*/g, ' ').replace(/\s+/g, ' ').trim();
        if (!title || title === '/' || title.length < 2) title = item.catno;

        // Description cleanup: scraper truncates at ~500 chars regardless of
        // sentence boundary. Append "…" when text doesn't end on punctuation.
        let desc = (meta.description || '').trim();
        if (desc.length > 100 && !/[.!?:;)]$/.test(desc)) desc += '…';

        // D2: draft if NO listener metadata was matched at all.
        const hasMeta = !!(rawArtist || rawTitle);
        const productStatus = hasMeta ? 'active' : 'draft';

        // Derive label-clean (drop suffix "- (Worldwide except UK)" etc.)
        const labelClean = labelMeta.replace(/\s*-\s*\(.*?\)\s*$/, '').trim();

        const handle = item.catno.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');
        const safeKey = item.catno.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'');

        // Pricing: dealer × (1+margin%) → ceil − 0.01.
        const rawPrice = item.dealerPrice * (1 + margin / 100);
        const price    = (Math.ceil(rawPrice) - 0.01).toFixed(2);

        // ── COVER (D5: folder-real → listener-real → folder-any → listener-any) ──
        let coverUrl = '';
        let itemError = '';
        const folderCover = selectCover(assets.covers);
        const folderCoverIsReal = folderCover && isRealSleeve(folderCover.name);
        const listenerUrlClass = classifyListenerUrl(meta.cover);

        // Helper: upload a File to R2 and return the public URL.
        const uploadFolderCover = async (file) => {
          const ext = (file.name.match(/\.([a-z0-9]+)$/i) || [,'jpg'])[1].toLowerCase();
          const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
          return await uploadToR2(file, `covers/${safeKey}.${ext}`, mime);
        };
        // Helper: ask the Worker to mirror an external image URL to R2.
        // The browser can't fetch mothertonguerecords.com directly because
        // their server omits CORS headers; the Worker can, since fetch() at
        // the edge isn't subject to CORS. The Worker validates the host
        // against an allowlist, hard-caps size/timeout, and refuses anything
        // that isn't an image/* response, so we just trust its return URL.
        const mirrorListenerCover = async (url) => {
          if (!url) return '';
          const urlExt = (url.match(/\.(jpg|jpeg|png|webp)(\?|$)/i) || [,'jpg'])[1].toLowerCase();
          const ext = urlExt === 'jpeg' ? 'jpg' : urlExt;
          const r = await fetchAdmin(`${WORKER_URL}?action=mirror`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, key: `covers/${safeKey}.${ext}` }),
          });
          if (!r.ok) return '';
          const data = await r.json().catch(() => ({}));
          return data.url || '';
        };

        // Pass 1: prefer a real sleeve from the folder.
        if (folderCoverIsReal) {
          try {
            setProgress({ done:i, total, current:`${item.catno} — uploading cover (folder real)…` });
            coverUrl = await uploadFolderCover(folderCover);
          } catch (e) { itemError = 'Cover upload: ' + e.message; }
        }
        // Pass 2: try a real listener URL.
        if (!coverUrl && listenerUrlClass === 'real') {
          try {
            setProgress({ done:i, total, current:`${item.catno} — fetching listener cover (real)…` });
            coverUrl = await mirrorListenerCover(meta.cover);
          } catch (_) { /* CORS or 404 — continue */ }
        }
        // Pass 3: folder cover even if it's a label/spindle/promo (D3).
        if (!coverUrl && folderCover) {
          try {
            setProgress({ done:i, total, current:`${item.catno} — uploading cover (folder fallback)…` });
            coverUrl = await uploadFolderCover(folderCover);
          } catch (e) { if (!itemError) itemError = 'Cover upload: ' + e.message; }
        }
        // Pass 4: listener URL even if it's a label.
        if (!coverUrl && (listenerUrlClass === 'label' || listenerUrlClass === 'neutral')) {
          try {
            setProgress({ done:i, total, current:`${item.catno} — fetching listener cover (fallback)…` });
            coverUrl = await mirrorListenerCover(meta.cover);
          } catch (_) { /* swallow */ }
        }

        // ── AUDIO ────────────────────────────────────────────
        // La carpeta manda si trae algo para este catno: son los ficheros que
        // mando el sello. Si no hay carpeta —lo normal en MT, que no envia
        // promopacks— se espejan los snippets de la ficha web. Los bytes no
        // pasan por el navegador: van de mothertonguerecords.com a R2 por el
        // edge, que es el unico sitio donde el CORS de su servidor no estorba.
        const tracks = [];
        const audioOrdered = orderAudio(assets.audio);
        if (audioOrdered.length) {
          for (let a = 0; a < audioOrdered.length; a++) {
            const af = audioOrdered[a];
            const safeFilename = af.name.replace(/[^A-Za-z0-9._-]+/g, '-');
            try {
              setProgress({ done:i, total, current:`${item.catno} — audio ${a+1}/${audioOrdered.length}…` });
              const url = await uploadToR2(af, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              tracks.push({ name: trackNameFromFilename(af.name, item.catno), url });
            } catch (_) {
              if (!itemError) itemError = 'Audio upload partial fail';
            }
          }
        } else if (Array.isArray(meta.tracks) && meta.tracks.length) {
          for (let a = 0; a < meta.tracks.length; a++) {
            const t = meta.tracks[a];
            if (!t?.url) continue;
            // El nombre visible viene del array del reproductor de la ficha, ya
            // editado a mano por el sello. NO se pasa por trackNameFromFilename:
            // esa funcion existe para deducirlo del nombre de un fichero, y
            // aqui no hay fichero del que deducir nada.
            const orden = String(a + 1).padStart(2, '0');
            const base = String(t.filename || `track-${orden}`).replace(/[^A-Za-z0-9._-]+/g, '-');
            try {
              setProgress({ done:i, total, current:`${item.catno} — espejando audio ${a+1}/${meta.tracks.length}…` });
              const r = await fetchAdmin(`${WORKER_URL}?action=mirror-audio`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: t.url, key: `audio/${safeKey}/${orden}-${base}.mp3` }),
              });
              if (!r.ok) { if (!itemError) itemError = `Audio mirror ${r.status}`; continue; }
              const d = await r.json().catch(() => ({}));
              if (d.url) tracks.push({ name: t.name || base, url: d.url });
              else if (!itemError) itemError = 'Audio mirror sin url';
            } catch (_) {
              if (!itemError) itemError = 'Audio mirror partial fail';
            }
          }
        }

        // ── TAGS (D1 label-only + D4 genres) ────────────────────
        const genres = normalizeGenres(meta.genres);
        // Escribia `source:kudos` por un copia y pega: este es el de Mother
        // Tongue y sus discos deben decirlo.
        const tagParts = ['vinyl', 'source:mt'];
        if (labelClean) tagParts.push(tagSello(labelClean));
        tagParts.push(...tagsDeGenero((genres || []).join(', '), { sku: item.catno, title: meta.title || item.catno }).tags);
        tagParts.push(String(new Date().getFullYear()));
        const shopifyTags = tagParts.join(', ');

        // ── BUILD CSV ROW ────────────────────────────────────
        const descHtml  = buildDescriptionHtml({ artist, title, label: labelClean, year:'', tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}<\/script>` : '';

        processed.push({
          _catno: item.catno, _title: title, _artist: artist,
          _coverUrl: coverUrl, _tracks: tracks, _error: itemError,
          _hasMeta: hasMeta, _hasAssets: !!(assets.covers.length || assets.audio.length),
          _draft: productStatus === 'draft', _alreadyLive: estaEnTienda(vivos, item.catno),
          'Handle': handle,
          'Title': title || item.catno,
          'Body (HTML)': `${descHtml}${audioHtml}`,
          'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl',
          'Type': '',
          'Tags': shopifyTags,
          'Published': productStatus === 'active' ? 'TRUE' : 'FALSE',
          'Option1 Name':'Title','Option1 Value':'Default Title','Option1 Linked To':'',
          'Option2 Name':'','Option2 Value':'','Option2 Linked To':'',
          'Option3 Name':'','Option3 Value':'','Option3 Linked To':'',
          'Variant SKU': item.catno,
          'Variant Grams': grams,
          'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': String(item.qty),
          'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual',
          'Variant Price': price,
          'Variant Compare At Price': '',
          'Variant Requires Shipping': 'TRUE',
          'Variant Taxable': 'TRUE',
          'Unit Price Total Measure':'','Unit Price Total Measure Unit':'',
          'Unit Price Base Measure':'','Unit Price Base Measure Unit':'',
          'Variant Barcode': '',
          'Image Src': coverUrl,
          'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE','SEO Title':'','SEO Description':'',
          'Variant Image':'','Variant Weight Unit':'kg',
          'Variant Tax Code':'','Cost per item': item.dealerPrice.toFixed(2),
          'Status': productStatus,
        });
        setProgress({ done:i+1, total, current:'' });
      }
      setResults(processed);
      autoRecomputeEntities('Mother Tongue');
      setStatus('review');
    } catch (e) {
      setError(e.message); setStatus('idle');
    }
  };


  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = results.filter(r => !r._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // El documento ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'mt', filas: kept }))) return;
    const CSV_KEYS = rows.length ? Object.keys(rows[0]).filter(k => !k.startsWith('_')) : [];
    const lines = [
      CSV_KEYS.join(','),
      ...rows.map(row => CSV_KEYS.map(h => `"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))
    ];
        await descargarCsvDeImporter(lines.join('\n'), 'mothertongue_shopify_import.csv', 'mt');
  };

  // ── DERIVED STATS ─────────────────────────────────────────────
  const pct = progress.total ? Math.round((progress.done/progress.total)*100) : 0;
  const matchedMeta   = invoiceItems.filter(it => releaseMeta[normCatno(it.catno)]).length;
  const matchedAssets = invoiceItems.filter(it => folderIndex[normCatno(it.catno)]).length;
  const itemsWithCover = invoiceItems.filter(it => {
    const idx = folderIndex[normCatno(it.catno)];
    return idx && idx.covers.length > 0;
  }).length;
  const itemsWithAudio = invoiceItems.filter(it => {
    const idx = folderIndex[normCatno(it.catno)];
    return idx && idx.audio.length > 0;
  }).length;
  const itemsWithGenres = invoiceItems.filter(it => {
    const m = releaseMeta[normCatno(it.catno)];
    return m && Array.isArray(m.genres) && normalizeGenres(m.genres).length > 0;
  }).length;

  // ── RENDER ────────────────────────────────────────────────────
  return (
    <div>
      <p style={{fontSize:10,color:S.muted,margin:'0 0 14px',lineHeight:1.6}}>
        Solo hace falta la <b style={{color:S.text}}>factura PDF</b>. Al procesar, el Worker
        busca cada catno en mothertonguerecords.com y trae artista, título, sello, formato,
        géneros, portada y snippets. El listener HTML y la carpeta del distribuidor siguen
        aceptándose y son opcionales: el listener pisa campo a campo lo que traiga la web, y
        la carpeta manda sobre los snippets si trae audio de ese catno.
      </p>

      <div
        onDragOver={e=>e.preventDefault()}
        onDrop={e=>{
          e.preventDefault();
          const fl = [...e.dataTransfer.files];
          const pdf  = fl.find(f => /\.pdf$/i.test(f.name));
          const html = fl.find(f => /\.html?$/i.test(f.name));
          if (pdf)  onPdf(pdf);
          if (html) onHtml(html);
          // Also accept dropped promopack zips / loose covers + audio.
          const assets = fl.filter(f => /\.(zip|jpe?g|png|webp|mp3|wav|flac|aac|ogg|m4a)$/i.test(f.name));
          if (assets.length) onFolder(assets);
        }}
        style={{
          border:`2px dashed ${(pdfFile||htmlFile||folderFiles.length)?S.accent:S.border}`,
          borderRadius:3, padding:'20px', textAlign:'center', marginBottom:14,
          transition:'border 0.15s'
        }}
      >
        <div style={{fontSize:28,marginBottom:6}}>🇮🇹</div>
        <div style={{fontSize:11,color:(pdfFile||htmlFile||folderFiles.length)?S.accent:S.muted,fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:10}}>
          Mother Tongue · suelta la factura PDF (lo demás es opcional)
        </div>
        <div style={{display:'flex',gap:8,justifyContent:'center',flexWrap:'wrap'}}>
          <input ref={pdfRef}  type="file" accept=".pdf"  style={{display:'none'}} onChange={e=>{if(e.target.files[0])onPdf(e.target.files[0]);e.target.value='';}} />
          <input ref={htmlRef} type="file" accept=".html,.htm" style={{display:'none'}} onChange={e=>{if(e.target.files[0])onHtml(e.target.files[0]);e.target.value='';}} />
          <input ref={folderRef} type="file" webkitdirectory="" directory="" multiple style={{display:'none'}} onChange={e=>{onFolder(e.target.files);e.target.value='';}} />
          <button onClick={()=>pdfRef.current.click()}
            style={{background:pdfFile?S.accent:S.border,border:'none',color:pdfFile?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {pdfFile?`✓ ${pdfFile}`:'+ Invoice PDF'}
          </button>
          <button onClick={()=>htmlRef.current.click()}
            style={{background:htmlFile?S.accent:S.border,border:'none',color:htmlFile?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {htmlFile?`✓ ${htmlFile}`:'+ Listener HTML (opcional)'}
          </button>
          <button onClick={()=>folderRef.current.click()}
            style={{background:folderFiles.length?S.accent:S.border,border:'none',color:folderFiles.length?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {folderFiles.length?`✓ ${folderFiles.length} files`:'+ Carpeta (opcional)'}
          </button>
          {folderFiles.length>0&&<button onClick={()=>setFolderFiles([])} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'6px 10px',borderRadius:2,fontFamily:'inherit'}}>Clear</button>}
        </div>
      </div>

      {(invoiceItems.length>0 || Object.keys(releaseMeta).length>0 || folderFiles.length>0) && status==='idle' && (
        <div style={{marginBottom:12,fontSize:10,color:S.muted,display:'flex',gap:16,flexWrap:'wrap',padding:'8px 14px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4}}>
          <span>Invoice items: <b style={{color:S.text}}>{invoiceItems.length}</b></span>
          {Object.keys(fichasMT).length>0 && (
            <span>Fichas web: <b style={{color: Object.keys(fichasMT).length===invoiceItems.length ? S.accent : '#ff8800'}}>{Object.keys(fichasMT).length}/{invoiceItems.length}</b></span>
          )}
          {fallosMT.length>0 && (
            <span style={{color:S.danger}}>Sin ficha: <b>{fallosMT.map(f=>f.catno).join(', ')}</b></span>
          )}
          {Object.keys(releaseMeta).length>0 && (
            <span>Listener releases: <b style={{color:S.text}}>{Object.keys(releaseMeta).length}</b></span>
          )}
          {invoiceItems.length>0 && (
            <span>Meta matched: <b style={{color: matchedMeta===invoiceItems.length ? S.accent : '#ff8800'}}>{matchedMeta}/{invoiceItems.length}</b></span>
          )}
          {invoiceItems.length>0 && Object.keys(releaseMeta).length>0 && (
            <span>With genres: <b style={{color: itemsWithGenres===invoiceItems.length ? S.accent : '#ff8800'}}>{itemsWithGenres}/{invoiceItems.length}</b></span>
          )}
          {invoiceItems.length>0 && folderFiles.length>0 && (
            <>
              <span>Assets matched: <b style={{color: matchedAssets===invoiceItems.length ? S.accent : '#ff8800'}}>{matchedAssets}/{invoiceItems.length}</b></span>
              <span>With cover: <b style={{color:S.accent}}>{itemsWithCover}</b></span>
              <span>With audio: <b style={{color:S.accent}}>{itemsWithAudio}</b></span>
            </>
          )}
        </div>
      )}

      {invoiceItems.length>0 && status==='idle' && (
        <div style={{display:'flex',gap:12,alignItems:'center',marginBottom:12,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:10,color:S.muted}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(parseFloat(e.target.value)||75)}
              style={{width:70,padding:'5px 8px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,color:S.text,fontFamily:'monospace',fontSize:12,textAlign:'center',outline:'none'}} />
          </div>
          <span style={{fontSize:9,color:S.muted}}>
            e.g. €8.24 × {(1+margin/100).toFixed(2)} = €{(8.24*(1+margin/100)).toFixed(2)} → €{(Math.ceil(8.24*(1+margin/100))-0.01).toFixed(2)}
          </span>
          <div style={{flex:1}}/>
          <Btn ch={`🚀 Process ${invoiceItems.length} releases`} onClick={process} full />
        </div>
      )}

      {status==='processing' && (
        <div style={{padding:14,background:S.bg,borderRadius:2,border:`1px solid ${S.border}`,marginBottom:12}}>
          <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
            <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>PROCESSING…</span>
            <span style={{fontSize:10,color:S.muted}}>{progress.done} / {progress.total} · {pct}%</span>
          </div>
          <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden',marginBottom:8}}>
            <div style={{height:'100%',background:S.accent,width:`${pct}%`,transition:'width 0.3s'}} />
          </div>
          {progress.current && <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>→ {progress.current}</div>}
        </div>
      )}

      {error && (
        <div style={{marginBottom:12,padding:10,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger}}>{error}</div>
      )}

      {status==='review' && results.length>0 && (
        <div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,flexWrap:'wrap',gap:8}}>
            <div>
              <span style={{fontSize:11,color:S.accent,fontWeight:700}}>✓ {results.length} releases</span>
              <span style={{fontSize:9,color:S.muted,marginLeft:10}}>
                {results.filter(r=>r._coverUrl).length} covers · {results.filter(r=>r._tracks?.length>0).length} audio
                {results.filter(r=>r._draft).length>0 ? ` · ${results.filter(r=>r._draft).length} draft` : ''}
                {results.filter(r=>r._error).length>0 ? ` · ${results.filter(r=>r._error).length} errors` : ''}
              </span>
            </div>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
          {liveHandles===null&&<div style={{marginBottom:10,fontSize:10,color:S.muted}}>Comprobando cuáles ya existen en la tienda…</div>}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="mt" />
          <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))',gap:8,maxHeight:500,overflowY:'auto',padding:4}}>
            {results.map((r,i)=>(
              <div key={i} style={{background:S.surf,border:`1px solid ${r._error?S.danger:r._draft?'#ff8800':S.border}`,borderRadius:3,overflow:'hidden',opacity:r._draft?0.7:1}}>
                <div style={{position:'relative',paddingBottom:'100%',background:'#1a1a2e'}}>
                  {r._coverUrl
                    ? <img src={r._coverUrl} alt="" style={{position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'cover'}} onError={e=>e.target.style.display='none'} />
                    : <div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',fontSize:24}}>🎵</div>
                  }
                  {r._tracks?.length>0 && <div style={{position:'absolute',bottom:4,left:4,background:'rgba(0,0,0,0.75)',borderRadius:2,fontSize:8,color:S.accent,padding:'2px 6px'}}>▶ {r._tracks.length}</div>}
                  {r._draft && <div style={{position:'absolute',top:4,left:4,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>DRAFT</div>}
                  {!r._coverUrl && !r._draft && <div style={{position:'absolute',top:4,right:4,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>NO IMG</div>}
                  {r._error && <div style={{position:'absolute',bottom:4,right:4,background:S.danger,borderRadius:2,fontSize:7,color:'#fff',padding:'2px 5px',fontWeight:700}}>ERR</div>}
                </div>
                <div style={{padding:'8px 8px 6px'}}>
                  <div style={{fontSize:9,color:S.muted,fontFamily:'monospace',marginBottom:2}}>{r._catno}</div>
                  <div style={{fontSize:10,fontWeight:700,color:S.text,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._title||r._catno}</div>
                  <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._artist||'—'}</div>
                  <div style={{fontSize:10,color:S.accent,marginTop:3,fontWeight:700}}>€{r['Variant Price']}</div>
                  {r._error && <div style={{fontSize:8,color:S.danger,marginTop:4,lineHeight:1.4}}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>
          <div style={{marginTop:14,display:'flex',justifyContent:'flex-end'}}>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── RUSH HOUR IMPORTER ─────────────────────────────────────────
// Combines 2 sources to build the Shopify CSV:
//   1. Order JSON (from the bookmarklet) → catno, qty, dealerPrice, slug,
//      artist, title, label, format, barcode, tag, release, tracks[],
//      description, artworkUrl, snippetsUrl. Everything that used to come
//      from the invoice PDF is now read straight from the order page DOM.
//   2. ZIPs (artwork + snippets, 2 per release) → cover image + audio MP3s,
//      uploaded to R2.
//
// JSON / ZIP matching: by slug. The bookmarklet records each release's slug
// (from /record/vinyl/<slug>); the ZIPs are named
// "artwork_<slug>_<DD-MM-YYYY>_<HHMM>.zip" and "snippets_<slug>_..." but
// slug normalization in the filename varies — sometimes hyphens, sometimes
// underscores, sometimes a different word ("dismantled-juice" →
// "dismantled_into_juice"). We match by stripping prefix/suffix and
// comparing as alphanumeric-only with subset-in-either-direction.
//
// Five product policy decisions (frozen 2026-05-09):
//   D1. Tag policy is label-only (`label:<name>`) plus genre tags from the
//       JSON `tag` field (Rush Hour assigns one or two tags per release —
//       e.g. "House\nDetroit" → ["House","Detroit"]). No operational
//       `rushhour` tag is exposed to customers.
//   D2. Cover image comes from the artwork ZIP (every Rush Hour release
//       carries one — `album_cover.jpg`). No fallback needed in practice.
//   D3. Audio tracks come from the snippets ZIP (typically 2-4 MP3s per
//       release, side-ordered by the leading "a1/a2/b1/b2" naming). Track
//       NAMES come from the JSON `tracks[]` array, which the bookmarklet
//       extracted from the product page in vinyl side order.
//   D4. Year comes from the JSON `release` field ("W 07 - 2023" → 2023).
//   D5. Format-driven weight: 12" → 500g, 2LP → 900g, 3LP → 1300g, 7" → 180g.

function RushHourImporter() {
  const [jsonFile, setJsonFile]     = useState(null);
  const [zipFiles, setZipFiles]     = useState([]); // raw File[]
  const [orderItems, setOrderItems] = useState([]); // [{catno, slug, qty, dealerPrice, ...}]
  const [zipIndex, setZipIndex]     = useState({}); // slugNorm → {artwork:File, snippets:File}
  const [status, setStatus]   = useState('idle');
  const [progress, setProgress] = useState({ done:0, total:0, current:'' });
  const [results, setResults] = useState([]);
  const [error, setError]     = useState('');
  const [margin, setMargin]   = useState(60);
  const [liveHandles, setLiveHandles] = useState(null);   // null = sin consultar
  const [documento, setDocumento] = useState(null);       // {tipo, numero} del orderNumber
  const jsonRef = useRef(null);
  const zipRef  = useRef(null);

  // ── JSON PARSER ───────────────────────────────────────────────
  // Bookmarklet output:
  //   { orderNumber: "1778948",
  //     items: [
  //       { catno, label, artist, title, slug, productUrl, format, barcode,
  //         dealerPrice, qty, total,
  //         nodeId, artworkUrl, snippetsUrl, h1Title,
  //         tag, release, sku, tracks: [...], description }
  //     ] }
  async function parseOrderJSON(file) {
    const text = await file.text();
    let data;
    try { data = JSON.parse(text); }
    catch (e) { throw new Error('Invalid JSON: ' + e.message); }
    const arr = Array.isArray(data) ? data
              : Array.isArray(data.items) ? data.items
              : [];
    if (!arr.length) throw new Error('No items found in JSON');
    // Filter out malformed rows (need at least slug + dealerPrice + qty)
    const valid = arr.filter(it => it.slug && it.dealerPrice > 0 && it.qty > 0);
    if (!valid.length) throw new Error('JSON has no items with slug + dealerPrice + qty');
    const numero = !Array.isArray(data) && /^\d+$/.test(String(data.orderNumber || '')) ? String(data.orderNumber) : '';
    Object.defineProperty(valid, '_documento', { value: numero ? { tipo: 'factura', etiqueta: 'pedido', numero: claveDocumento('RH', numero) } : null, enumerable: false });
    return valid;
  }

  // Normalize catno for matching across JSON ↔ ZIP filename.
  // The bookmarklet now writes ZIP files as "artwork_<CATNOSAFE>.zip" and
  // "snippets_<CATNOSAFE>.zip" where CATNOSAFE = uppercase alphanumeric only.
  // Examples: "WPH LP 004" → "WPHLP004", "RHMC 006-1" → "RHMC0061",
  // "FARO 153LP" → "FARO153LP". This makes JSON↔ZIP matching deterministic
  // and survives Rush Hour's SEO slug rewrites (the URL slug doesn't always
  // agree with the title-derived ZIP slug).
  const normCatno = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  // ── ZIP INDEXER ───────────────────────────────────────────────
  // Filename pattern (deterministic since bookmarklet rev 2):
  //   "artwork_WPHLP004.zip"
  //   "snippets_RHMC0061.zip"
  function buildZipIndex(files, jsonItems) {
    const catnoToFiles = {};
    for (const it of jsonItems) {
      const k = normCatno(it.catno);
      if (k) catnoToFiles[k] = { artwork: null, snippets: null, _catno: it.catno };
    }
    for (const f of files) {
      const m = f.name.match(/^(artwork|snippets)_([A-Z0-9]+)\.zip$/i);
      if (!m) continue;
      const kind = m[1].toLowerCase();
      const zipCatno = m[2].toUpperCase();
      if (catnoToFiles[zipCatno]) {
        if (kind === 'artwork')  catnoToFiles[zipCatno].artwork  = f;
        if (kind === 'snippets') catnoToFiles[zipCatno].snippets = f;
      }
    }
    return catnoToFiles;
  }

  // ── DERIVATIONS ───────────────────────────────────────────────
  // Year from JSON `release` field. Examples: "W 07 - 2023" / "Week 03 / 2024".
  function yearFromRelease(release) {
    const m = String(release || '').match(/(20\d{2}|19\d{2})/);
    return m ? parseInt(m[1], 10) : '';
  }


  // Genre tags from JSON `tag` field. Rush Hour stacks tags newline-separated
  // ("House\nDetroit"). We split, trim, dedupe.
  function genresFromTag(tag) {
    if (!tag) return [];
    const out = new Set();
    for (const piece of String(tag).split(/[\n,;/]/)) {
      const t = piece.trim();
      if (t) out.add(t);
    }
    return Array.from(out);
  }

  // ── INPUT HANDLERS ────────────────────────────────────────────
  const onJson = async (file) => {
    if (!file) return;
    setError(''); setStatus('parsing');
    try {
      const items = await parseOrderJSON(file);
      setOrderItems(items);
      setDocumento(items._documento ? { ...items._documento, placeholder: 'RH-…' } : null);
      setJsonFile(file.name);
      setStatus('idle');
    } catch (e) {
      setError('JSON parse error: ' + e.message); setStatus('idle');
    }
  };

  const assignZips = (filesList) => {
    const arr = [...filesList].filter(f => /\.zip$/i.test(f.name));
    setZipFiles(prev => {
      const existing = new Set(prev.map(f => f.name));
      return [...prev, ...arr.filter(f => !existing.has(f.name))];
    });
  };

  // Recompute ZIP index when either input changes
  useEffect(() => {
    if (!zipFiles.length || !orderItems.length) {
      setZipIndex({});
      return;
    }
    setZipIndex(buildZipIndex(zipFiles, orderItems));
  }, [zipFiles, orderItems]);

  // ── PROCESSING PIPELINE ───────────────────────────────────────
  const process = async () => {
    if (!orderItems.length) { setError('Need order JSON first'); return; }
    setError(''); setStatus('processing'); setResults([]);
    try {
      setProgress({ done:0, total:0, current:'Comprobando la tienda…' });
      setLiveHandles(null);
      const vivos = await cargarEnTienda();
      setLiveHandles(vivos);
      const JSZip = await loadJSZip();
      const total = orderItems.length;
      const processed = [];

      for (let i = 0; i < orderItems.length; i++) {
        const meta = orderItems[i];
        const catno = meta.catno || '';
        setProgress({ done:i, total, current:`${catno} — preparing…` });

        const qty = meta.qty || 1;
        const dealerPrice = meta.dealerPrice;
        const rawPrice = dealerPrice * (1 + margin / 100);
        const price = (Math.ceil(rawPrice) - 0.01).toFixed(2);

        const artist = (meta.artist || '').trim();
        const title  = (meta.title  || '').trim() || catno;
        const label  = (meta.label  || '').trim();
        const year   = yearFromRelease(meta.release);
        const grams  = gramosDesdeFormato(meta.format, title);   // regla comun (vinyl-weight.mjs)
        const desc   = (meta.description || '').trim();
        const slug   = meta.slug || '';
        const catnoKey = normCatno(catno);
        const handle = catno.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'') || slug || 'unknown';
        const safeKey = catno.replace(/[^A-Za-z0-9_-]+/g,'-').replace(/-+/g,'-').replace(/^-|-$/g,'') || slug;

        // ── COVER (artwork ZIP → R2) ──────────────────────────
        let coverUrl = '';
        let itemError = '';
        const zipPair = zipIndex[catnoKey];
        const artworkZip = zipPair?.artwork;
        if (artworkZip) {
          try {
            setProgress({ done:i, total, current:`${catno} — extracting artwork…` });
            const zip = await JSZip.loadAsync(artworkZip);
            const files = Object.values(zip.files).filter(f => !f.dir);
            const imgFiles = files.filter(f => /\.(jpg|jpeg|png|webp)$/i.test(f.name));
            const real = imgFiles.find(f => /album_cover|front|cover|sleeve/i.test(f.name));
            const coverFile = real || imgFiles[0];
            if (coverFile) {
              setProgress({ done:i, total, current:`${catno} — uploading cover…` });
              const blob = await coverFile.async('blob');
              const ext  = (coverFile.name.match(/\.([a-z0-9]+)$/i) || [,'jpg'])[1].toLowerCase();
              const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
              coverUrl = await uploadToR2(blob, `covers/${safeKey}.${ext}`, mime);
            }
          } catch (e) { itemError = 'Artwork: ' + e.message; }
        }

        // ── COVER FALLBACK: coverImageUrl from product page ───
        // For releases where Rush Hour has no "Download Artwork" file but the
        // product page does show a cover inline (objectstore.true.nl, ~285x285).
        // The bookmarklet records this URL on each item.
        //
        // We can't fetch objectstore.true.nl directly from the browser — they
        // don't return CORS headers. Use the worker's mirror endpoint, which
        // does the fetch server-side and stores the image straight into R2.
        // Allowlist enforced server-side; see worker MIRROR_ALLOWED_HOSTS.
        if (!coverUrl && meta.coverImageUrl) {
          try {
            setProgress({ done:i, total, current:`${catno} — fetching inline cover…` });
            // Pick extension from URL (usually .jpg.webp or .jpg). Default to .jpg.
            const ext = (meta.coverImageUrl.match(/\.(jpe?g|png|webp)(?:[?#]|$)/i) || [,'jpg'])[1].toLowerCase();
            const r = await fetchAdmin(`${WORKER_URL}?action=mirror`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: meta.coverImageUrl, key: `covers/${safeKey}.${ext}` }),
            });
            const d = await r.json();
            if (r.ok && d.url) {
              coverUrl = d.url;
              itemError = ''; // clear any prior "Artwork:" error if fallback succeeded
            } else if (!itemError) {
              itemError = 'Cover fallback: ' + (d.error || `HTTP ${r.status}`);
            }
          } catch (e) { if (!itemError) itemError = 'Cover fallback: ' + e.message; }
        }

        if (!coverUrl && !itemError) itemError = 'No artwork available';

        // ── AUDIO (snippets ZIP → R2 per track) ───────────────
        const tracks = [];
        const snippetsZip = zipPair?.snippets;
        if (snippetsZip) {
          try {
            setProgress({ done:i, total, current:`${catno} — extracting snippets…` });
            const zip = await JSZip.loadAsync(snippetsZip);
            const files = Object.values(zip.files).filter(f => !f.dir);
            const audioFiles = files
              .filter(f => /\.(mp3|wav|flac|aac|ogg|m4a)$/i.test(f.name))
              .sort((a, b) => a.name.localeCompare(b.name));

            const jsonTracks = Array.isArray(meta.tracks) ? meta.tracks : [];
            for (let a = 0; a < audioFiles.length; a++) {
              const af = audioFiles[a];
              const safeFilename = af.name.split('/').pop().replace(/[^A-Za-z0-9._-]+/g, '-');
              setProgress({ done:i, total, current:`${catno} — audio ${a+1}/${audioFiles.length}…` });
              const blob = await af.async('blob');
              const url = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              const trackName = (jsonTracks[a] || '').trim()
                || af.name.split('/').pop().replace(/\.[^.]+$/, '').replace(/^[ab]\d+[\s_.\-]*/i, '');
              tracks.push({ name: trackName, url });
            }
          } catch (e) { if (!itemError) itemError = 'Snippets: ' + e.message; }
        } else if (!itemError) {
          itemError = 'No snippets ZIP';
        }

        // ── TAGS (D1) ────────────────────────────────────────
        const genres = genresFromTag(meta.tag);
        // Escribia `source:mt`, que es el de Mother Tongue. Este es Rush Hour.
        const tagParts = ['vinyl', 'source:rh'];
        if (label) tagParts.push(tagSello(label));
        tagParts.push(...tagsDeGenero((genres || []).join(', '), { sku: catno, title }).tags);
        if (year) tagParts.push(String(year));
        const shopifyTags = tagParts.join(', ');

        // ── BUILD CSV ROW ────────────────────────────────────
        const descHtml  = buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes: desc });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}<\/script>` : '';

        processed.push({
          _catno: catno, _title: title, _artist: artist, _alreadyLive: estaEnTienda(vivos, catno),
          _coverUrl: coverUrl, _tracks: tracks, _error: itemError,
          _draft: false,
          'Handle': handle,
          'Title': title,
          'Body (HTML)': `${descHtml}${audioHtml}`,
          'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl',
          'Type': '',
          'Tags': shopifyTags,
          'Published': 'TRUE',
          'Option1 Name':'Title','Option1 Value':'Default Title','Option1 Linked To':'',
          'Option2 Name':'','Option2 Value':'','Option2 Linked To':'',
          'Option3 Name':'','Option3 Value':'','Option3 Linked To':'',
          'Variant SKU': catno,
          'Variant Grams': grams,
          'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': String(qty),
          'Variant Inventory Policy': 'continue',
          'Variant Fulfillment Service': 'manual',
          'Variant Price': price,
          'Variant Compare At Price': '',
          'Variant Requires Shipping': 'TRUE',
          'Variant Taxable': 'TRUE',
          'Unit Price Total Measure':'','Unit Price Total Measure Unit':'',
          'Unit Price Base Measure':'','Unit Price Base Measure Unit':'',
          // Solo un EAN/UPC valido. `meta.sku` es el ID interno de la tienda de Rush
          // Hour (p. ej. 144160): como barcode llegaba a Google y eBay como GTIN.
          'Variant Barcode': eanDeDistribuidor(meta.barcode),
          'Image Src': coverUrl,
          'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE','SEO Title':'','SEO Description':'',
          'Variant Image':'','Variant Weight Unit':'kg',
          'Variant Tax Code':'','Cost per item': dealerPrice.toFixed(2),
          'Status':'active',
        });
        setProgress({ done:i+1, total, current:'' });
      }
      setResults(processed);
      autoRecomputeEntities('Rush Hour');
      setStatus('review');
    } catch (e) {
      setError(e.message); setStatus('idle');
    }
  };


  const downloadCSV = async () => {
    // Antes de nada: sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    // Los discos en tienda no viajan: Add stock y Completar media.
    const kept = results.filter(r => !r._alreadyLive);
    if (!kept.length) { alert('No hay CSV que generar: todos los discos ya están en la tienda. Usa Add stock y Completar media.'); return; }
    const ent = await withEntityColumns(kept);
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    // El documento ya da cantidad a estos SKUs: que Add stock no la sume otra vez.
    if (!(await anotarCsvEnLibroDeStock({ documento, source: 'rh', filas: kept }))) return;
    const CSV_KEYS = rows.length ? Object.keys(rows[0]).filter(k => !k.startsWith('_')) : [];
    const lines = [
      CSV_KEYS.join(','),
      ...rows.map(row => CSV_KEYS.map(h => `"${String(row[h]||'').replace(/"/g,'""')}"`).join(','))
    ];
        await descargarCsvDeImporter(lines.join('\n'), 'rushhour_shopify_import.csv', 'rh');
  };

  // ── DERIVED STATS ─────────────────────────────────────────────
  const pct = progress.total ? Math.round((progress.done/progress.total)*100) : 0;
  const matchedBoth = Object.values(zipIndex).filter(v => v.artwork && v.snippets).length;

  // ── RENDER ────────────────────────────────────────────────────
  return (
    <div>
      <p style={{fontSize:10,color:S.muted,margin:'0 0 14px',lineHeight:1.6}}>
        Drop the order JSON (from the bookmarklet) and all artwork+snippets
        ZIPs. The JSON carries dealer prices, quantities, and metadata —
        catnos match JSON↔ZIPs to attach covers and audio. Builds the Shopify
        CSV in one pass.
      </p>

      <div
        onDragOver={e=>e.preventDefault()}
        onDrop={e=>{
          e.preventDefault();
          const fl = [...e.dataTransfer.files];
          const json = fl.find(f => /\.json$/i.test(f.name));
          if (json) onJson(json);
          assignZips(fl);
        }}
        style={{
          border:`2px dashed ${(jsonFile||zipFiles.length)?S.accent:S.border}`,
          borderRadius:3, padding:'20px', textAlign:'center', marginBottom:14,
          transition:'border 0.15s'
        }}
      >
        <div style={{fontSize:28,marginBottom:6}}>💎</div>
        <div style={{fontSize:11,color:(jsonFile||zipFiles.length)?S.accent:S.muted,fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:10}}>
          Rush Hour · Drop order JSON + ZIPs
        </div>
        <div style={{display:'flex',gap:8,justifyContent:'center',flexWrap:'wrap'}}>
          <input ref={jsonRef} type="file" accept=".json" style={{display:'none'}} onChange={e=>{if(e.target.files[0])onJson(e.target.files[0]);e.target.value='';}} />
          <input ref={zipRef}  type="file" accept=".zip"  multiple style={{display:'none'}} onChange={e=>{assignZips(e.target.files);e.target.value='';}} />
          <button onClick={()=>jsonRef.current.click()}
            style={{background:jsonFile?S.accent:S.border,border:'none',color:jsonFile?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {jsonFile?`✓ ${jsonFile}`:'+ Order JSON'}
          </button>
          <button onClick={()=>zipRef.current.click()}
            style={{background:zipFiles.length?S.accent:S.border,border:'none',color:zipFiles.length?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}
          </button>
          {zipFiles.length>0&&<button onClick={()=>setZipFiles([])} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'6px 10px',borderRadius:2,fontFamily:'inherit'}}>Clear ZIPs</button>}
        </div>
      </div>

      {(orderItems.length>0 || zipFiles.length>0) && status==='idle' && (
        <div style={{marginBottom:12,fontSize:10,color:S.muted,display:'flex',gap:16,flexWrap:'wrap',padding:'8px 14px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4}}>
          <span>JSON items: <b style={{color:S.text}}>{orderItems.length}</b></span>
          {orderItems.length>0 && zipFiles.length>0 && (
            <>
              <span>ZIPs: <b style={{color:S.text}}>{zipFiles.length}</b> ({matchedBoth} pairs)</span>
              <span>Catnos matched: <b style={{color: matchedBoth===orderItems.length ? S.accent : '#ff8800'}}>{matchedBoth}/{orderItems.length}</b></span>
            </>
          )}
        </div>
      )}

      {orderItems.length>0 && status==='idle' && (
        <div style={{display:'flex',gap:12,alignItems:'center',marginBottom:12,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:10,color:S.muted}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(parseFloat(e.target.value)||60)}
              style={{width:70,padding:'5px 8px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,color:S.text,fontFamily:'monospace',fontSize:12,textAlign:'center',outline:'none'}} />
          </div>
          <span style={{fontSize:9,color:S.muted}}>
            e.g. €8.10 × {(1+margin/100).toFixed(2)} = €{(8.10*(1+margin/100)).toFixed(2)} → €{(Math.ceil(8.10*(1+margin/100))-0.01).toFixed(2)}
          </span>
          <div style={{flex:1}}/>
          <Btn ch={`🚀 Process ${orderItems.length} releases`} onClick={process} full />
        </div>
      )}

      {status==='processing' && (
        <div style={{padding:14,background:S.bg,borderRadius:2,border:`1px solid ${S.border}`,marginBottom:12}}>
          <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
            <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>PROCESSING…</span>
            <span style={{fontSize:10,color:S.muted}}>{progress.done} / {progress.total} · {pct}%</span>
          </div>
          <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden',marginBottom:8}}>
            <div style={{height:'100%',background:S.accent,width:`${pct}%`,transition:'width 0.3s'}} />
          </div>
          {progress.current && <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>→ {progress.current}</div>}
        </div>
      )}

      {error && (
        <div style={{marginBottom:12,padding:10,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger}}>{error}</div>
      )}

      {status==='review' && results.length>0 && (
        <div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,flexWrap:'wrap',gap:8}}>
            <div>
              <span style={{fontSize:11,color:S.accent,fontWeight:700}}>✓ {results.length} releases</span>
              <span style={{fontSize:9,color:S.muted,marginLeft:10}}>
                {results.filter(r=>r._coverUrl).length} covers · {results.filter(r=>r._tracks?.length>0).length} audio
                {results.filter(r=>r._error).length>0 ? ` · ${results.filter(r=>r._error).length} errors` : ''}
              </span>
            </div>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
          {liveHandles===null&&<div style={{marginBottom:10,fontSize:10,color:S.muted}}>Comprobando cuáles ya existen en la tienda…</div>}
          <EnTiendaBloque results={results} live={liveHandles} documento={documento} source="rh" />
          <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))',gap:8,maxHeight:500,overflowY:'auto',padding:4}}>
            {results.map((r,i)=>(
              <div key={i} style={{background:S.surf,border:`1px solid ${r._error?S.danger:S.border}`,borderRadius:3,overflow:'hidden'}}>
                <div style={{position:'relative',paddingBottom:'100%',background:'#1a1a2e'}}>
                  {r._coverUrl
                    ? <img src={r._coverUrl} alt="" style={{position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'cover'}} onError={e=>e.target.style.display='none'} />
                    : <div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',fontSize:24}}>🎵</div>
                  }
                  {r._tracks?.length>0 && <div style={{position:'absolute',bottom:4,left:4,background:'rgba(0,0,0,0.75)',borderRadius:2,fontSize:8,color:S.accent,padding:'2px 6px'}}>▶ {r._tracks.length}</div>}
                  {!r._coverUrl && <div style={{position:'absolute',top:4,right:4,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>NO IMG</div>}
                  {r._error && <div style={{position:'absolute',bottom:4,right:4,background:S.danger,borderRadius:2,fontSize:7,color:'#fff',padding:'2px 5px',fontWeight:700}}>ERR</div>}
                </div>
                <div style={{padding:'8px 8px 6px'}}>
                  <div style={{fontSize:9,color:S.muted,fontFamily:'monospace',marginBottom:2}}>{r._catno}</div>
                  <div style={{fontSize:10,fontWeight:700,color:S.text,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._title||r._catno}</div>
                  <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._artist||'—'}</div>
                  <div style={{fontSize:10,color:S.accent,marginTop:3,fontWeight:700}}>€{r['Variant Price']}</div>
                  {r._error && <div style={{fontSize:8,color:S.danger,marginTop:4,lineHeight:1.4}}>{r._error}</div>}
                </div>
              </div>
            ))}
          </div>
          <div style={{marginTop:14,display:'flex',justifyContent:'flex-end'}}>
            <BotonCsvImporter results={results} onClick={downloadCSV} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── ADMIN PANEL ────────────────────────────────────────────────
// ── INSTAGRAM STORIES GENERATOR ────────────────────────────────
// Builds a 3-shot Instagram Story for a release:
//   Shot 1 — cover + kick-synced waveform (audio 0:00–0:05)
//   Shot 2 — artist photo (Spotify) + editable quote (audio 0:05–0:10)
//   Shot 3 — House Only logo + title + "Tap to shop →" (audio 0:10–0:15)
// Audio is always the store's own R2 snippet (curated highlight). Spotify is
// used ONLY to fetch the artist press photo for Shot 2.
//
// PHASE 1 (this commit): release search + pick + load raw materials into a
// preview panel. No canvas/MP4 yet — that's a later phase. This proves the
// data pipeline (Shopify search → cover, audio snippets, description, artist
// photo from Spotify) before we build rendering on top of it.
// ── KICK DETECTION (Stories Shot 1) ────────────────────────────
// Analyzes an audio snippet to find the kick drum and score how strong/steady
// its 4/4 is. For a house music store, we want Shot 1 to feature the track with
// the best four-to-the-floor — "people expect that from House Only."
//
// How it works: decode the audio, run it through a low-pass filter (~120Hz) to
// isolate the kick band, then find energy peaks (onsets). Score combines:
//   - presence: is there real low-end energy at all? (rules out beatless intros)
//   - regularity: are the kicks evenly spaced? (a steady 4/4 scores high)
//   - tempo fit: ~115-130 BPM (house range) scores highest
// Returns { kicks:[seconds], score:0-100, bpm } — or score 0 on no clear kick.
async function analyzeKicks(audioUrl) {
  try {
    const resp = await fetch(audioUrl);
    if (!resp.ok) return { kicks: [], score: 0, bpm: 0, error: `fetch ${resp.status}` };
    const arrayBuf = await resp.arrayBuffer();
    const AC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    // Decode with a temporary online context (decodeAudioData needs one).
    const tmpCtx = new (window.AudioContext || window.webkitAudioContext)();
    const audioBuf = await tmpCtx.decodeAudioData(arrayBuf.slice(0));
    tmpCtx.close();

    const duration = audioBuf.duration;
    const sampleRate = audioBuf.sampleRate;
    // Render through a BANDPASS centered on the kick body (~45-100Hz) to reduce
    // overlap with sustained bass lines that share the low-end. A lowpass alone
    // (old approach) let bass notes through and made the pulse fire on bass.
    const offline = new AC(1, Math.ceil(duration * sampleRate), sampleRate);
    const src = offline.createBufferSource();
    src.buffer = audioBuf;
    const hp = offline.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 45;    // cut sub-rumble below the kick fundamental
    hp.Q.value = 0.7;
    const lp = offline.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 130;   // kick body extends to ~120-150Hz; widen to catch it
    lp.Q.value = 0.7;
    src.connect(hp);
    hp.connect(lp);
    lp.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    const data = rendered.getChannelData(0);

    // Energy envelope in ~10ms windows.
    const win = Math.floor(sampleRate * 0.01);
    const env = [];
    for (let i = 0; i < data.length; i += win) {
      let sum = 0;
      for (let j = i; j < i + win && j < data.length; j++) sum += data[j] * data[j];
      env.push(Math.sqrt(sum / win));
    }
    if (!env.length) return { kicks: [], score: 0, bpm: 0 };
    const maxEnv = Math.max(...env);
    if (maxEnv < 0.005) return { kicks: [], score: 0, bpm: 0 }; // basically silent low-end

    // ONSET DETECTION (transient, not energy level). A kick is a SUDDEN RISE in
    // low-band energy — a sharp attack. A sustained bass note has high but FLAT
    // energy (its flux is ~0 once sounding), so it won't trigger. We compute the
    // positive energy flux (rise vs the previous window) and pick peaks in THAT,
    // not in raw energy. This is what stops the pulse firing on bass lines.
    const flux = [0];
    for (let i = 1; i < env.length; i++) flux.push(Math.max(0, env[i] - env[i - 1]));
    const maxFlux = Math.max(...flux);
    if (maxFlux < 0.002) return { kicks: [], score: 0, bpm: 0, kickStrength: 0, energy: 0 };
    // Threshold on the RISE, plus require the absolute energy to be substantial
    // (so we don't catch tiny rises in quiet passages).
    const fluxThresh = maxFlux * 0.30;   // moderate threshold; grid filter below cleans the rest
    const energyFloor = maxEnv * 0.20;   // body requirement
    const minGapWins = Math.floor(0.12 / 0.01); // 120ms min between kicks
    const kicks = [];
    let lastIdx = -minGapWins;
    for (let i = 1; i < flux.length - 1; i++) {
      const isRisePeak = flux[i] >= fluxThresh && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1];
      const hasBody = env[i] >= energyFloor || (env[i + 1] || 0) >= energyFloor;
      if (isRisePeak && hasBody && (i - lastIdx) >= minGapWins) {
        kicks.push(i * 0.01);
        lastIdx = i;
      }
    }
    if (kicks.length < 3) return { kicks, score: kicks.length ? 15 : 0, bpm: 0, kickStrength: 0, energy: 0 };

    // Intervals between kicks → tempo + a sanity check on steadiness.
    const intervals = [];
    for (let i = 1; i < kicks.length; i++) intervals.push(kicks[i] - kicks[i - 1]);
    const meanInt = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    const variance = intervals.reduce((a, b) => a + (b - meanInt) ** 2, 0) / intervals.length;
    const cv = meanInt > 0 ? Math.sqrt(variance) / meanInt : 1; // lower = steadier

    // Raw BPM, then TEMPO FOLDING: hi-hats/claps/off-beats can double the
    // detected rate (e.g. 240bpm = real 120). Fold anything >150 down by halving
    // until it lands in the house-realistic 90-150 range. Also fold very low
    // (half-time detections) up.
    let bpm = meanInt > 0 ? Math.round(60 / meanInt) : 0;
    while (bpm > 150) bpm = Math.round(bpm / 2);
    while (bpm > 0 && bpm < 90) bpm = bpm * 2;

    // GRID FILTER — the raw detector is intentionally generous (it over-detects:
    // hi-hats, bass transients, ghost notes). Rather than fight the threshold,
    // we keep only detections that land ON the beat grid. Build a grid from the
    // folded BPM (beat = 60/bpm seconds), then for each grid slot keep the
    // single strongest nearby detection (within ±35% of a beat). This collapses
    // ~575 noisy onsets down to the ~50-70 real kicks aligned to the pulse, so
    // the cover punches exactly on the four-to-the-floor.
    let gridKicks = kicks;
    if (bpm >= 90 && bpm <= 150 && kicks.length > 6) {
      const beat = 60 / bpm;                       // seconds per beat
      const tol = beat * 0.35;                     // how close to a grid slot counts
      const start = kicks[0];
      const end = kicks[kicks.length - 1];
      // Strength of a detection ≈ the low-band energy at its window.
      const strengthAt = (t) => env[Math.round(t / 0.01)] || 0;
      const snapped = [];
      for (let g = start; g <= end + beat; g += beat) {
        // candidates near this grid slot
        let best = null, bestS = -1;
        for (const k of kicks) {
          if (Math.abs(k - g) <= tol) {
            const s = strengthAt(k);
            if (s > bestS) { bestS = s; best = k; }
          }
        }
        if (best != null && (snapped.length === 0 || best - snapped[snapped.length - 1] > beat * 0.5)) {
          snapped.push(best);
        }
      }
      if (snapped.length >= 4) gridKicks = snapped;
    }

    // SCORING — for a House Only story we want the track that HITS HARDEST with
    // a solid 4/4, not the most skeletal/clean one. So we reward kick strength
    // and overall energy, and treat steadiness as a pass/fail floor rather than
    // the dominant factor (the old scoring favored sparse dubs — wrong).
    //
    // kickStrength: how punchy the kick band is (peak low-end amplitude).
    const kickStrength = Math.min(1, maxEnv / 0.18);
    // energy: overall RMS of the low-passed signal = how much "drive"/density.
    const meanEnv = env.reduce((a, b) => a + b, 0) / env.length;
    const energy = Math.min(1, meanEnv / 0.06);
    // steadyFloor: 1 if it holds a recognizable 4/4 (cv reasonably low), else
    // scaled down. Acts as a gate, not the main driver.
    const steadyFloor = cv < 0.45 ? 1 : Math.max(0.4, 1 - (cv - 0.45));
    // tempoInRange: small bonus for sitting in the house pocket once folded.
    const tempoInRange = bpm >= 110 && bpm <= 132 ? 1 : (bpm >= 100 && bpm <= 140 ? 0.6 : 0.2);

    // Final: punch (45) + energy (35) + tempo pocket (20), all gated by steadiness.
    const score = Math.round((kickStrength * 45 + energy * 35 + tempoInRange * 20) * steadyFloor);
    return { kicks: gridKicks, rawKicks: kicks, env, winSec: 0.01, score: Math.min(100, score), bpm, kickStrength: Math.round(kickStrength * 100), energy: Math.round(energy * 100) };
  } catch (e) {
    return { kicks: [], score: 0, bpm: 0, kickStrength: 0, energy: 0, error: e?.message || 'analyze failed' };
  }
}

// Analyze all snippets for a release and pick the one with the strongest 4/4.
// Returns { tracks:[{name,url,score,bpm,kicks}], bestIndex }.
async function pickBestTrack(tracks) {
  const analyzed = [];
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (!t || !t.url) { analyzed.push({ ...t, origIndex: i, score: 0, bpm: 0, kicks: [], kickStrength: 0, energy: 0 }); continue; }
    const a = await analyzeKicks(t.url);
    analyzed.push({ ...t, origIndex: i, score: a.score, bpm: a.bpm, kicks: a.kicks, rawKicks: a.rawKicks || [], env: a.env || [], winSec: a.winSec || 0.01, kickStrength: a.kickStrength || 0, energy: a.energy || 0 });
  }
  // B-intermediate: sort by score descending so the punchiest tracks rise to the
  // top as a triage aid. The top one is pre-selected as a SOFT suggestion (no
  // authoritative "best" label) — Eduardo's ear makes the final call.
  analyzed.sort((a, b) => b.score - a.score);
  const bestIndex = 0; // after sort, the strongest is first
  return { tracks: analyzed, bestIndex };
}

// ── SHOT 1 CANVAS (Stories) ────────────────────────────────────
// Renders Shot 1 at 1080x1920 (story vertical): cover full-bleed, House Only
// system overlay (logo, catno/label/title), a reactive waveform, and — the
// signature touch — the cover PUNCHES 1-2% on each detected kick. Plays the
// chosen snippet and animates in sync using the kicks[] timestamps from the
// analysis. This is preview-only (4A-2); MP4 export is Phase 5.
//
// Cover image is loaded with crossOrigin='anonymous' so the canvas stays
// untainted — required for the later MP4 export. R2 now serves permissive CORS
// (configured today), so this works for both cover and audio.
function Shot1Canvas({ release, track }) {
  const canvasRef = useRef(null);
  const audioRef  = useRef(null);
  const rafRef    = useRef(null);
  const coverImgRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);

  const W = 1080, H = 1920;
  // SYNTHETIC PULSE — the detected kick timestamps proved unreliable (low-end
  // energy is a continuous mass in mastered house, not clean peaks). Instead we
  // drive the cover punch from a perfectly regular four-to-the-floor grid: use
  // the detected BPM IF it lands in the believable house range (115-128),
  // otherwise fall back to a steady 120. Result: a clean, danceable pulse every
  // time, no fragile detection.
  const detectedBpm = track?.bpm || 0;
  const pulseBpm = (detectedBpm >= 115 && detectedBpm <= 128) ? detectedBpm : 120;
  const beatSec = 60 / pulseBpm;

  // Load the cover once (crossOrigin for untainted canvas).
  useEffect(() => {
    setReady(false);
    coverImgRef.current = null;
    const url = coverSrc(release?.coverUrl);
    if (!url) { drawFrame(0, 1); return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => { coverImgRef.current = img; setReady(true); drawFrame(0, 1); };
    img.onerror = () => { coverImgRef.current = null; setReady(true); drawFrame(0, 1); };
    img.src = url;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [release?.coverUrl, track?.url]);

  // Punch factor at time t: 1.0 baseline, spiking right on each synthetic beat,
  // decaying over ~160ms for a sharp, dry hit (not a soft throb).
  const punchAt = (t) => {
    const phase = t % beatSec;        // time since the last beat
    if (phase < 0.16) {
      const p = 1 - phase / 0.16;     // linear decay over 160ms
      return 1 + p * 0.025;           // up to +2.5%
    }
    return 1;
  };

  const drawFrame = (t, scaleOverride) => {
    const cv = canvasRef.current; if (!cv) return;
    const ctx = cv.getContext('2d');
    const scale = scaleOverride != null ? scaleOverride : punchAt(t);

    // Background black.
    ctx.fillStyle = '#080808';
    ctx.fillRect(0, 0, W, H);

    // Cover: square, centered horizontally, upper-middle. Punch scales it.
    const img = coverImgRef.current;
    const coverSize = W * 0.70;
    const cx = W / 2, cy = H * 0.32;
    const s = coverSize * scale;
    if (img) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.drawImage(img, -s / 2, -s / 2, s, s);
      ctx.restore();
    } else {
      ctx.fillStyle = '#1a1a2e';
      ctx.fillRect(cx - s / 2, cy - s / 2, s, s);
    }

    // Logo top-left.
    ctx.textBaseline = 'top';
    ctx.font = '900 44px Inter, sans-serif';
    ctx.fillStyle = '#efefef';
    ctx.fillText('HOUSE', 60, 70);
    ctx.fillStyle = '#c8ff00';
    ctx.fillText('ONLY', 60, 116);

    // Catno top-right (mono).
    ctx.font = '500 26px "JetBrains Mono", monospace';
    ctx.fillStyle = '#585858';
    ctx.textAlign = 'right';
    ctx.fillText(`${release?.catalog || ''}`, W - 60, 80);
    ctx.textAlign = 'left';

    // Waveform band low on the frame, pulsing on kicks.
    const wfY = H * 0.56, wfH = 80, bars = 60, gap = 6;
    const bw = (W - 120 - gap * (bars - 1)) / bars;
    for (let i = 0; i < bars; i++) {
      const base = Math.abs(Math.sin(i * 0.5) * Math.cos(i * 0.3));
      const h = (12 + base * 60) * (scale > 1.001 ? 1 + (scale - 1) * 6 : 1);
      ctx.fillStyle = '#c8ff00';
      ctx.globalAlpha = 0.35 + base * 0.5;
      ctx.fillRect(60 + i * (bw + gap), wfY + (wfH - h) / 2, bw, h);
    }
    ctx.globalAlpha = 1;

    // Label / title / artist anchored bottom.
    let by = H * 0.64;
    ctx.font = '700 22px Inter, sans-serif';
    ctx.fillStyle = '#585858';
    ctx.fillText((release?.label || '').toUpperCase(), 60, by);
    by += 40;
    ctx.font = '800 56px Inter, sans-serif';
    ctx.fillStyle = '#efefef';
    // Wrap title if long.
    const title = release?.title || '';
    const maxW = W - 120;
    let line = '', yy = by;
    const words = title.split(' ');
    for (const w of words) {
      const test = line ? line + ' ' + w : w;
      if (ctx.measureText(test).width > maxW && line) { ctx.fillText(line, 60, yy); yy += 64; line = w; }
      else line = test;
    }
    ctx.fillText(line, 60, yy);
    by = yy + 64;
    ctx.font = '500 30px Inter, sans-serif';
    ctx.fillStyle = '#585858';
    ctx.fillText(release?.artist || '', 60, by);
  };

  // Animation loop while playing.
  const loop = () => {
    const a = audioRef.current;
    if (a) drawFrame(a.currentTime);
    rafRef.current = requestAnimationFrame(loop);
  };

  const togglePlay = () => {
    const a = audioRef.current; if (!a) return;
    if (playing) {
      a.pause(); setPlaying(false);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      drawFrame(a.currentTime || 0, 1);
    } else {
      a.currentTime = 0;
      a.play().then(() => {
        setPlaying(true);
        rafRef.current = requestAnimationFrame(loop);
      }).catch(() => {});
    }
  };

  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  return (
    <div>
      <canvas
        ref={canvasRef}
        width={W}
        height={H}
        style={{ width: 240, height: 427, borderRadius: 4, border: `1px solid ${S.border}`, background: S.bg, display: 'block' }}
      />
      <audio ref={audioRef} src={track?.url || ''} crossOrigin="anonymous" preload="auto" onEnded={() => { setPlaying(false); if (rafRef.current) cancelAnimationFrame(rafRef.current); }} />
      <button onClick={togglePlay} disabled={!track?.url} style={{ marginTop: 10, width: 240, background: playing ? S.border : S.accent, color: playing ? S.text : '#080808', border: 'none', borderRadius: 2, cursor: track?.url ? 'pointer' : 'not-allowed', fontSize: 10, fontWeight: 800, letterSpacing: 1.5, textTransform: 'uppercase', padding: '9px 0' }}>
        {playing ? '■ Stop preview' : '▶ Preview Shot 1'}
      </button>
      <div style={{ fontSize: 9, color: S.accent, marginTop: 6, letterSpacing: 1, textTransform: 'uppercase', fontWeight: 700 }}>
        Pulse {pulseBpm} bpm {pulseBpm === detectedBpm ? '(detected)' : '(fixed)'}
      </div>
    </div>
  );
}

// ── SHOT 2 CANVAS (Stories) ────────────────────────────────────
// Renders the knowledge line at 1080x1920 in the House Only system. Editorial
// reveal: the line wraps into rows and each row fades+slides in, staggered,
// over the first ~2.5s — then holds. Black background, the words are the hero.
// Preview-only (no audio here; audio is continuous and assembled in Phase 5).
function Shot2Canvas({ release, line }) {
  const canvasRef = useRef(null);
  const rafRef = useRef(null);
  const startRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const W = 1080, H = 1920;
  const text = (line || '').trim();
  // Match the exporter: duration depends on the line length (reveal + read).
  const DUR = (() => {
    try {
      const mc = document.createElement('canvas').getContext('2d');
      return shot2Layout(mc, W, H, text).dur;
    } catch { return 5.0; }
  })();

  // Wrap the line into rows at a given font size, returns array of strings.
  const wrapText = (ctx, str, font, maxW) => {
    ctx.font = font;
    const words = str.split(/\s+/);
    const rows = [];
    let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (ctx.measureText(test).width > maxW && cur) { rows.push(cur); cur = w; }
      else cur = test;
    }
    if (cur) rows.push(cur);
    return rows;
  };

  const drawFrame = (elapsed) => {
    const cv = canvasRef.current; if (!cv) return;
    const ctx = cv.getContext('2d');
    // Background: near-black with a very subtle vertical gradient.
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0c0c0c');
    g.addColorStop(1, '#060606');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Logo top, signature size.
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = '900 40px Inter, sans-serif';
    ctx.fillStyle = '#efefef';
    ctx.fillText('HOUSE', 70, 90);
    ctx.fillStyle = '#c8ff00';
    ctx.fillText('ONLY', 70, 134);

    // Knowledge line — top-anchored, adaptive font, revealed by row.
    // Uses the shared shot2Layout so the preview matches the export exactly.
    const L = shot2Layout(ctx, W, H, text);
    const { rows, fontSize, font, beat, cadence, startY, lineH } = L;

    ctx.font = font;
    ctx.textAlign = 'left';
    rows.forEach((row, i) => {
      const rowStart = beat + i * cadence;     // first line at beat 1 (0.5s)
      const dt = elapsed - rowStart;
      // Fade-in over ~0.35s.
      const fade = Math.max(0, Math.min(1, dt / 0.35));
      const alpha = 1 - Math.pow(1 - fade, 2); // easeOut
      // Subtle punch: scale 1.03 → 1.0 over 150ms right as the line lands.
      let punch = 1;
      if (dt >= 0 && dt < 0.15) punch = 1.03 - 0.03 * (dt / 0.15);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#efefef';
      const cyRow = startY + i * lineH;
      ctx.save();
      // Scale around the row's left-center for the punch.
      ctx.translate(80, cyRow + fontSize * 0.4);
      ctx.scale(punch, punch);
      ctx.fillText(row, 0, -fontSize * 0.4);
      ctx.restore();
    });
    ctx.globalAlpha = 1;

    // Context line at the bottom: artist · catalog (muted, mono). Lands one
    // half-bar after the last line.
    const metaStart = beat + rows.length * cadence;
    const ctxAlpha = Math.max(0, Math.min(1, (elapsed - metaStart) / 0.5));
    ctx.globalAlpha = ctxAlpha;
    ctx.font = '500 30px "JetBrains Mono", monospace';
    ctx.fillStyle = '#585858';
    ctx.textAlign = 'left';
    const meta = [release?.artist, release?.catalog].filter(Boolean).join('  ·  ');
    ctx.fillText(meta, 80, H - 540);
    ctx.globalAlpha = 1;
  };

  const loop = () => {
    const elapsed = (performance.now() - startRef.current) / 1000;
    drawFrame(elapsed);
    if (elapsed < DUR) rafRef.current = requestAnimationFrame(loop);
    else setPlaying(false);
  };

  const play = () => {
    if (playing) {
      setPlaying(false);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      drawFrame(DUR); // settle to final
      return;
    }
    startRef.current = performance.now();
    setPlaying(true);
    rafRef.current = requestAnimationFrame(loop);
  };

  // Draw the final (fully-revealed) frame on mount / when the line changes.
  useEffect(() => { drawFrame(DUR); if (rafRef.current) cancelAnimationFrame(rafRef.current); setPlaying(false); /* eslint-disable-next-line */ }, [text, release?.catalog]);
  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  return (
    <div>
      <canvas ref={canvasRef} width={W} height={H} style={{ width: 240, height: 427, borderRadius: 4, border: `1px solid ${S.border}`, background: S.bg, display: 'block' }} />
      <button onClick={play} disabled={!text} style={{ marginTop: 10, width: 240, background: playing ? S.border : S.accent, color: playing ? S.text : '#080808', border: 'none', borderRadius: 2, cursor: text ? 'pointer' : 'not-allowed', fontSize: 10, fontWeight: 800, letterSpacing: 1.5, textTransform: 'uppercase', padding: '9px 0' }}>
        {playing ? '■ Replaying…' : '▶ Preview Shot 2'}
      </button>
      {!text && <div style={{ fontSize: 8, color: '#ff8800', marginTop: 6, letterSpacing: 1, textTransform: 'uppercase' }}>Generate & pick a knowledge line first</div>}
    </div>
  );
}

// ── SHOT 3 CTA (Stories) ───────────────────────────────────────
// Cierre del ultimo plano, elegido en StoriesGenerator: 'follow' (por
// defecto), 'bio' (discos que se quieren vender) o 'none' (sin texto, solo el
// sticker de enlace). Una sola funcion para preview y export, que asi no
// divergen. y=1440: bajo la linea del catalogo (~1321) y por encima de la
// zona que tapa la interfaz de Reels (caption/usuario, y>~1500). El pulso a
// 120 BPM sale solo de `elapsed`, asi que el export es determinista.
const IG_HANDLE = '@onlyhouseonly';
const STORY_CTA_KEY = 'houseonly_story_cta';
const STORY_CTA_MODES = [
  { id: 'follow', label: 'Seguir' },
  { id: 'bio',    label: 'Link in bio' },
  { id: 'none',   label: 'Ninguno' },
];
function drawShot3Cta(ctx, W, H, mode, elapsed) {
  const text = mode === 'follow' ? `FOLLOW ${IG_HANDLE.toUpperCase()}`
             : mode === 'bio'    ? 'LINK IN BIO'
             : '';
  if (!text) return;
  const beatSec = 0.5; // 120 BPM
  const phase = (elapsed || 0) % beatSec;
  const scale = phase < 0.16 ? 1 + (1 - phase / 0.16) * 0.04 : 1;
  ctx.save();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  let fs = 56;
  ctx.font = `900 ${fs}px Inter, sans-serif`;
  while (fs > 36 && ctx.measureText(text).width > W - 160) { fs -= 2; ctx.font = `900 ${fs}px Inter, sans-serif`; }
  ctx.translate(W / 2, 1440 * (H / 1920));
  ctx.scale(scale, scale);
  ctx.fillStyle = '#c8ff00';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

// ── SHOT 3 CANVAS (Stories) ────────────────────────────────────
// The closing brand shot at 1080x1920: HOUSE ONLY logo as the hero, the
// cover, title/artist/catalog, and the CTA chosen in StoriesGenerator
// (drawShot3Cta). Preview-only; exDrawShot3 mirrors it for the export.
function Shot3Canvas({ release, ctaMode }) {
  const canvasRef = useRef(null);
  const rafRef = useRef(null);
  const startRef = useRef(0);
  const coverImgRef = useRef(null);
  const [playing, setPlaying] = useState(false);
  const W = 1080, H = 1920;
  const DUR = 5.0;
  const beatSec = 60 / 120; // 120 BPM

  useEffect(() => {
    coverImgRef.current = null;
    const url = coverSrc(release?.coverUrl);
    if (url) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => { coverImgRef.current = img; drawFrame(0); };
      img.onerror = () => { coverImgRef.current = null; drawFrame(0); };
      img.src = url;
    } else { drawFrame(0); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [release?.coverUrl]);

  const drawFrame = (elapsed) => {
    const cv = canvasRef.current; if (!cv) return;
    const ctx = cv.getContext('2d');
    const g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0c0c0c'); g.addColorStop(1, '#060606');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

    // HOUSE ONLY logo — large but secondary (cover is the protagonist).
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 92px Inter, sans-serif';
    ctx.fillStyle = '#efefef';
    ctx.fillText('HOUSE', W / 2, H * 0.14);
    ctx.fillStyle = '#c8ff00';
    ctx.fillText('ONLY', W / 2, H * 0.14 + 92);

    // Cover — protagonist: large, centered upper-middle (~56% width).
    const cs = W * 0.56;
    const cxv = W / 2, cyv = H * 0.44;
    const img = coverImgRef.current;
    if (img) {
      ctx.drawImage(img, cxv - cs / 2, cyv - cs / 2, cs, cs);
    } else {
      ctx.fillStyle = '#1a1a2e';
      ctx.fillRect(cxv - cs / 2, cyv - cs / 2, cs, cs);
    }

    // Title / artist / catalog under the cover.
    let ty = cyv + cs / 2 + 64;
    ctx.fillStyle = '#efefef';
    ctx.font = '800 52px Inter, sans-serif';
    ctx.fillText(release?.title || '', W / 2, ty);
    ty += 62;
    ctx.fillStyle = '#9a9a9a';
    ctx.font = '500 36px Inter, sans-serif';
    ctx.fillText(release?.artist || '', W / 2, ty);
    ty += 48;
    ctx.fillStyle = '#585858';
    ctx.font = '500 28px "JetBrains Mono", monospace';
    ctx.fillText(release?.catalog || '', W / 2, ty);

    drawShot3Cta(ctx, W, H, ctaMode, elapsed);
  };

  const loop = () => {
    const elapsed = (performance.now() - startRef.current) / 1000;
    drawFrame(elapsed);
    if (elapsed < DUR) rafRef.current = requestAnimationFrame(loop);
    else { setPlaying(false); drawFrame(0); }
  };

  // Cambiar el cierre redibuja el fotograma quieto.
  useEffect(() => {
    if (!playing) drawFrame(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ctaMode]);

  const play = () => {
    if (playing) { setPlaying(false); if (rafRef.current) cancelAnimationFrame(rafRef.current); drawFrame(0); return; }
    startRef.current = performance.now();
    setPlaying(true);
    rafRef.current = requestAnimationFrame(loop);
  };

  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  return (
    <div>
      <canvas ref={canvasRef} width={W} height={H} style={{ width: 240, height: 427, borderRadius: 4, border: `1px solid ${S.border}`, background: S.bg, display: 'block' }} />
      <button onClick={play} style={{ marginTop: 10, width: 240, background: playing ? S.border : S.accent, color: playing ? S.text : '#080808', border: 'none', borderRadius: 2, cursor: 'pointer', fontSize: 10, fontWeight: 800, letterSpacing: 1.5, textTransform: 'uppercase', padding: '9px 0' }}>
        {playing ? '■ Stop' : '▶ Preview Shot 3'}
      </button>
    </div>
  );
}

// ── STORY EXPORT (Phase 5) ─────────────────────────────────────
// Pure draw functions (ctx, W, H, data, t) that replicate each shot's render.
// The preview components keep their own draw logic untouched; these mirror it
// so the master export canvas can draw all three shots on one 15s timeline
// without disturbing what already works.

function exDrawShot1(ctx, W, H, release, coverImg, t) {
  const beatSec = 0.5; // 120 BPM pulse for the cover punch
  const phase = t % beatSec;
  const scale = phase < 0.16 ? 1 + (1 - phase / 0.16) * 0.025 : 1;
  ctx.fillStyle = '#080808'; ctx.fillRect(0, 0, W, H);
  // Cover lifted slightly (center at 0.35H) so the waveform + info below it all
  // finish above the sticker lane (~y1450). The bottom band is left clear for
  // the Instagram link sticker, which is visible across all 3 shots.
  const coverSize = W * 0.70, cx = W / 2, cy = H * 0.32, s = coverSize * scale;
  if (coverImg) { ctx.save(); ctx.translate(cx, cy); ctx.drawImage(coverImg, -s/2, -s/2, s, s); ctx.restore(); }
  else { ctx.fillStyle = '#1a1a2e'; ctx.fillRect(cx - s/2, cy - s/2, s, s); }
  ctx.textBaseline = 'top'; ctx.textAlign = 'left';
  ctx.font = '900 44px Inter, sans-serif'; ctx.fillStyle = '#efefef'; ctx.fillText('HOUSE', 60, 70);
  ctx.fillStyle = '#c8ff00'; ctx.fillText('ONLY', 60, 116);
  ctx.font = '500 26px "JetBrains Mono", monospace'; ctx.fillStyle = '#585858';
  ctx.textAlign = 'right'; ctx.fillText(`${release?.catalog || ''}`, W - 60, 80); ctx.textAlign = 'left';
  const wfY = H * 0.56, wfH = 80, bars = 60, gap = 6;
  const bw = (W - 120 - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i++) {
    const base = Math.abs(Math.sin(i * 0.5) * Math.cos(i * 0.3));
    const h = (12 + base * 60) * (scale > 1.001 ? 1 + (scale - 1) * 6 : 1);
    ctx.fillStyle = '#c8ff00'; ctx.globalAlpha = 0.35 + base * 0.5;
    ctx.fillRect(60 + i * (bw + gap), wfY + (wfH - h) / 2, bw, h);
  }
  ctx.globalAlpha = 1;
  let by = H * 0.64;
  ctx.font = '700 22px Inter, sans-serif'; ctx.fillStyle = '#585858';
  ctx.fillText((release?.label || '').toUpperCase(), 60, by);
  by += 40; ctx.font = '800 56px Inter, sans-serif'; ctx.fillStyle = '#efefef';
  const title = release?.title || '', maxW = W - 120;
  let line = '', yy = by;
  for (const w of title.split(' ')) {
    const test = line ? line + ' ' + w : w;
    if (ctx.measureText(test).width > maxW && line) { ctx.fillText(line, 60, yy); yy += 64; line = w; }
    else line = test;
  }
  ctx.fillText(line, 60, yy); by = yy + 64;
  ctx.font = '500 30px Inter, sans-serif'; ctx.fillStyle = '#585858';
  ctx.fillText(release?.artist || '', 60, by);
}

// Shot 2 layout + timing. The knowledge line varies in length, so Shot 2 must
// last long enough to reveal every line AND leave time to read the full text.
// We wrap the text exactly as exDrawShot2 draws it, reveal one line per beat
// (1s, on the 120 BPM grid — the rhythm Eduardo likes), then hold the complete
// text for a read pause proportional to its length. Returns { rows, fontSize,
// font, beat, cadence, dur }. `measureCtx` is any 2D context for text metrics.
function shot2Layout(measureCtx, W, H, text) {
  text = (text || '').trim();
  const maxW = W - 160;
  // Vertical area for the line: below the logo (~220) down to above the meta
  // row (~H-220). The text is anchored to the TOP of this band (not centered),
  // so long phrases grow downward into the full available space instead of
  // overflowing off-screen.
  const topY = 300;
  const bottomY = H - 580;   // text ends ~y1340; the band below is the sticker lane (clear in all 3 shots)
  const availH = bottomY - topY;
  // Pick the largest font (from a preferred ladder) at which the wrapped text
  // fits availH. Long phrases automatically use a smaller size so every line
  // shows; short phrases stay big and punchy.
  const sizes = [80, 72, 64, 58, 52, 46, 42, 38];
  let chosen = sizes[sizes.length - 1], rows = [];
  for (const fs of sizes) {
    measureCtx.font = `800 ${fs}px Inter, sans-serif`;
    const words = text.split(/\s+/); const r = []; let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (measureCtx.measureText(test).width > maxW && cur) { r.push(cur); cur = w; }
      else cur = test;
    }
    if (cur) r.push(cur);
    const lineH = fs * 1.3;
    if (r.length * lineH <= availH) { chosen = fs; rows = r; break; }
    chosen = fs; rows = r; // keep last (smallest) if none fit
  }
  const fontSize = chosen;
  const font = `800 ${fontSize}px Inter, sans-serif`;
  const lineH = fontSize * 1.3;
  const beat = 0.5;                 // 120 BPM
  const cadence = 1.0;              // one line per half-bar (constant — no compression)
  const lastLineStart = beat + (rows.length - 1) * cadence;
  const revealDone = lastLineStart + 0.35;            // last line finished fading in
  // Read pause after the full text is on screen: hold for 4s so the viewer can
  // actually read the whole knowledge line before cutting to Shot 3. (Reading
  // also happens progressively as each line lands, but the last line needs real
  // dwell time — 1s felt far too fast on first play.)
  const readPause = 4.0;
  const dur = Math.min(25, Math.max(5, revealDone + readPause));
  return { rows, fontSize, font, beat, cadence, dur, startY: topY, lineH };
}

function exDrawShot2(ctx, W, H, release, lineText, elapsed) {
  const text = (lineText || '').trim();
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#0c0c0c'); g.addColorStop(1, '#060606');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';
  ctx.font = '900 40px Inter, sans-serif'; ctx.fillStyle = '#efefef'; ctx.fillText('HOUSE', 70, 90);
  ctx.fillStyle = '#c8ff00'; ctx.fillText('ONLY', 70, 134);
  const maxW = W - 160;
  const L = shot2Layout(ctx, W, H, text);
  const { rows, fontSize, font, beat, cadence, startY, lineH } = L;
  ctx.font = font;
  ctx.textAlign = 'left';
  rows.forEach((row, i) => {
    const rowStart = beat + i * cadence, dt = elapsed - rowStart;
    const fade = Math.max(0, Math.min(1, dt / 0.35));
    const alpha = 1 - Math.pow(1 - fade, 2);
    let punch = 1; if (dt >= 0 && dt < 0.15) punch = 1.03 - 0.03 * (dt / 0.15);
    ctx.globalAlpha = alpha; ctx.fillStyle = '#efefef';
    const cyRow = startY + i * lineH;
    ctx.save(); ctx.translate(80, cyRow + fontSize * 0.4); ctx.scale(punch, punch);
    ctx.fillText(row, 0, -fontSize * 0.4); ctx.restore();
  });
  ctx.globalAlpha = 1;
  const metaStart = beat + rows.length * cadence;
  const ctxAlpha = Math.max(0, Math.min(1, (elapsed - metaStart) / 0.5));
  ctx.globalAlpha = ctxAlpha;
  ctx.font = '500 30px "JetBrains Mono", monospace'; ctx.fillStyle = '#585858'; ctx.textAlign = 'left';
  ctx.fillText([release?.artist, release?.catalog].filter(Boolean).join('  ·  '), 80, H - 540);
  ctx.globalAlpha = 1;
}

function exDrawShot3(ctx, W, H, release, coverImg, elapsed, ctaMode) {
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, '#0c0c0c'); g.addColorStop(1, '#060606');
  ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  // Logo: large but secondary (the cover is the protagonist of the close).
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = '900 92px Inter, sans-serif'; ctx.fillStyle = '#efefef'; ctx.fillText('HOUSE', W/2, H*0.14);
  ctx.fillStyle = '#c8ff00'; ctx.fillText('ONLY', W/2, H*0.14 + 92);
  // Cover: protagonist — large, centered in the upper-middle.
  const cs = W * 0.56, cxv = W/2, cyv = H*0.44;
  if (coverImg) ctx.drawImage(coverImg, cxv - cs/2, cyv - cs/2, cs, cs);
  else { ctx.fillStyle = '#1a1a2e'; ctx.fillRect(cxv - cs/2, cyv - cs/2, cs, cs); }
  // Title / artist / catalog under the cover.
  let ty = cyv + cs/2 + 64;
  ctx.fillStyle = '#efefef'; ctx.font = '800 52px Inter, sans-serif'; ctx.fillText(release?.title || '', W/2, ty);
  ty += 62; ctx.fillStyle = '#9a9a9a'; ctx.font = '500 36px Inter, sans-serif'; ctx.fillText(release?.artist || '', W/2, ty);
  ty += 48; ctx.fillStyle = '#585858'; ctx.font = '500 28px "JetBrains Mono", monospace'; ctx.fillText(release?.catalog || '', W/2, ty);
  drawShot3Cta(ctx, W, H, ctaMode, elapsed);
}

// Todo <audio> que carga snippets de R2 lleva crossOrigin="anonymous": si una
// copia sin CORS (el reproductor de preview) queda en la cache HTTP y el
// elemento con crossOrigin la reutiliza, Web Audio recibe ceros y la story sale
// muda (sospecha con WPA-4/ UR-079, sin confirmar en consola). El query da al
// export su propia entrada de cache: no reutiliza una copia sin CORS de una
// sesion anterior a este cambio.
function exportAudioSrc(url) {
  if (!url) return '';
  return url + (url.includes('?') ? '&' : '?') + 'wa=1';
}

// StoryExporter — master 15s timeline: Shot1 (0-5s), Shot2 (5-10s), Shot3
// (10-15s), with the chosen track's audio playing under it. Records the canvas
// + audio via MediaRecorder to a WebM and downloads it. (MP4 conversion is 5B.)
// Also copies the product URL to the clipboard for the Instagram link sticker.
function StoryExporter({ release, track, line, ctaMode, onExported }) {
  const canvasRef = useRef(null);
  const audioRef = useRef(null);
  const coverImgRef = useRef(null);
  const recRef = useRef(null);
  const rafRef = useRef(null);
  const [status, setStatus] = useState('idle'); // idle | preparing | recording | done | error
  const [msg, setMsg] = useState('');
  const W = 1080, H = 1920, SHOT = 5;
  // Shot 2 duration depends on the knowledge line's length (reveal + read time).
  // Compute it once from the layout helper using an offscreen measuring context.
  const shot2Dur = (() => {
    try {
      const mc = document.createElement('canvas').getContext('2d');
      return shot2Layout(mc, W, H, line).dur;
    } catch { return 5; }
  })();
  const SHOT2_END = SHOT + shot2Dur;       // Shot 2 runs [SHOT, SHOT2_END)
  const TOTAL = SHOT2_END + SHOT;          // Shot 3 is a fixed 5s after Shot 2

  useEffect(() => {
    const url = coverSrc(release?.coverUrl);
    if (!url) { coverImgRef.current = null; return; }
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = () => { coverImgRef.current = img; };
    img.onerror = () => { coverImgRef.current = null; };
    img.src = url;
  }, [release?.coverUrl]);

  const drawAt = (ctx, elapsed) => {
    if (elapsed < SHOT) exDrawShot1(ctx, W, H, release, coverImgRef.current, elapsed);
    else if (elapsed < SHOT2_END) exDrawShot2(ctx, W, H, release, line, elapsed - SHOT);
    else exDrawShot3(ctx, W, H, release, coverImgRef.current, elapsed - SHOT2_END, ctaMode);
  };

  const copyProductUrl = async () => {
    // Real product route is https://houseonly.store/products/{slug}/ — build it
    // robustly (strip leading/trailing slashes and a leading "products/").
    let s = (release?.slug || release?.handle || '').trim();
    s = s.replace(/^\/+/, '').replace(/\/+$/, '').replace(/^products\//, '');
    const url = s ? `https://houseonly.store/products/${s}/` : 'https://houseonly.store';
    try { await navigator.clipboard.writeText(url); } catch {}
    return url;
  };

  const exportStory = async () => {
    setStatus('preparing'); setMsg('Setting up…');
    const cv = canvasRef.current;
    const ctx = cv.getContext('2d');

    // Audio is optional. When the release has a snippet we route the <audio>
    // element through Web Audio and mix it into the recording. When it doesn't,
    // we record the canvas video only (silent WebM) — Instagram's own audio can
    // be added after upload.
    const hasAudio = !!track?.url;
    let ac = null, dest = null;
    const canvasStream = cv.captureStream(30);
    const streamTracks = [...canvasStream.getVideoTracks()];

    if (hasAudio) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ac = new AC();
      const a = audioRef.current;
      a.currentTime = 0;
      let srcNode;
      try { srcNode = ac.createMediaElementSource(a); } catch (e) { setStatus('error'); setMsg('Audio routing failed: ' + (e?.message||'')); return; }
      dest = ac.createMediaStreamDestination();
      srcNode.connect(dest);
      // (Intentionally NOT connecting to ac.destination — we don't need to blast
      // the audio out loud during export; the recording captures it from dest.)
      streamTracks.push(...dest.stream.getAudioTracks());
    }

    // Combine canvas video + (optional) audio into one stream.
    const mixed = new MediaStream(streamTracks);

    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : 'video/webm';
    const rec = new MediaRecorder(mixed, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    recRef.current = rec;
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      const blob = new Blob(chunks, { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      const aTag = document.createElement('a');
      const safe = (release?.catalog || 'story').replace(/[^a-z0-9]+/gi, '-');
      aTag.href = url; aTag.download = `houseonly-${safe}.webm`;
      document.body.appendChild(aTag); aTag.click(); aTag.remove();
      const purl = await copyProductUrl();
      try { if (ac) ac.close(); } catch {}
      setStatus('done'); setMsg(`Done — WebM downloaded · product URL copied: ${purl}${hasAudio ? '' : ' · (silent — add audio in Instagram)'}`);
      if (onExported) onExported({ release, ctaMode });
    };

    // Go: start audio (if any) + recorder, drive the canvas for the full length.
    setStatus('recording'); setMsg(`Recording ${TOTAL.toFixed(1)}s…`);
    const a = audioRef.current;
    if (hasAudio) { await ac.resume(); a.play().catch(()=>{}); }
    const start = performance.now();
    rec.start();
    const loop = () => {
      const elapsed = (performance.now() - start) / 1000;
      if (elapsed >= TOTAL) { drawAt(ctx, TOTAL - 0.001); if (hasAudio) a.pause(); rec.stop(); return; }
      drawAt(ctx, elapsed);
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
  };

  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  const busy = status === 'preparing' || status === 'recording';
  return (
    <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${S.border}` }}>
      <div style={{ fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700, marginBottom:8 }}>Export — full story</div>
      <canvas ref={canvasRef} width={W} height={H} style={{ display: 'none' }} />
      <audio ref={audioRef} src={exportAudioSrc(track?.url)} crossOrigin="anonymous" preload="auto" />
      <button onClick={exportStory} disabled={busy || !line} style={{ width: 260, background: busy ? S.border : S.accent, color: busy ? S.muted : '#080808', border: 'none', borderRadius: 2, cursor: busy ? 'wait' : 'pointer', fontSize: 11, fontWeight: 800, letterSpacing: 1.5, textTransform: 'uppercase', padding: '12px 0' }}>
        {status === 'recording' ? 'Recording 15s…' : status === 'preparing' ? 'Preparing…' : '⬇ Export story (WebM)'}
      </button>
      {!line && <div style={{ fontSize: 9, color: '#ff8800', marginTop: 8, letterSpacing: 1, textTransform: 'uppercase' }}>Pick a knowledge line first</div>}
      {msg && <div style={{ fontSize: 10, color: status === 'error' ? S.danger : status === 'done' ? S.accent : S.muted, marginTop: 8, lineHeight: 1.5 }}>{msg}</div>}
      <div style={{ fontSize: 9, color: S.muted, marginTop: 8, lineHeight: 1.6 }}>
        Records the 3 shots{track?.url ? ' with the track audio' : ' (silent — no snippet for this release)'} (length varies with the knowledge line). Downloads a WebM and copies the product URL. Upload to Google Drive → phone → Instagram{ctaMode === 'bio' ? ' and put the product URL in your bio (the close says LINK IN BIO)' : ', then add a link sticker below the close'}{track?.url ? '' : ', and add audio in the app'}.
      </div>
    </div>
  );
}

function StoriesGenerator() {
  const [query, setQuery]       = useState('');
  const [results, setResults]   = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchErr, setSearchErr] = useState('');
  // Seed list = newest-first catalogue read straight off the Storefront
  // `products` connection. Deliberately NOT the `search` endpoint: Shopify's
  // search index is eventually consistent and lags hours behind a fresh import
  // (verificado 2026-09-10: 15 de las 18 altas del dia no estaban indexadas, y
  // la misma consulta devolvia resultado o nada segun la replica). Con el
  // buscador como unica via, un disco recien importado era imposible de elegir
  // aqui. `products` lo trae en el momento.
  const [seed, setSeed]               = useState([]);
  const [seedCursor, setSeedCursor]   = useState(null);
  const [seedMore, setSeedMore]       = useState(false);
  const [seedLoading, setSeedLoading] = useState(false);
  const [seedErr, setSeedErr]         = useState('');
  const [selected, setSelected] = useState(null);   // the picked release (parseProduct shape)
  // Shot 2 = AI-generated "knowledge line": genuine musical context, not
  // marketing bluff. We fetch 3 options from the worker's story-context
  // endpoint (Anthropic), Eduardo picks one and can edit it before export.
  const [ctxOptions, setCtxOptions] = useState([]);   // 3 generated lines
  const [ctxChosen, setCtxChosen]   = useState('');   // the selected/edited line
  const [ctxLoading, setCtxLoading] = useState(false);
  const [ctxErr, setCtxErr]         = useState('');
  // Optional steer for the generator: your instruction is sent ALONGSIDE the
  // track metadata (augment, not replace) so Claude writes the 3 lines with
  // your angle in mind (e.g. "focus on the Detroit lineage").
  const [ctxPrompt, setCtxPrompt]   = useState('');
  // Fully manual path: write your own blurb and it goes straight to Shot 2,
  // bypassing Claude entirely. Whatever lands in ctxChosen is what exports, so
  // a manual blurb simply overrides the generated one.
  const [manualBlurb, setManualBlurb] = useState('');
  // Shot 1 = cover + kick-synced waveform. We analyze every snippet on pick,
  // auto-select the one with the strongest 4/4 (house store = four-to-the-floor),
  // and keep its kick timestamps for the waveform pulse (canvas comes in 4A-2).
  const [kickAnalysis, setKickAnalysis] = useState(null);   // {tracks:[{...,score,bpm,kicks}], bestIndex}
  const [kickLoading, setKickLoading]   = useState(false);
  // Cierre del Shot 3 (drawShot3Cta). Se recuerda entre sesiones.
  const [ctaMode, setCtaMode] = useState(() => {
    try { const v = localStorage.getItem(STORY_CTA_KEY); return STORY_CTA_MODES.some(m => m.id === v) ? v : 'follow'; } catch { return 'follow'; }
  });
  useEffect(() => { try { localStorage.setItem(STORY_CTA_KEY, ctaMode); } catch { /* modo privado */ } }, [ctaMode]);
  // Feed de la pagina publica /ig (link de la bio). Se lee del worker sin
  // auth; anadir y quitar van con el secreto de admin (fetchAdmin). El GET
  // lleva cache de 60 s, asi que tras escribir se usa la lista que devuelve el
  // POST y la carga inicial va con cache-buster.
  const [igFeed, setIgFeed] = useState(null);       // null = cargando
  const [igMsg, setIgMsg]   = useState('');
  const [igBusy, setIgBusy] = useState(false);
  useEffect(() => {
    fetch(`${WORKER_URL}?action=ig-feed&t=${Date.now()}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(d => setIgFeed(d.items || []))
      .catch(e => { setIgFeed([]); setIgMsg(`No se pudo leer el link in bio: ${e.message}`); });
  }, []);
  const igWrite = async (action, body, okMsg) => {
    setIgBusy(true);
    try {
      const r = await fetchAdmin(`${WORKER_URL}?action=${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setIgFeed(d.items || []);
      setIgMsg(okMsg);
    } catch (e) {
      setIgMsg(`Link in bio: ${e.message}`);
    } finally {
      setIgBusy(false);
    }
  };
  const igAdd = (r) => {
    if (!r?.handle) { setIgMsg('Link in bio: este disco no trae handle de Shopify.'); return Promise.resolve(); }
    return igWrite('ig-feed-add', { handle: r.handle, sku: r.catalog || '', title: r.title || '', artist: r.artist || '' }, 'Añadido al link in bio');
  };
  const [chosenTrack, setChosenTrack]   = useState(null);   // index into analyzed tracks

  // Debounced server-side search over the WHOLE catalog (reuses the same
  // Storefront `search` endpoint the storefront uses). We don't auto-fire on
  // every keystroke beyond a small debounce to avoid hammering Shopify.
  const searchTimer = useRef(null);
  const runSearch = (term) => {
    setQuery(term);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (!term.trim()) { setResults([]); setSearchErr(''); return; }
    searchTimer.current = setTimeout(async () => {
      setSearching(true); setSearchErr('');
      try {
        const { products } = await fetchShopifyProductSearch({ searchTerm: term.trim() });
        setResults(products);
      } catch (e) {
        setSearchErr('Search failed: ' + (e?.message || 'unknown error'));
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 300);
  };

  // Newest-first seed, paginated. fetchShopifyProducts con sus valores por
  // defecto (forthcoming:false, dnb:false) aplica EXACTAMENTE las mismas
  // exclusiones que runSearch anade a mano —`-tag:'forthcoming'` y todos los
  // DNB_TAGS— asi que las dos vias nunca discrepan sobre lo que el picker
  // puede ensenar.
  const loadSeed = useCallback(async (cursor = null) => {
    setSeedLoading(true); setSeedErr('');
    try {
      const { products, hasNextPage, endCursor } = await fetchShopifyProducts({
        cursor, sortKey: 'CREATED_AT', reverse: true,
      });
      setSeed(prev => (cursor ? [...prev, ...products] : products));
      setSeedCursor(endCursor);
      setSeedMore(hasNextPage);
    } catch (e) {
      setSeedErr('Could not load the newest releases: ' + (e?.message || 'unknown error'));
    } finally {
      setSeedLoading(false);
    }
  }, []);

  useEffect(() => { loadSeed(null); }, [loadSeed]);

  // When a release is picked: load it and clear any previous knowledge line.
  // No artist photo, no hunting — Shot 2 is the AI-generated knowledge line.
  const pickRelease = async (r) => {
    setSelected(r);
    setCtxOptions([]); setCtxChosen(''); setCtxErr(''); setCtxPrompt(''); setManualBlurb('');
    setKickAnalysis(null); setChosenTrack(null);
    // Analyze all snippets for their 4/4 kick and auto-pick the strongest.
    const tracks = (r.tracks || []).filter(t => t && t.url);
    if (tracks.length) {
      setKickLoading(true);
      try {
        const result = await pickBestTrack(tracks);
        setKickAnalysis(result);
        setChosenTrack(result.bestIndex);
      } catch (e) {
        setKickAnalysis({ tracks: tracks.map(t => ({ ...t, score: 0, bpm: 0, kicks: [] })), bestIndex: 0, error: e?.message });
        setChosenTrack(0);
      } finally {
        setKickLoading(false);
      }
    }
  };

  // Generate 3 knowledge-line options from the worker's story-context endpoint
  // (Anthropic). Genuine musical context, anti-bluff. Eduardo picks/edits.
  const generateContext = async () => {
    if (!selected) return;
    setCtxLoading(true); setCtxErr(''); setCtxOptions([]);
    try {
      const res = await fetchAdmin(`${WORKER_URL}?action=story-context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          artist: selected.artist || '',
          title: selected.title || '',
          label: selected.label || '',
          catalog: selected.catalog || '',
          genre: selected.genre || '',
          year: selected.year || '',
          description: selected.desc || '',
          tracks: (selected.tracks || []).map(t => t && t.name).filter(Boolean),
          prompt: ctxPrompt.trim(),   // optional steer — augments the metadata above
        }),
      });
      const data = await res.json();
      if (data && Array.isArray(data.options) && data.options.length) {
        setCtxOptions(data.options);
        setCtxChosen(data.options[0]);
      } else {
        // The worker sends a friendly `hint` + `retryable` for transient
        // overload/rate-limit (429/529). Prefer that over the raw error code.
        const friendly = data?.hint
          ? data.hint
          : data?.retryable
            ? 'Anthropic is busy — wait a moment and press Generate again.'
            : (data?.error ? `Generation failed: ${data.error}` : 'No lines generated.');
        setCtxErr(friendly);
      }
    } catch (e) {
      setCtxErr('Generation failed: ' + (e?.message || 'unknown'));
    } finally {
      setCtxLoading(false);
    }
  };

  const lbl = { fontSize:9, color:S.muted, letterSpacing:2, textTransform:'uppercase', fontWeight:700, marginBottom:8 };
  const audioTracks = (selected?.tracks || []).filter(t => t && t.url);
  // Caja vacia -> seed (lo mas nuevo primero); escribiendo -> resultados de
  // busqueda. Al borrar la caja se vuelve al seed, no a una lista vacia.
  const searchMode = query.trim().length > 0;
  // Mismo criterio que la rejilla: el buscador no puede ofrecer lo que la
  // portada ya no enseña, o el REQUEST volveria por la puerta de atras.
  const shown = (searchMode ? results : seed).filter(esVisibleEnTienda);

  return (
    <div>
      {/* Search box */}
      <div style={lbl}>Find a release</div>
      <input
        value={query}
        onChange={e => runSearch(e.target.value)}
        placeholder="Search by artist, title, label…"
        style={{ background:S.bg, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'9px 12px', fontSize:13, fontFamily:'inherit', outline:'none', width:'100%', boxSizing:'border-box' }}
      />
      {searching && <div style={{ fontSize:10, color:S.muted, marginTop:8 }}>Searching…</div>}
      {searchErr && <div style={{ fontSize:10, color:S.danger, marginTop:8 }}>{searchErr}</div>}
      {!searchMode && seedLoading && seed.length === 0 && <div style={{ fontSize:10, color:S.muted, marginTop:8 }}>Loading newest releases…</div>}
      {!searchMode && seedErr && <div style={{ fontSize:10, color:S.danger, marginTop:8 }}>{seedErr}</div>}
      {!searchMode && !selected && seed.length > 0 && (
        <div style={{ fontSize:9, color:S.muted, marginTop:8, letterSpacing:1.5, textTransform:'uppercase' }}>Newest first · {seed.length} loaded</div>
      )}

      {/* Results list */}
      {shown.length > 0 && !selected && (
        <div style={{ marginTop:12, display:'flex', flexDirection:'column', gap:1, maxHeight:320, overflowY:'auto' }}>
          {shown.map(r => (
            <div key={r.id} onClick={() => pickRelease(r)} style={{ display:'flex', alignItems:'center', gap:12, background:S.surf, padding:'8px 12px', borderRadius:2, cursor:'pointer' }}>
              <div style={{ width:40, height:40, borderRadius:2, background:`linear-gradient(${r.g})`, backgroundImage:coverSrc(r.coverUrl)?`url(${coverSrc(r.coverUrl)})`:'none', backgroundSize:'cover', flexShrink:0 }} />
              <div style={{ flex:1, minWidth:0 }}>
                <div style={{ fontSize:12, fontWeight:700, color:S.text, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{r.title}</div>
                <div style={{ fontSize:9, color:S.muted }}>{r.artist} · {r.label} · {r.catalog}</div>
              </div>
              <div style={{ fontSize:9, color:(r.tracks||[]).some(t=>t?.url)?S.accent:S.muted, letterSpacing:1, textTransform:'uppercase' }}>
                {(r.tracks||[]).filter(t=>t?.url).length} ♫
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Load-more: solo en el seed. Los resultados de busqueda se quedan con
          su unica pagina de relevancia — runSearch no se toca. */}
      {!searchMode && !selected && seedMore && (
        <button
          onClick={() => loadSeed(seedCursor)}
          disabled={seedLoading}
          style={{ marginTop:8, width:'100%', background:'none', border:`1px solid ${S.border}`, color:seedLoading?S.muted:S.text, cursor:seedLoading?'wait':'pointer', fontSize:9, fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', padding:'8px 12px', borderRadius:2, fontFamily:'inherit' }}
        >
          {seedLoading ? 'Loading…' : '↓ Load more'}
        </button>
      )}

      {/* Selected release — raw materials preview (Phase 1 endpoint) */}
      {selected && (
        <div style={{ marginTop:16, background:S.surf, border:`1px solid ${S.border}`, borderRadius:3, padding:18 }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:14 }}>
            <div style={{ fontSize:11, fontWeight:800, color:S.text, letterSpacing:1, textTransform:'uppercase' }}>Story materials</div>
            <button onClick={() => { setSelected(null); setCtxOptions([]); setCtxChosen(''); }} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, cursor:'pointer', fontSize:9, letterSpacing:1.5, textTransform:'uppercase', padding:'5px 12px', borderRadius:2 }}>← Back to search</button>
          </div>

          <div style={{ display:'flex', gap:16, flexWrap:'wrap' }}>
            {/* Cover */}
            <div>
              <div style={lbl}>Cover</div>
              <div style={{ width:120, height:120, borderRadius:2, background:`linear-gradient(${selected.g})`, backgroundImage:coverSrc(selected.coverUrl)?`url(${coverSrc(selected.coverUrl)})`:'none', backgroundSize:'cover', backgroundPosition:'center', border:`1px solid ${S.border}` }} />
              <div style={{ fontSize:8, color:selected.coverUrl?S.accent:S.danger, marginTop:6, letterSpacing:1, textTransform:'uppercase' }}>{selected.coverUrl ? '✓ loaded' : '✗ no cover'}</div>
            </div>

            {/* Metadata */}
            <div style={{ flex:1, minWidth:200 }}>
              <div style={lbl}>Release</div>
              <div style={{ fontSize:14, fontWeight:800, color:S.text }}>{selected.title}</div>
              <div style={{ fontSize:11, color:S.muted, marginBottom:8 }}>{selected.artist}</div>
              <div style={{ fontSize:10, color:S.muted, lineHeight:1.7 }}>
                <div><span style={{ color:S.text }}>Label:</span> {selected.label || '—'}</div>
                <div><span style={{ color:S.text }}>Catno:</span> {selected.catalog || '—'}</div>
                <div><span style={{ color:S.text }}>Genre:</span> {selected.genre || '—'} · {selected.year || '—'}</div>
                <div><span style={{ color:S.text }}>Slug:</span> <span style={{ fontFamily:'monospace', fontSize:9 }}>/products/{selected.slug}</span></div>
              </div>
            </div>
          </div>

          {/* Shot 2 — knowledge line (AI-generated context, not bluff) */}
          <div style={{ marginTop:16, paddingTop:16, borderTop:`1px solid ${S.border}` }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:10 }}>
              <div style={lbl}>Shot 2 — knowledge line</div>
              <button onClick={generateContext} disabled={ctxLoading} style={{ background:ctxLoading?S.border:S.accent, color:ctxLoading?S.muted:'#080808', border:'none', borderRadius:2, cursor:ctxLoading?'wait':'pointer', fontSize:9, fontWeight:800, letterSpacing:1.5, textTransform:'uppercase', padding:'7px 14px' }}>
                {ctxLoading ? 'Generating…' : (ctxOptions.length ? '↻ Regenerate' : '✦ Generate 3 lines')}
              </button>
            </div>
            <div style={{ fontSize:10, color:S.muted, lineHeight:1.6, marginBottom:12 }}>
              Genuine musical context — artist lineage, label, or era. Not marketing copy. Pick one, edit if needed. You are the final fact-check.
            </div>

            {/* Optional steer — augments the track metadata sent to Claude */}
            <div style={{ marginBottom:12 }}>
              <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:6 }}>Your prompt (optional) — steers the 3 lines</div>
              <textarea
                value={ctxPrompt}
                onChange={e => setCtxPrompt(e.target.value)}
                rows={2}
                placeholder="e.g. focus on the Detroit lineage / keep it to one punchy sentence / mention the label's history…"
                style={{ width:'100%', boxSizing:'border-box', background:S.bg, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'8px 10px', fontSize:12, fontFamily:'inherit', lineHeight:1.5, outline:'none', resize:'vertical' }}
              />
              <div style={{ fontSize:9, color:S.muted, marginTop:4 }}>Sent together with artist, title, label & track names — leave blank to let Claude work from the metadata alone.</div>
            </div>

            {ctxErr && <div style={{ fontSize:10, color:S.danger, marginBottom:10 }}>{ctxErr}</div>}

            {ctxOptions.length > 0 && (
              <div style={{ display:'flex', flexDirection:'column', gap:6, marginBottom:12 }}>
                {ctxOptions.map((opt, i) => (
                  <div key={i} onClick={() => { setCtxChosen(opt); setManualBlurb(''); }} style={{ display:'flex', gap:10, alignItems:'flex-start', background:ctxChosen===opt?S.bg:S.surf, border:`1px solid ${ctxChosen===opt?S.accent:S.border}`, borderRadius:2, padding:'10px 12px', cursor:'pointer' }}>
                    <span style={{ fontSize:9, color:ctxChosen===opt?S.accent:S.muted, fontWeight:800, marginTop:2 }}>{ctxChosen===opt?'●':'○'}</span>
                    <span style={{ fontSize:12, color:S.text, lineHeight:1.5 }}>{opt}</span>
                  </div>
                ))}
              </div>
            )}

            {ctxChosen && (
              <div>
                <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:6 }}>Final line (editable)</div>
                <textarea
                  value={ctxChosen}
                  onChange={e => setCtxChosen(e.target.value)}
                  rows={2}
                  style={{ width:'100%', boxSizing:'border-box', background:S.bg, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'8px 10px', fontSize:12, fontFamily:'inherit', lineHeight:1.5, outline:'none', resize:'vertical' }}
                />
                <div style={{ fontSize:9, color:S.muted, marginTop:4 }}>{ctxChosen.length} chars · {ctxChosen.trim().split(/\s+/).filter(Boolean).length} words</div>
              </div>
            )}

            {/* Fully manual path — write your own blurb, skip Claude entirely. */}
            <div style={{ marginTop:14, paddingTop:14, borderTop:`1px dashed ${S.border}` }}>
              <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:6 }}>Or write your own blurb</div>
              <textarea
                value={manualBlurb}
                onChange={e => { setManualBlurb(e.target.value); setCtxChosen(e.target.value); }}
                rows={2}
                placeholder="Type your own knowledge line here — it goes straight to Shot 2 (overrides any generated line)."
                style={{ width:'100%', boxSizing:'border-box', background:S.bg, border:`1px solid ${manualBlurb.trim() ? S.accent : S.border}`, color:S.text, borderRadius:2, padding:'8px 10px', fontSize:12, fontFamily:'inherit', lineHeight:1.5, outline:'none', resize:'vertical' }}
              />
              <div style={{ fontSize:9, color:S.muted, marginTop:4 }}>
                {manualBlurb.trim()
                  ? <span style={{ color:S.accent }}>● Using your own blurb for Shot 2.</span>
                  : 'Leave blank to use a generated line above.'}
              </div>
            </div>
          </div>

          {/* Shot 1 — audio + kick analysis */}
          <div style={{ marginTop:16 }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
              <div style={lbl}>Shot 1 — audio (auto-picks the strongest 4/4)</div>
              {kickLoading && <span style={{ fontSize:9, color:S.accent, letterSpacing:1, textTransform:'uppercase' }}>Analyzing kicks…</span>}
            </div>
            {audioTracks.length === 0 && <div style={{ fontSize:10, color:S.danger }}>No audio snippets found for this release — story needs audio.</div>}

            {(kickAnalysis?.tracks || audioTracks).map((t, i) => {
              const analyzed = !!kickAnalysis;
              const isTop = analyzed && i === 0; // sorted by score: first is the soft suggestion
              const isChosen = chosenTrack === i;
              const score = analyzed ? (t.score || 0) : null;
              // Bar of 5 blocks to visualize the kick strength.
              const blocks = analyzed ? Math.round((score / 100) * 5) : 0;
              return (
                <div key={i} onClick={() => analyzed && setChosenTrack(i)} style={{ display:'flex', alignItems:'center', gap:10, padding:'7px 10px', marginTop:4, borderRadius:2, cursor:analyzed?'pointer':'default', background:isChosen?S.bg:'transparent', border:`1px solid ${isChosen?S.accent:'transparent'}` }}>
                  <span style={{ fontSize:9, color:isChosen?S.accent:S.muted, width:14 }}>{isChosen?'●':'○'}</span>
                  <span style={{ fontSize:11, color:S.text, flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{t.name || `Track ${i+1}`}</span>
                  {analyzed && (
                    <span style={{ display:'flex', alignItems:'center', gap:8 }}>
                      <span style={{ fontFamily:'monospace', fontSize:9, color:S.muted, width:54, textAlign:'right' }}>{t.bpm ? `${t.bpm} bpm` : 'no kick'}</span>
                      <span style={{ display:'flex', gap:2 }}>
                        {[0,1,2,3,4].map(b => <span key={b} style={{ width:5, height:12, borderRadius:1, background:b<blocks?S.accent:S.border }} />)}
                      </span>
                      {isTop && <span style={{ fontSize:7, color:S.accent, letterSpacing:1, textTransform:'uppercase', fontWeight:800 }}>suggested</span>}
                    </span>
                  )}
                  <AudioPlayer src={t.url} />
                </div>
              );
            })}

            {kickAnalysis && (
              <div style={{ fontSize:9, color:S.muted, marginTop:10, fontStyle:'italic', lineHeight:1.6 }}>
                {kickAnalysis.tracks.some(t => t.score > 0)
                  ? `Sorted by punch + energy — strongest at top, pre-selected as a suggestion. Your ear decides: play a few and tap the one you want.`
                  : 'No clear kick detected in any snippet — the waveform will animate without a pulse. Tap whichever you prefer.'}
              </div>
            )}
          </div>

          {/* Shots 1, 2 & 3 — canvas previews side by side. Renders whether or
              not the release has audio: Shot 1's pulse is a synthetic 120bpm
              grid, so it needs no track. With audio, the chosen snippet drives
              the preview play button and is recorded into the export; without,
              the story is silent (you can add Instagram's own audio later). */}
          {selected && (() => {
            const exTrack = (kickAnalysis && chosenTrack != null && kickAnalysis.tracks[chosenTrack]) || null;
            return (
            <div style={{ marginTop:16, paddingTop:16, borderTop:`1px solid ${S.border}` }}>
              <div style={lbl}>Shot previews</div>
              <div style={{ display:'flex', alignItems:'center', gap:8, marginBottom:12 }}>
                <span style={{ fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase' }}>Cierre del vídeo</span>
                {STORY_CTA_MODES.map(m => (
                  <button key={m.id} onClick={()=>setCtaMode(m.id)} style={{ background:ctaMode===m.id?S.accent:'none', color:ctaMode===m.id?'#080808':S.muted, border:`1px solid ${ctaMode===m.id?S.accent:S.border}`, borderRadius:2, cursor:'pointer', fontSize:9, fontWeight:700, letterSpacing:1, textTransform:'uppercase', padding:'4px 10px', fontFamily:'inherit' }}>{m.label}</button>
                ))}
              </div>
              <div style={{ marginBottom:14, padding:'10px 12px', background:S.bg, border:`1px solid ${S.border}`, borderRadius:2 }}>
                <div style={{ display:'flex', alignItems:'center', gap:10, flexWrap:'wrap', marginBottom:8 }}>
                  <span style={{ fontSize:9, color:S.muted, letterSpacing:1.5, textTransform:'uppercase' }}>Link in bio</span>
                  <a href="/ig" target="_blank" rel="noreferrer" style={{ fontSize:9, color:S.muted }}>houseonly.store/ig ↗</a>
                  <div style={{ flex:1 }} />
                  {(() => { const ya = !!igFeed?.some(i => i.handle === selected.handle); return (
                    <button onClick={()=>igAdd(selected)} disabled={igBusy || !selected.handle} title={ya ? 'Ya está: lo sube al principio' : ''} style={{ background:S.accent, color:'#080808', border:'none', borderRadius:2, cursor:igBusy?'wait':'pointer', fontSize:9, fontWeight:800, letterSpacing:1, textTransform:'uppercase', padding:'5px 10px', fontFamily:'inherit' }}>{ya ? 'Subir al principio' : 'Añadir al link in bio'}</button>
                  ); })()}
                </div>
                {ctaMode === 'bio' && <div style={{ fontSize:9, color:S.muted, marginBottom:8 }}>Con el cierre «Link in bio», exportar añade el disco solo.</div>}
                {igMsg && <div style={{ fontSize:10, color:/^(Link in bio:|No se pudo)/.test(igMsg) ? S.danger : S.accent, marginBottom:8 }}>{igMsg}</div>}
                {igFeed === null ? (
                  <div style={{ fontSize:10, color:S.muted }}>Cargando…</div>
                ) : !igFeed.length ? (
                  <div style={{ fontSize:10, color:S.muted }}>Vacío: /ig enseña “Nothing here yet”.</div>
                ) : (
                  <div style={{ maxHeight:180, overflowY:'auto' }}>
                    {igFeed.map(i => (
                      <div key={i.handle} style={{ display:'flex', alignItems:'center', gap:8, fontSize:10, padding:'4px 0', borderTop:`1px solid ${S.border}` }}>
                        <span style={{ flex:1, minWidth:0, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap', color:i.handle===selected.handle?S.accent:S.text }}>
                          {[i.title, i.artist, i.sku].filter(Boolean).join(' · ')}
                        </span>
                        <span style={{ color:S.muted, fontFamily:'monospace', fontSize:9 }}>{new Date(i.addedAt).toLocaleDateString('es-ES')}</span>
                        <button onClick={()=>igWrite('ig-feed-remove', { handle:i.handle }, 'Quitado del link in bio')} disabled={igBusy} style={{ background:'none', border:`1px solid ${S.border}`, color:S.muted, borderRadius:2, cursor:'pointer', fontSize:9, padding:'2px 8px', fontFamily:'inherit' }}>Quitar</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {!exTrack && (
                <div style={{ fontSize:9, color:S.muted, letterSpacing:0.5, marginBottom:10, lineHeight:1.6 }}>
                  No audio snippet for this release — the story exports silently. Add audio in the Instagram app after uploading.
                </div>
              )}
              <div style={{ display:'flex', gap:24, flexWrap:'wrap' }}>
                <div>
                  <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:8 }}>Shot 1 — cover + pulse</div>
                  <Shot1Canvas release={selected} track={exTrack} />
                </div>
                <div>
                  <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:8 }}>Shot 2 — knowledge line</div>
                  <Shot2Canvas release={selected} line={ctxChosen} />
                </div>
                <div>
                  <div style={{ fontSize:8, color:S.muted, letterSpacing:1.5, textTransform:'uppercase', marginBottom:8 }}>Shot 3 — cierre</div>
                  <Shot3Canvas release={selected} ctaMode={ctaMode} />
                </div>
              </div>
              <StoryExporter release={selected} track={exTrack} line={ctxChosen} ctaMode={ctaMode} onExported={({ release, ctaMode: modo }) => { if (modo === 'bio') igAdd(release); }} />
            </div>
            );
          })()}

          {/* Description (reference) */}
          <div style={{ marginTop:16 }}>
            <div style={lbl}>Description (label marketing — reference only)</div>
            <div style={{ fontSize:11, color:S.muted, lineHeight:1.6, maxHeight:80, overflowY:'auto', background:S.bg, border:`1px solid ${S.border}`, borderRadius:2, padding:'8px 10px' }}>
              {selected.desc || '(no description)'}
            </div>
          </div>

          <div style={{ marginTop:18, padding:'10px 12px', background:S.bg, border:`1px dashed ${S.border}`, borderRadius:2, fontSize:10, color:S.muted, lineHeight:1.6 }}>
            <strong style={{ color:S.accent }}>Checkpoint 4A-1.</strong> Tracks scored on punch + energy (tempo-folded BPM), sorted strongest-first, top pre-selected as a soft suggestion. Next (4A-2): render Shot 1 on canvas with the cover punching on each detected kick.
          </div>
        </div>
      )}
    </div>
  );
}

// ── FASE 3.5C: DISCOGS REVIEW DASHBOARD ────────────────────────
// Consumes the worker review endpoints (pending-review-list/approve/reject).
// Most underground 12"s lack barcodes and match via catno+label (MEDIUM) →
// manual review, so this queue is the PRIMARY listing workflow, not a
// fallback. For ambiguous matches it shows candidates as a picker.
//
// Auth: the endpoints are Bearer BOOTSTRAP_AUTH_SECRET. We never bundle the
// secret — the user pastes it once and it lives only in component state
// (gone on refresh). Points at the PROD worker (switched at the Fase 3.5
// cutover, May 22 2026). For local dev against staging, temporarily swap
// this to houseonly-worker-staging.emontagut.workers.dev.
const REVIEW_WORKER_URL = 'https://houseonly-worker.emontagut.workers.dev';

function confidenceColor(conf) {
  if (conf === 'HIGH') return S.accent;
  if (conf === 'MEDIUM') return '#ffd24a';
  if (conf === 'LOW') return '#ff9a4a';
  return S.muted; // NOT_FOUND
}

function DiscogsReviewPanel() {
  const [secret, setSecret]       = useState(() => mailSecretStore.v);   // el del login del admin
  const [authed, setAuthed]       = useState(false);
  const [records, setRecords]     = useState([]);
  const [loading, setLoading]     = useState(false);
  const [error, setError]         = useState('');
  const [busy, setBusy]           = useState({});      // {sku: true} while approving/rejecting
  const [picked, setPicked]       = useState({});      // {sku: release_id} chosen candidate
  const [manualId, setManualId]   = useState({});      // {sku: "12345"} manual release_id entry

  const authHeaders = () => ({ 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' });

  async function loadQueue(sec) {
    const useSecret = sec ?? secret;
    setLoading(true); setError('');
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=pending-review-list&status=pending`, {
        headers: { 'Authorization': `Bearer ${useSecret}` },
      });
      if (r.status === 401) { setError('Unauthorized — check the admin secret.'); setAuthed(false); setLoading(false); return; }
      if (!r.ok) { setError(`List failed (HTTP ${r.status})`); setLoading(false); return; }
      const data = await r.json();
      const recs = data.records || [];
      setRecords(recs);
      setAuthed(true);
      // pre-select single-candidate matches
      const pre = {};
      recs.forEach(rec => {
        if (rec.release_id) pre[rec.sku] = rec.release_id;
        else if (rec.candidates && rec.candidates.length === 1) pre[rec.sku] = rec.candidates[0].release_id;
      });
      setPicked(p => ({ ...pre, ...p }));
    } catch (e) {
      setError(`Network error: ${e.message}`);
    }
    setLoading(false);
  }

  async function approve(sku) {
    const releaseId = picked[sku] || (manualId[sku] ? Number(manualId[sku]) : null);
    if (!releaseId) { setError(`Pick a release for ${sku} first.`); return; }
    setBusy(b => ({ ...b, [sku]: true })); setError('');
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=pending-review-approve`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ sku, release_id: releaseId }),
      });
      const data = await r.json();
      if (!r.ok) { setError(`Approve failed for ${sku}: ${data.error || r.status}`); }
      else { setRecords(rs => rs.filter(x => x.sku !== sku)); }
    } catch (e) { setError(`Network error: ${e.message}`); }
    setBusy(b => ({ ...b, [sku]: false }));
  }

  async function reject(sku) {
    setBusy(b => ({ ...b, [sku]: true })); setError('');
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=pending-review-reject`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ sku }),
      });
      const data = await r.json();
      if (!r.ok) { setError(`Reject failed for ${sku}: ${data.error || r.status}`); }
      else { setRecords(rs => rs.filter(x => x.sku !== sku)); }
    } catch (e) { setError(`Network error: ${e.message}`); }
    setBusy(b => ({ ...b, [sku]: false }));
  }

  // ── Secret gate ──
  if (!authed) {
    return (
      <div style={{maxWidth:340}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:12}}>Discogs Review · Admin Secret</div>
        <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>Paste the worker BOOTSTRAP_AUTH_SECRET. Held in memory only — never stored.</div>
        <input
          type="password" value={secret} onChange={e=>setSecret(e.target.value)}
          onKeyDown={e=>e.key==='Enter'&&loadQueue()}
          placeholder="BOOTSTRAP_AUTH_SECRET"
          style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12}}
        />
        <Btn ch={loading?'Connecting…':'Connect'} onClick={()=>loadQueue()} disabled={!secret||loading} full />
        {error && <div style={{fontSize:10,color:S.danger,marginTop:10}}>{error}</div>}
      </div>
    );
  }

  // ── Queue ──
  return (
    <div>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:16}}>
        <div style={{fontSize:10,color:S.muted}}>{records.length} pending {records.length===1?'item':'items'} · staging worker</div>
        <Btn ch={loading?'Refreshing…':'↻ Refresh'} variant="ghost" onClick={()=>loadQueue()} disabled={loading} />
      </div>
      {error && <div style={{fontSize:10,color:S.danger,marginBottom:12}}>{error}</div>}
      {records.length===0 && !loading && (
        <div style={{fontSize:11,color:S.muted,padding:'24px 0',textAlign:'center'}}>Queue empty — no products awaiting review.</div>
      )}
      <div style={{display:'flex',flexDirection:'column',gap:14}}>
        {records.map(rec => {
          const cands = rec.candidates || [];
          const hasCands = cands.length > 0;
          return (
            <div key={rec.sku} style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:3,padding:16}}>
              {/* header row */}
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:12,marginBottom:10}}>
                <div style={{minWidth:0}}>
                  <div style={{fontSize:13,fontWeight:700,color:S.text,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{rec.artist} — {rec.title}</div>
                  <div style={{fontSize:10,color:S.muted,marginTop:3}}>SKU {rec.sku} · {rec.label||'no label'} · {rec.barcode?`barcode ${rec.barcode}`:'no barcode'}</div>
                </div>
                <div style={{textAlign:'right',whiteSpace:'nowrap'}}>
                  <span style={{fontSize:9,fontWeight:700,letterSpacing:1,textTransform:'uppercase',color:'#080808',background:confidenceColor(rec.confidence),padding:'3px 7px',borderRadius:2}}>{rec.confidence}</span>
                  <div style={{fontSize:10,color:S.muted,marginTop:5}}>{rec.match_method}</div>
                </div>
              </div>
              {/* price */}
              <div style={{fontSize:10,color:S.muted,marginBottom:hasCands?12:8}}>
                Shopify €{rec.shopify_price?.toFixed?.(2) ?? rec.shopify_price} → Discogs €{rec.discogs_price?.toFixed?.(2) ?? rec.discogs_price} · {rec.weight}g
              </div>

              {/* candidate picker */}
              {hasCands ? (
                <div style={{marginBottom:12}}>
                  <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:8}}>
                    {rec.ambiguous ? `Pick the correct release (${cands.length} candidates)` : 'Matched release'}
                  </div>
                  <div style={{display:'flex',flexDirection:'column',gap:6}}>
                    {cands.map(c => {
                      const sel = picked[rec.sku] === c.release_id;
                      return (
                        <button key={c.release_id} onClick={()=>setPicked(p=>({...p,[rec.sku]:c.release_id}))}
                          style={{display:'flex',alignItems:'center',gap:10,textAlign:'left',background:sel?S.surf:'transparent',border:`1px solid ${sel?S.accent:S.border}`,borderRadius:2,padding:8,cursor:'pointer',fontFamily:'inherit'}}>
                          {c.thumb
                            ? <img src={coverSrc(c.thumb)} alt="" style={{width:38,height:38,objectFit:'cover',borderRadius:2,flexShrink:0}} />
                            : <div style={{width:38,height:38,background:S.border,borderRadius:2,flexShrink:0}} />}
                          <div style={{minWidth:0,flex:1}}>
                            <div style={{fontSize:11,color:S.text,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{c.title}</div>
                            <div style={{fontSize:9,color:S.muted,marginTop:2}}>{c.catno||'—'}{c.year?` · ${c.year}`:''} · id {c.release_id}</div>
                          </div>
                          {sel && <span style={{fontSize:9,color:S.accent,fontWeight:700,flexShrink:0}}>✓</span>}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                /* NOT_FOUND — manual release_id entry */
                <div style={{marginBottom:12}}>
                  <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:6}}>No match — enter Discogs release ID manually</div>
                  <input value={manualId[rec.sku]||''} onChange={e=>setManualId(m=>({...m,[rec.sku]:e.target.value.replace(/[^0-9]/g,'')}))}
                    placeholder="e.g. 37346160"
                    style={{width:'100%',maxWidth:200,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'7px 10px',fontSize:11,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />
                </div>
              )}

              {/* actions */}
              <div style={{display:'flex',gap:8}}>
                <Btn ch={busy[rec.sku]?'…':'✓ Approve & List'} onClick={()=>approve(rec.sku)} disabled={busy[rec.sku]} />
                <Btn ch="✕ Reject" variant="ghost" onClick={()=>reject(rec.sku)} disabled={busy[rec.sku]} />
                {(picked[rec.sku]||manualId[rec.sku]) && <span style={{fontSize:9,color:S.muted,alignSelf:'center'}}>→ release {picked[rec.sku]||manualId[rec.sku]}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── EBAY PANEL (tercer canal; worker src/lib/ebay.ts, docs/ebay.md) ─────────
// La cola de eBay. Los discos ENTRAN SOLOS: cada producto nuevo (products/create)
// con el auto-list en live, y el catalogo existente con "Backfill". Aqui solo se
// ve la cola y se excluye o se vuelve a meter un disco. Precio: el del listing de
// Discogs; con `discogs:no`, coste × multiplicador; sin ninguno, "sin fuente de
// precio" y no se publica. Dos interruptores PROPIOS (meta:ebay_autolist_mode,
// meta:ebay_sync_mode); el auto-add de Discogs (sync35-mode) no se toca.
// WORKER_URL sigue a staging/prod segun VITE_WORKER_URL.
const EBAY_STATUS_COLOR = { queued:'#ffd24a', held:'#ff9a4a', would_list:'#9ad0ff', listed:'#4ade80', sold:'#4ade80', failed:'#ff5a5a', excluded:'#888', withdrawn:'#888' };
const EBAY_HOLD_LABEL = {
  esperando_discogs:'sin listing de Discogs, ni coste ni precio en Shopify',
  sin_fuente_de_precio:'SIN FUENTE DE PRECIO (discogs:no y sin coste)',
  discogs_no_disponible:'listing de Discogs no disponible',
  discogs_no_eur:'listing de Discogs no en EUR',
  discogs_error:'Discogs no respondio (se reintenta)',
  sin_stock:'sin stock', forthcoming:'pre-order', no_activo:'no activo', sin_imagen:'sin foto',
  usado_sin_grado:'usado sin grado', no_en_shopify:'no esta en Shopify', sin_sku:'sin SKU', sku_largo:'SKU > 50',
  discogs_snapshot_caducado:'snapshot de Discogs caducado (> 48 h)',
  sin_politica_envio:'falta la politica de envio de su peso en eBay',
  imagen_pequena:'imagen <500 px: cambia las fotos en Shopify',
};

function EbayPanel() {
  const [secret, setSecret] = useState(() => mailSecretStore.v);
  const [data, setData]     = useState(null);
  const [filter, setFilter] = useState('pendientes');
  const [busy, setBusy]     = useState('');
  const [error, setError]   = useState('');
  const [msg, setMsg]       = useState('');

  const call = async (action, body) => {
    const r = await fetch(`${WORKER_URL}?action=${action}`, body === undefined
      ? { headers: { Authorization: `Bearer ${secret}` } }
      : { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) throw new Error('Unauthorized — check the admin secret.');
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  };
  const run = async (label, fn) => {
    setBusy(label); setError(''); setMsg('');
    try { await fn(); } catch (e) { setError(e.message); }
    setBusy('');
  };
  const reload = async () => setData(await call('ebay-items'));
  const load = () => run('load', reload);

  const setMode = (key, value) => run(key, async () => {
    if (value === 'live' && !window.confirm(key === 'autolist'
      ? 'Auto-list LIVE: cada producto nuevo entra en la cola y el cron publica en eBay lo que tenga precio. ¿Seguro?'
      : 'Sync LIVE: cada venta de eBay creara un pedido pagado en Shopify (factura). ¿Seguro?')) return;
    await call('ebay-mode', { [key]: value });
    await reload();
  });
  const exclude = (sku, out) => run(`x:${sku}`, async () => {
    const d = await call(out ? 'ebay-exclude' : 'ebay-include', { skus: [sku] });
    const r = d.results[0];
    if (r.error) throw new Error(`${sku}: ${r.error}`);
    await reload();
  });
  const backfill = () => run('backfill', async () => {
    const d = await call('ebay-backfill', {});
    setMsg(d.queued.length
      ? `Backfill tanda ${d.batches}: ${d.queued.length} en cola (${d.queued.slice(0, 8).join(', ')}${d.queued.length > 8 ? '…' : ''})${d.done ? ' · catalogo completo' : ''}`
      : (d.done ? 'Backfill: catalogo completo.' : 'Backfill: nada nuevo.'));
    await reload();
  });
  // Discogs inventory export (CSV) as the price snapshot, when the cron's API refresh can't get through.
  const uploadSnapshot = (file) => run('snapshot', async () => {
    const r = await fetch(`${WORKER_URL}?action=discogs-snapshot&name=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'text/csv' }, body: await file.text(),
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) throw new Error('Unauthorized — check the admin secret.');
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    setMsg(`Snapshot de Discogs cargado: ${d.count} listings, del ${d.taken_at?.slice(0,16)} UTC.`);
    await reload();
  });
  const runNow = () => run('run', async () => {
    const d = await call('ebay-run', { what: 'autolist' });
    const a = d.autolist || {};
    setMsg(`Pasada ${a.mode}: ${a.listed||0} publicados, ${a.would_list||0} preparados (dry), ${a.held||0} retenidos, ${a.failed||0} fallidos${a.stopped?` · parada: ${a.stopped}`:''}`);
    await reload();
  });

  if (!data) {
    return (
      <div style={{maxWidth:340}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:12}}>eBay · Admin Secret</div>
        <input type="password" value={secret} onChange={e=>setSecret(e.target.value)} onKeyDown={e=>e.key==='Enter'&&load()}
          placeholder="BOOTSTRAP_AUTH_SECRET"
          style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12}} />
        <Btn ch={busy?'Connecting…':'Connect'} onClick={load} disabled={!secret||Boolean(busy)} full />
        {error && <div style={{fontSize:10,color:S.danger,marginTop:10}}>{error}</div>}
      </div>
    );
  }

  const toggle = (key, label, hint) => (
    <div style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:3,padding:12,flex:1,minWidth:220}}>
      <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:8}}>{label}</div>
      <div style={{display:'flex',gap:6,marginBottom:6}}>
        {['dry','live'].map(v => (
          <Btn key={v} ch={v} variant={data[key]===v?'primary':'ghost'} onClick={()=>data[key]!==v&&setMode(key,v)} disabled={Boolean(busy)} />
        ))}
      </div>
      <div style={{fontSize:9,color:S.muted,lineHeight:1.5}}>{hint}</div>
    </div>
  );
  const last = data.autolist_last_run;
  const counts = data.counts || {};
  const noPrice = (data.holds || {}).sin_fuente_de_precio || 0;
  const FILTERS = {
    pendientes: i => ['queued','held','would_list'].includes(i.s),
    sin_precio: i => i.s === 'held' && i.r === 'sin_fuente_de_precio',
    sin_peso: i => Boolean(i.w) && i.s !== 'excluded',
    listed: i => i.s === 'listed',
    failed: i => i.s === 'failed',
    excluded: i => i.s === 'excluded',
    todos: () => true,
  };
  const shown = (data.items || []).filter(FILTERS[filter] || FILTERS.todos);
  const bf = data.backfill;

  return (
    <div>
      <div style={{fontSize:10,color:data.configured?S.muted:'#ff9a4a',marginBottom:12}}>
        {data.configured ? 'Claves de eBay configuradas.' : 'Claves de eBay pendientes: en live no se llama a eBay (ver docs/ebay.md).'}
        {data.limit_hit && <span style={{color:'#ff9a4a'}}> · Limite de venta alcanzado {data.limit_hit.at?.slice(0,16)}; pausa hasta {data.limit_hit.until?.slice(0,16)}.</span>}
      </div>
      {data.store && !data.store.has_store && (
        <div style={{fontSize:11,color:'#ff9a4a',border:'1px solid #ff9a4a',padding:'8px 10px',marginBottom:12}}>
          ⚠ Sin suscripcion de Tienda eBay: el auto-list NO publica (se queda en dry aunque el interruptor diga live). Sin tienda, cada anuncio paga tarifa de insercion (0,35 €/mes).
          {data.store.error ? ` No se pudo comprobar: ${data.store.error}.` : ` eBay devuelve: ${data.store.subscriptions.length ? data.store.subscriptions.map(x=>`${x.type} ${x.level} ${x.marketplace}`).join(', ') : 'ninguna suscripcion'}.`}
          {' '}Comprobado {data.store.checked_at?.slice(0,16)}.
        </div>
      )}
      {(() => { const ds = data.discogs_snapshot; if (!ds) return null; const lr = ds.last_refresh; return (<>
        {ds.stale && (
          <div style={{fontSize:11,color:'#ff9a4a',border:'1px solid #ff9a4a',padding:'8px 10px',marginBottom:12}}>
            ⚠ El snapshot de precios de Discogs {ds.taken_at ? `tiene ${ds.age_hours} h (del ${ds.taken_at.slice(0,16)} UTC)` : 'no existe'}: pasadas las {ds.max_age_hours} h los discos esperan y no se publica nada en eBay.
            {' '}El cron lo renueva desde la API cuando Discogs deja; si no lo consigue, sube aqui el CSV del export de inventario de Discogs.
          </div>
        )}
        <div style={{fontSize:9,color:S.muted,marginBottom:12,display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
          <span>
            Precios de Discogs: snapshot {ds.taken_at ? `del ${ds.taken_at.slice(0,16)} UTC (${ds.age_hours} h, ${ds.source}, ${ds.count} listings)` : 'sin cargar'}
            {ds.building && ` · renovando: pagina ${ds.building.next_page}${ds.building.pages ? ` de ${ds.building.pages}` : ''}`}
            {lr && ` · ultimo intento ${lr.at?.slice(0,16)}: ${lr.result}${lr.error ? ` (${lr.error})` : ''}`}
          </span>
          <label style={{cursor:busy?'default':'pointer',textDecoration:'underline'}}>
            {busy==='snapshot' ? 'subiendo…' : 'subir CSV de Discogs'}
            <input type="file" accept=".csv,text/csv" hidden disabled={Boolean(busy)} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) uploadSnapshot(f); }} />
          </label>
        </div>
      </>); })()}
      <div style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:16}}>
        {toggle('autolist','Auto-list eBay','live: cada producto nuevo entra en la cola y el cron publica en tandas lo que tiene precio. dry: prepara sin llamar a eBay. Independiente de Discogs.')}
        {toggle('sync','Ventas eBay → Shopify','dry: registra lo que haria. live: cada venta de eBay crea el pedido pagado en Shopify.')}
      </div>

      <div style={{display:'flex',gap:8,alignItems:'center',marginBottom:8,flexWrap:'wrap'}}>
        <Btn ch={busy==='backfill'?'…':(bf?.batches ? '+ Backfill: siguiente tanda' : '+ Backfill: primera tanda (5)')} onClick={backfill} disabled={Boolean(busy) || Boolean(bf?.done)} />
        <Btn ch={busy==='run'?'…':'▶ Pasada ahora'} variant="ghost" onClick={runNow} disabled={Boolean(busy)} />
        <Btn ch="↻" variant="dark" onClick={load} disabled={Boolean(busy)} />
        <span style={{fontSize:9,color:S.muted}}>
          {bf ? `Backfill: ${bf.queued} en ${bf.batches} tanda(s)${bf.done?' · completo':''}` : 'Backfill sin empezar'} · coste × {data.cost_multiplier} para discogs:no{data.price_floor > 0 ? ` · precio minimo ${Number(data.price_floor).toFixed(2)} €` : ''}
        </span>
      </div>
      {msg && <div style={{fontSize:10,color:S.muted,marginBottom:8}}>{msg}</div>}
      {error && <div style={{fontSize:10,color:S.danger,marginBottom:8}}>{error}</div>}
      {last && <div style={{fontSize:9,color:S.muted,marginBottom:8}}>Ultima pasada {last.finished_at?.slice(0,16)} ({last.mode}): {last.listed} publicados · {last.would_list} preparados · {last.held} retenidos · {last.failed} fallidos · {last.pending} pendientes{last.stopped?` · parada: ${last.stopped}`:''}{last.discogs_429?' · Discogs 429 (conciliacion saltada)':''}{last.store_guard?` · en dry por falta de tienda (${last.store_guard})`:''}{last.error?` · ${last.error}`:''}</div>}
      {(() => { const ab = data.autobackfill_last_run; return (
        <div style={{fontSize:9,color:S.muted,marginBottom:8}}>
          Backfill automatico (cron, tandas de 25 cuando no queda nada por publicar): {data.autobackfill === 'off' ? 'APAGADO (meta:ebay_autobackfill_mode=off)' : 'encendido'}
          {ab && ` · ${ab.at?.slice(0,16)}: ${ab.skipped ? `nada (${ab.skipped})` : ab.ok ? `${ab.queued?.length||0} en cola${ab.done?' · catalogo completo':''}` : `no (${ab.error})`}`}
        </div>); })()}
      {data.no_weight > 0 && <div style={{fontSize:10,color:'#ff9a4a',marginBottom:8}}>⚠ {data.no_weight} disco(s) sin peso en Shopify: van con la politica de envio de un disco aunque sean dobles o triples. Ponles peso (filtro "sin peso").</div>}
      {noPrice > 0 && <div style={{fontSize:10,color:'#ff9a4a',marginBottom:8}}>⚠ {noPrice} disco(s) sin fuente de precio: tienen <code>discogs:no</code> y ningun coste en Shopify. No se publicaran hasta que tengan coste.</div>}

      <div style={{display:'flex',gap:6,flexWrap:'wrap',marginBottom:12}}>
        {[['pendientes',(counts.queued||0)+(counts.held||0)+(counts.would_list||0)],['sin_precio',noPrice],['sin_peso',data.no_weight||0],['listed',counts.listed||0],['failed',counts.failed||0],['excluded',counts.excluded||0],['todos',(data.items||[]).length]].map(([k,n]) => (
          <Btn key={k} ch={`${k.replace('_',' ')} ${n}`} variant={filter===k?'primary':'ghost'} onClick={()=>setFilter(k)} />
        ))}
      </div>

      {shown.length === 0 && <div style={{fontSize:11,color:S.muted,padding:'24px 0',textAlign:'center'}}>Nada en esta vista.</div>}
      <div style={{display:'flex',flexDirection:'column',gap:6}}>
        {shown.slice(0, 300).map(it => (
          <div key={it.sku} style={{background:S.bg,border:`1px solid ${it.r==='sin_fuente_de_precio'?'#ff9a4a':S.border}`,borderRadius:3,padding:10,display:'flex',gap:12,alignItems:'center'}}>
            <span style={{fontSize:9,fontWeight:700,letterSpacing:1,textTransform:'uppercase',color:'#080808',background:EBAY_STATUS_COLOR[it.s]||S.muted,padding:'3px 7px',borderRadius:2,flexShrink:0}}>{it.s}</span>
            <div style={{minWidth:0,flex:1}}>
              <div style={{fontSize:12,color:S.text,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{it.t || it.sku}</div>
              <div style={{fontSize:9,color:S.muted,marginTop:3}}>
                SKU {it.sku}{it.o && ` · entro por ${it.o}`}
                {it.p && ` · €${it.p} (${it.ps==='cost'?'coste':it.ps==='shopify'?'Shopify +30 %':'Discogs'})`}
                {it.r && <span style={{color:it.r==='sin_fuente_de_precio'?'#ff9a4a':S.muted}}> · {EBAY_HOLD_LABEL[it.r] || it.r}</span>}
                {it.e && <span style={{color:S.danger}}> · {it.e}</span>}
                {it.l && <> · <a href={`https://www.ebay.es/itm/${it.l}`} target="_blank" rel="noreferrer" style={{color:S.accent}}>eBay {it.l}</a></>}
              </div>
            </div>
            {it.s !== 'sold' && (['excluded','failed','withdrawn'].includes(it.s)
              ? <Btn ch={busy===`x:${it.sku}`?'…':'Volver a meter'} variant="ghost" onClick={()=>exclude(it.sku,false)} disabled={Boolean(busy)} />
              : <Btn ch={busy===`x:${it.sku}`?'…':(it.s==='listed'?'Retirar y excluir':'Excluir')} variant="ghost" onClick={()=>exclude(it.sku,true)} disabled={Boolean(busy)} />)}
          </div>
        ))}
        {shown.length > 300 && <div style={{fontSize:9,color:S.muted,textAlign:'center'}}>… y {shown.length - 300} mas (filtra para verlos)</div>}
      </div>
    </div>
  );
}

// ── NEWSLETTER PANEL (build a broadcast draft in Resend) ───────
// Flow: paste BOOTSTRAP_AUTH_SECRET → load preview (3 sections from the Worker)
// → tick which records go in the email (✓) and which show large → set subject +
// window → "Create draft". The Worker creates a DRAFT broadcast in Resend
// (never sends); Eduardo reviews and sends from the Resend dashboard.
//
// Uses WORKER_URL (env-aware via VITE_WORKER_URL) so it follows staging/prod
// automatically — no hardcoded host.

function NewsletterSectionList({ title, sub, items, included, large, toggleInclude, toggleLarge, onIncludeAll, onClearSection, collapsed, onToggleCollapse }) {
  const count = items ? items.length : 0;
  const includedHere = items ? items.filter(p => included.includes(p.productId)).length : 0;
  // Count records in THIS section marked large (no cap).
  const idsHere = new Set((items || []).map(p => p.productId));
  const largeHere = large.filter(id => idsHere.has(id)).length;

  return (
    <div style={{marginBottom:16,border:`1px solid ${S.border}`,borderRadius:3,overflow:'hidden'}}>
      {/* header — click to collapse/expand */}
      <div onClick={onToggleCollapse} style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:10,padding:'12px 14px',cursor:'pointer',background:S.surf,userSelect:'none'}}>
        <div style={{display:'flex',alignItems:'center',gap:10,minWidth:0}}>
          <span style={{fontSize:11,color:S.accent,transform:collapsed?'rotate(0deg)':'rotate(90deg)',transition:'transform 0.15s',display:'inline-block'}}>▶</span>
          <div style={{minWidth:0}}>
            <div style={{fontSize:11,color:S.accent,letterSpacing:1.5,textTransform:'uppercase',fontWeight:700}}>{title}</div>
            <div style={{fontSize:10,color:S.muted,marginTop:2}}>{sub} · {count} in window · {includedHere} selected{largeHere?` · ${largeHere} large`:''}</div>
          </div>
        </div>
        {!collapsed && count > 0 && (
          <div style={{display:'flex',gap:6,flexShrink:0}} onClick={e=>e.stopPropagation()}>
            <button onClick={onIncludeAll} style={{background:'transparent',color:S.muted,border:`1px solid ${S.border}`,borderRadius:2,cursor:'pointer',fontSize:8,fontWeight:700,letterSpacing:1,textTransform:'uppercase',padding:'4px 8px',fontFamily:'inherit'}}>+ All</button>
            <button onClick={onClearSection} style={{background:'transparent',color:S.muted,border:`1px solid ${S.border}`,borderRadius:2,cursor:'pointer',fontSize:8,fontWeight:700,letterSpacing:1,textTransform:'uppercase',padding:'4px 8px',fontFamily:'inherit'}}>Clear</button>
          </div>
        )}
      </div>

      {/* body */}
      {!collapsed && (
        <div style={{padding:'10px 12px'}}>
          {count === 0
            ? <div style={{fontSize:10,color:S.muted,padding:'6px 2px'}}>None in this window.</div>
            : (
              <div style={{display:'flex',flexDirection:'column',gap:6}}>
                {items.map((p) => {
                  const isIn = included.includes(p.productId);
                  const isLarge = large.includes(p.productId);
                  return (
                    <div key={p.productId} style={{display:'flex',alignItems:'center',gap:10,background:isIn?S.surf:'transparent',border:`1px solid ${isIn?S.accent:S.border}`,borderRadius:2,padding:8}}>
                      {/* include checkbox — visible border even when unchecked */}
                      <button
                        onClick={()=>toggleInclude(p.productId)}
                        title={isIn?'Remove from email':'Include in email'}
                        style={{flexShrink:0,width:24,height:24,borderRadius:4,border:`2px solid ${isIn?S.accent:'#6a6a6a'}`,background:isIn?S.accent:'transparent',color:'#080808',cursor:'pointer',fontSize:14,fontWeight:900,lineHeight:1,display:'flex',alignItems:'center',justifyContent:'center',fontFamily:'inherit',padding:0}}>
                        {isIn?'✓':''}
                      </button>
                      {p.imageUrl
                        ? <img src={p.imageUrl} alt="" style={{width:40,height:40,objectFit:'cover',borderRadius:2,flexShrink:0}} />
                        : <div style={{width:40,height:40,background:S.border,borderRadius:2,flexShrink:0}} />}
                      <div style={{minWidth:0,flex:1}}>
                        <div style={{fontSize:11,color:S.text,whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis'}}>{p.artist} — {p.title}</div>
                        <div style={{fontSize:9,color:S.muted,marginTop:2}}>{p.label||'—'} · {p.price}</div>
                      </div>
                      {/* large toggle — enabled only if included; no cap */}
                      <button
                        onClick={()=>toggleLarge(p.productId)}
                        disabled={!isIn}
                        title={!isIn ? 'Include it first' : 'Show this one as a big card'}
                        style={{flexShrink:0,background:isLarge?S.accent:'transparent',color:isLarge?'#080808':(isIn?S.muted:'#555'),border:`1px solid ${isLarge?S.accent:S.border}`,borderRadius:2,cursor:!isIn?'not-allowed':'pointer',fontSize:9,fontWeight:700,letterSpacing:1,textTransform:'uppercase',padding:'6px 10px',fontFamily:'inherit'}}>
                        {isLarge?'⬆ Large':'Large'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
        </div>
      )}
    </div>
  );
}

function NewsletterPanel() {
  const [secret, setSecret]   = useState(() => mailSecretStore.v);   // el del login del admin
  const [authed, setAuthed]   = useState(false);
  const [days, setDays]       = useState(7);
  const [subject, setSubject] = useState('New this week at House Only');
  const [data, setData]       = useState(null);   // {preorders, new_arrivals, backorders, counts}
  const [included, setIncluded] = useState([]);    // [productId] — records to put in the email
  const [large, setLarge]     = useState([]);      // [productId] — records shown as big cards
  const [collapsed, setCollapsed] = useState({ pre:false, arr:false, bak:false });
  const [loading, setLoading] = useState(false);
  const [building, setBuilding] = useState(false);
  const [error, setError]     = useState('');
  const [result, setResult]   = useState(null);    // {broadcast_id, ...}

  const authHeaders = () => ({ 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' });

  async function loadPreview(sec) {
    const useSecret = sec ?? secret;
    setLoading(true); setError(''); setResult(null);
    try {
      const r = await fetch(`${WORKER_URL}?action=newsletter-build-broadcast&preview=1&days=${days}`, {
        headers: { 'Authorization': `Bearer ${useSecret}` },
      });
      if (r.status === 401) { setError('Unauthorized — check the admin secret.'); setAuthed(false); setLoading(false); return; }
      if (!r.ok) { setError(`Preview failed (HTTP ${r.status})`); setLoading(false); return; }
      const d = await r.json();
      setData(d);
      setAuthed(true);
      setIncluded([]); setLarge([]); // reset selection on a fresh load
      // collapse all by default so you see the 3 section headers at once
      setCollapsed({ pre:true, arr:true, bak:true });
    } catch (e) {
      setError(`Network error: ${e.message}`);
    }
    setLoading(false);
  }

  function toggleInclude(productId) {
    setIncluded(inc => {
      if (inc.includes(productId)) {
        setLarge(l => l.filter(x => x !== productId)); // removing also drops "large"
        return inc.filter(x => x !== productId);
      }
      return [...inc, productId];
    });
  }

  // Toggle "large" (big card). Must be included first (UI enforces; guard too).
  function toggleLarge(productId) {
    setLarge(l => {
      if (l.includes(productId)) return l.filter(x => x !== productId);
      if (!included.includes(productId)) return l;
      return [...l, productId];
    });
  }

  function includeAll(items) {
    setIncluded(inc => {
      const set = new Set(inc);
      items.forEach(p => set.add(p.productId));
      return [...set];
    });
  }

  function clearSection(items) {
    const ids = new Set(items.map(p => p.productId));
    setIncluded(inc => inc.filter(x => !ids.has(x)));
    setLarge(l => l.filter(x => !ids.has(x)));
  }

  async function createDraft() {
    setBuilding(true); setError(''); setResult(null);
    try {
      const r = await fetch(`${WORKER_URL}?action=newsletter-build-broadcast`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ days, included, large, subject }),
      });
      const d = await r.json();
      if (!r.ok) { setError(`Build failed: ${d.error || r.status}${d.detail?` — ${d.detail}`:''}`); }
      else { setResult(d); }
    } catch (e) { setError(`Network error: ${e.message}`); }
    setBuilding(false);
  }

  // ── Secret gate ──
  if (!authed) {
    return (
      <div style={{maxWidth:340}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:12}}>Newsletter · Admin Secret</div>
        <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>Paste the worker BOOTSTRAP_AUTH_SECRET. Held in memory only — never stored.</div>
        <input
          type="password" value={secret} onChange={e=>setSecret(e.target.value)}
          onKeyDown={e=>e.key==='Enter'&&loadPreview()}
          placeholder="BOOTSTRAP_AUTH_SECRET"
          style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12}}
        />
        <Btn ch={loading?'Connecting…':'Connect'} onClick={()=>loadPreview()} disabled={!secret||loading} full />
        {error && <div style={{fontSize:10,color:S.danger,marginTop:10}}>{error}</div>}
      </div>
    );
  }

  // ── Builder ──
  const totalIncluded = included.length;
  const totalLarge = large.length;
  return (
    <div>
      {/* controls */}
      <div style={{display:'flex',gap:10,alignItems:'flex-end',flexWrap:'wrap',marginBottom:18}}>
        <div>
          <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:5}}>Window (days)</div>
          <input type="number" min="1" max="90" value={days} onChange={e=>setDays(Math.max(1,Math.min(90,Number(e.target.value)||7)))}
            style={{width:70,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />
        </div>
        <div style={{flex:1,minWidth:200}}>
          <div style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:5}}>Subject</div>
          <input value={subject} onChange={e=>setSubject(e.target.value)}
            style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box'}} />
        </div>
        <Btn ch={loading?'Loading…':'↻ Reload'} variant="ghost" onClick={()=>loadPreview()} disabled={loading} />
      </div>

      <div style={{fontSize:10,color:S.muted,marginBottom:16,lineHeight:1.5}}>
        Click a section to expand it. Tick the records you want in the email (✓), from any section — the email shows exactly what you pick, nothing else. Mark "Large" on the ones you want as a big card (prominent cover); the rest show as compact rows. <strong style={{color:S.text}}>{totalIncluded} included · {totalLarge} large</strong>.
      </div>

      {error && <div style={{fontSize:10,color:S.danger,marginBottom:12}}>{error}</div>}

      {data && (
        <>
          <NewsletterSectionList title="Pre-orders" sub="forthcoming this window" items={data.preorders} included={included} large={large} toggleInclude={toggleInclude} toggleLarge={toggleLarge} onIncludeAll={()=>includeAll(data.preorders)} onClearSection={()=>clearSection(data.preorders)} collapsed={collapsed.pre} onToggleCollapse={()=>setCollapsed(c=>({...c,pre:!c.pre}))} />
          <NewsletterSectionList title="New arrivals" sub="in stock now" items={data.new_arrivals} included={included} large={large} toggleInclude={toggleInclude} toggleLarge={toggleLarge} onIncludeAll={()=>includeAll(data.new_arrivals)} onClearSection={()=>clearSection(data.new_arrivals)} collapsed={collapsed.arr} onToggleCollapse={()=>setCollapsed(c=>({...c,arr:!c.arr}))} />
          <NewsletterSectionList title="Back in the catalogue" sub="released, awaiting stock" items={data.backorders} included={included} large={large} toggleInclude={toggleInclude} toggleLarge={toggleLarge} onIncludeAll={()=>includeAll(data.backorders)} onClearSection={()=>clearSection(data.backorders)} collapsed={collapsed.bak} onToggleCollapse={()=>setCollapsed(c=>({...c,bak:!c.bak}))} />
        </>
      )}

      {/* build */}
      <div style={{borderTop:`1px solid ${S.border}`,paddingTop:16,marginTop:8}}>
        <Btn ch={building?'Creating draft…':`Create draft in Resend${totalIncluded?` (${totalIncluded})`:''}`} onClick={createDraft} disabled={building||!data||!totalIncluded} />
        {!totalIncluded && data && <span style={{fontSize:10,color:S.muted,marginLeft:12}}>Tick at least one record to include.</span>}
        {result && result.ok && (
          <div style={{fontSize:11,color:S.text,marginTop:12,background:S.surf,border:`1px solid ${S.accent}`,borderRadius:3,padding:14,lineHeight:1.6}}>
            <div style={{color:S.accent,fontWeight:700,marginBottom:4}}>✓ Draft created in Resend</div>
            Subject: <strong>{result.subject}</strong><br/>
            In email: {result.shown?.preorders||0} pre-orders · {result.shown?.new_arrivals||0} new arrivals · {result.shown?.backorders||0} backorders · {result.large_count||0} large<br/>
            <span style={{color:S.muted}}>Broadcast id {result.broadcast_id}. Review &amp; send it from the Resend dashboard → Broadcasts.</span>
          </div>
        )}
      </div>
    </div>
  );
}

// ── SEÑAL DE PEDIDO ────────────────────────────────────────────
// Un Fwd/Re de Eduardo al distribuidor es su pedido. Marcar el EMAIL entero como
// pedido no vale: un email puede anunciar varios discos y solo se pidio uno. El
// caso real es el de Logistic, que anuncia LOG88 (Tobias) y LOG86 (Narcotic
// Syntax) y el mensaje dice "2 of the narcotic syntax please" — marcar los dos
// mete en el pedido un disco que nadie pidio.
//
// Las tres formas que aparecen en el archivo real:
//   "2 of this please"              -> todo el email (suele traer un solo disco)
//   "2 of the narcotic syntax please" -> nombra cual
//   (sin texto)                     -> reenvio a secas: cuenta como pedido, sin
//                                      cantidad y sin poder distinguir cual
function parseOrderSignal(rawHtml) {
  const text = rdHtmlToText(String(rawHtml || ''));
  // Solo la parte de ARRIBA: lo de abajo es el email reenviado del distribuidor,
  // y ahi cualquier "2 of..." seria suyo, no un pedido.
  const head = text.split(/-{3,}\s*Forwarded message|^From:|^Desde:|On .{0,60}wrote:/im)[0] || text;
  const m = head.match(/(\d+)\s+of\s+(?:the\s+|these\s+|those\s+)?([^.\n]{0,50}?)\s*(?:please|thanks|cheers|$)/i);
  if (!m) return { qty: null, target: '', explicit: false };
  const t = (m[2] || '').trim();
  const generico = !t || /^(this|these|those|each|them|it|of them)$/i.test(t);
  return { qty: parseInt(m[1], 10) || null, target: generico ? '' : t, explicit: !generico };
}

// ¿Se refiere esta señal a este release? Sin objetivo nombrado, si (el email
// entero). Con objetivo, se compara contra artista, titulo y catno.
function orderMatchesRelease(target, row) {
  if (!target) return true;
  const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const t = norm(target);
  if (!t) return true;
  return [row.artist, row.title, row.catno].some((f) => {
    const v = norm(f);
    return v && (v.includes(t) || t.includes(v));
  });
}

// ── SEÑAL DE PEDIDO: WORD & SOUND ──────────────────────────────
// La confirmacion de pedido de W&S (WSORD__) es la mas completa de las tres: no
// hace falta ni el email de anuncio, porque la propia linea trae la ficha.
//   "1 x | Beste Hira - MP10 (Incl. Loidis Remix) | MP10 | | 12.99 € | 12.99 €"
// El precio es el dealer ya negociado, en euros.
function parseWsOrder(rawHtml) {
  const text = rdHtmlToText(String(rawHtml || ''));
  const L = text.split('\n').map((x) => x.trim()).filter(Boolean);
  const num = text.match(/Order No:\s*(\d+)/i);
  const items = [];
  // Cinco celdas por linea, cada una en su propia fila tras convertir el HTML:
  //   "1 x" / "Artista - Titulo" / "CATNO (url del release)" / "12.99 €" / "12.99 €"
  // La celda de Reference va vacia y desaparece al filtrar lineas en blanco.
  for (let i = 0; i < L.length - 4; i++) {
    const m = L[i].match(/^(\d+)\s*x$/i);
    if (!m) continue;
    const desc = L[i+1];
    const catCell = L[i+2];
    const unit = (L[i+3].match(/([\d.,]+)\s*€/) || [])[1];
    if (!unit) continue;
    // El catno viene con el enlace al release pegado detras; ese enlace es la
    // pagina de W&S de la que cuelga /assets, o sea el ZIP. Se guarda.
    const cat = catCell.split('(')[0].trim();
    const url = (catCell.match(/https?:\/\/[^\s)]+/) || [])[0] || '';
    if (!cat) continue;
    const [artist, ...resto] = String(desc).split(/\s+-\s+/);
    items.push({
      catno: cat,
      artist: resto.length ? artist.trim() : '',
      title: resto.length ? resto.join(' - ').trim() : String(desc).trim(),
      qty: parseInt(m[1], 10) || 1,
      dealerPrice: Number(String(unit).replace(',', '.')) || null,
      // La descarga de W&S cuelga de /assets sobre la pagina del release, que es
      // lo que el Pre-order tab ya sabe pedir para este distribuidor.
      zipUrl: url ? url.replace(/\/*$/, '') + '/assets' : '',
    });
    i += 4;
  }
  return { order: num ? num[1] : '', items };
}

// ── SEÑAL DE PEDIDO: TRIPLE VISION Y DBH ───────────────────────
// Viven en lib/order-signals.mjs (parseTvOrderSignal, parseDbhOrder), con sus
// tests: TVORD__ es la confirmacion de pedido reenviada o el shelf list
// semanal (acumulativo, con backorders); DBHORD__ es el "Your Order has been
// received" de DBH.

// ── CARPETA LOCAL DE PROMOPACKS ────────────────────────────────
// Los ZIP ya estan bajados en Google Drive (Assets/{distribuidor}/). Leerlos de
// ahi evita volver a descargarlos y, sobre todo, evita arrastrar decenas de
// ficheros al navegador, que era el cuello de botella real del importador.
//
// No hay alternativa en servidor: el worker no ve el disco de Eduardo. La File
// System Access API de Chrome es la unica via, y el permiso se guarda en
// IndexedDB para que elegir la carpeta sea cosa de UNA vez, no de cada sesion.
const ZIPDIR_DB  = 'houseonly_zipdir';
const ZIPDIR_KEY = 'assets_handle';

function idbGet(key) {
  return new Promise((res) => {
    try {
      const req = indexedDB.open(ZIPDIR_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('h');
      req.onsuccess = () => {
        const tx = req.result.transaction('h', 'readonly').objectStore('h').get(key);
        tx.onsuccess = () => res(tx.result || null);
        tx.onerror = () => res(null);
      };
      req.onerror = () => res(null);
    } catch { res(null); }
  });
}
function idbSet(key, val) {
  return new Promise((res) => {
    try {
      const req = indexedDB.open(ZIPDIR_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('h');
      req.onsuccess = () => {
        const tx = req.result.transaction('h', 'readwrite').objectStore('h').put(val, key);
        tx.onsuccess = () => res(true);
        tx.onerror = () => res(false);
      };
      req.onerror = () => res(false);
    } catch { res(false); }
  });
}

// Catno a partir del nombre del ZIP. Cada distribuidor nombra a su manera y esto
// las cubre todas, verificado contra los 1.000 ficheros que hay en Assets/:
//   W&S           100136-des133.zip      prefijo numerico + catno, URL-encoded
//   DBH/Rubadub   ATJ021.zip             limpio
//   Triple Vision CRVT010_promopack.zip  o CRVT010.zip
//   Rush Hour     artwork_KSSV009.zip
// Se normaliza con rdKey, la misma clave que usa el cotejo contra la tienda, asi
// que "YORE-011LTD.zip" y un catno "yore 011 ltd" casan igual.
function zipNameToKey(name) {
  let b = name.replace(/\.zip$/i, '').replace(/\s*\(\d+\)\s*$/, '').trim();
  try { b = decodeURIComponent(b); } catch { /* escape malformado: se deja */ }
  b = b.replace(/^artwork[_-]/i, '').replace(/[_-]?promopack$/i, '');
  const m = b.match(/^\d+-(.+)$/);          // prefijo numerico de W&S
  return rdKey(m ? m[1] : b);
}

// Recorre Assets/ y sus subcarpetas y devuelve rdKey(catno) -> handle del fichero.
// Solo lee NOMBRES: abrir mil ZIP para hacer un indice seria absurdo, los bytes
// se piden solo del que se vaya a procesar.
async function scanZipDir(dirHandle, onProgress) {
  const idx = new Map();
  let vistos = 0;
  const recorrer = async (dir, prof) => {
    for await (const [nombre, h] of dir.entries()) {
      if (h.kind === 'directory') {
        if (prof < 2) await recorrer(h, prof + 1);
        continue;
      }
      if (!/\.zip$/i.test(nombre)) continue;
      vistos++;
      if (onProgress && vistos % 100 === 0) onProgress(vistos);
      const k = zipNameToKey(nombre);
      // Si el mismo catno aparece dos veces (copias "(1)"), gana la primera.
      if (k && !idx.has(k)) idx.set(k, h);
    }
  };
  await recorrer(dirHandle, 0);
  return { idx, vistos };
}

// ── ARCHIVO DE EMAILS: ACCESO COMUN ────────────────────────────
// Lo usan el tab Pre-order y el de Rubadub ("Find ZIPs"). Vivia dentro de
// Pre-order y el importer de Rubadub no podia llegar a nada de esto.
//
// El secreto sigue sin persistirse — se pierde al recargar, nunca va en el
// bundle —, pero ahora se comparte entre tabs: pegarlo en uno vale para el otro.
const mailSecretStore = { v: '', subs: new Set() };

// El secreto con el que se entra al admin (LoginScreen, validado por el worker
// en ?action=admin-check). Se guarda UNA vez, en memoria —se pierde al recargar,
// nunca se persiste ni va en el bundle— y sirve para todo: el archivo de emails
// y Find ZIPs (mailSecretStore), la cola de entidades y generos y las subidas a
// R2 (entitiesSecret), y como valor inicial de los paneles que lo piden aparte.
function establecerSecretoAdmin(secreto) {
  mailSecretStore.v = secreto;
  mailSecretStore.subs.forEach(f => f(secreto));
  entitiesSecret = secreto;
}
function useMailSecret() {
  const [v, setV] = useState(mailSecretStore.v);
  useEffect(() => {
    mailSecretStore.subs.add(setV);
    return () => { mailSecretStore.subs.delete(setV); };
  }, []);
  const set = useCallback((x) => {
    mailSecretStore.v = x;
    mailSecretStore.subs.forEach(f => f(x));
  }, []);
  return [v, set];
}

// Rechazos del tab Pre-order (worker: lib/preorder-rejects.ts), con el mismo
// Bearer que el archivo. Map rdKey(catno) → {catno, tipo, fecha, distribuidor…}.
async function preorderRechazosFetch(secret) {
  const r = await fetch(`${WORKER_URL}?action=preorder-rejects`, { headers: { 'Authorization': `Bearer ${secret}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return new Map((d.items || []).map(x => [rdKey(x.catno), x]));
}
// SKUs de los productos UNLISTED (worker, Admin API): el listado de la
// Storefront API no los trae y salian como "sin alta" teniendolos.
async function preorderUnlistedFetch(secret) {
  const r = await fetch(`${WORKER_URL}?action=preorder-unlisted`, { headers: { 'Authorization': `Bearer ${secret}` } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d.items || [];
}
async function preorderRechazoSend(secret, method, body) {
  const r = await fetch(`${WORKER_URL}?action=preorder-reject`, {
    method, headers: { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d.item || d;
}

// Indice del archivo ya clasificado. Lanza con un mensaje que dice contra que.
async function mailFetchIndex(secret) {
  let r;
  try {
    r = await fetch(`${WORKER_URL}?action=emails-list`, { headers: { 'Authorization': `Bearer ${secret}` } });
  } catch (e) {
    // Un fallo de red llega como un escueto "Failed to fetch" sin decir contra que.
    throw new Error(`${e.message} — al llamar a ${WORKER_URL}?action=emails-list`);
  }
  if (r.status === 401) throw new Error('Secreto incorrecto.');
  if (!r.ok) throw new Error(`El worker devolvió ${r.status}.`);
  return ((await r.json()).emails || []).map(triageEmail);
}

// Cuerpo de un email. Cache de sesion: el mismo anuncio lo leen Pre-order y
// Rubadub, y cada Find ZIPs relee el archivo entero.
const mailBodyCache = new Map();
async function mailFetchBody(secret, name) {
  if (mailBodyCache.has(name)) return mailBodyCache.get(name);
  try {
    const r = await fetch(`${WORKER_URL}?action=emails-get&name=${encodeURIComponent(name)}`,
                          { headers: { 'Authorization': `Bearer ${secret}` } });
    if (!r.ok) return '';
    const html = (await r.json()).html || '';
    mailBodyCache.set(name, html);
    return html;
  } catch { return ''; }
}

// Fecha del email mas reciente archivado, por distribuidor (pedidos incluidos).
// Sirve para ver de un vistazo si el Apps Script ha dejado de empujar: estuvo
// parado del 28-08 al 16-09 sin que nada lo dijera.
const MAIL_DISTRIBUIDOR = { RD: 'Rubadub', RDORD: 'Rubadub', TV: 'Triple Vision', TVORD: 'Triple Vision',
                            WS: 'W&S', WSORD: 'W&S', DBH: 'DBH', DBHORD: 'DBH', MT: 'Mother Tongue', KUDOS: 'Kudos' };
function mailFreshness(idx) {
  const out = {};
  for (const e of idx || []) {
    const d = MAIL_DISTRIBUIDOR[e.prefix];
    if (d && e.date && (!out[d] || e.date > out[d])) out[d] = e.date;
  }
  return out;
}

// Host del worker + frescura del archivo por distribuidor. Ambar a partir de 4
// dias sin email nuevo: ningun distribuidor activo calla tanto, asi que eso es
// el Apps Script parado, no silencio del distribuidor.
function MailArchiveStatus({ idx }) {
  const fresh = mailFreshness(idx);
  const hoy = parseLocalDate(new Date().toLocaleDateString('en-CA'));
  const dias = (iso) => Math.round((hoy - parseLocalDate(iso)) / 86400000);
  return (
    <p style={{fontSize:9,color:S.muted,margin:'0 0 10px',fontFamily:'monospace',wordBreak:'break-all',lineHeight:1.7}}>
      worker: <span style={{color:S.accent}}>{WORKER_URL.replace('https://','')}</span>
      {idx && Object.entries(fresh).map(([d, iso]) => {
        const n = dias(iso);
        const viejo = n > 3;
        return (
          <span key={d} title={viejo ? `Sin emails de ${d} desde hace ${n} días: ¿se ha parado el push del Apps Script?` : ''}>
            {' · '}{d} <span style={{color: viejo ? '#ff8800' : S.text, fontWeight: viejo ? 700 : 400}}>{iso.slice(8,10)}-{iso.slice(5,7)}{viejo ? ` (${n} d)` : ''}</span>
          </span>
        );
      })}
    </p>
  );
}

// Enlaces de promopack → URL descargable. Los directos (Dropbox, bucket de TV)
// ya lo son; los del tracker de Mailchimp los sigue el worker, POR TANDAS de 40
// y sin truncar (el tope de 60 dejaba sin ZIP a casi todo).
//   -> Map url -> { dest, kind }   kind: dropbox | tvassets | otro | error
async function resolveZipLinks(secret, urls, onAvance) {
  // Directo: ya descargable. Dropbox vale en las dos formas: la actual
  // (/scl/fo/) y la antigua (/sh/), que el proxy baja igual con dl=1 —
  // comprobado, firma PK. El worker solo clasifica la primera como dropbox.
  const directo = (u) =>
    /^https:\/\/www\.dropbox\.com\/(scl\/fo|sh)\//i.test(u) ? { dest: rdCleanDropbox(u), kind: 'dropbox' }
    : /digitaloceanspaces\.com\/.*promopack/i.test(u) ? { dest: u, kind: 'tvassets' }
    : null;
  const esTracker = (u) => /^https:\/\/([a-z0-9.-]*\.)?(list-manage\.com|mailchi\.mp)\//i.test(u);

  const out = new Map();
  const todas = [...new Set(urls)];
  // origen -> URL que falta por seguir. El worker sigue UN salto, y los digests
  // encadenan tracker -> tracker -> Dropbox (FE005 en el digest del 14-09):
  // se vuelve a pedir lo que siga siendo un tracker, hasta 3 veces.
  let pend = new Map();
  for (const u of todas) { const d = directo(u); if (d) out.set(u, d); else pend.set(u, u); }
  const total = pend.size;
  let hechos = 0;
  for (let salto = 0; salto < 3 && pend.size; salto++) {
    const siguiente = new Map();
    const orig = [...pend.keys()];
    for (let i = 0; i < orig.length; i += 40) {
      const tanda = orig.slice(i, i + 40);
      const res = new Map();
      try {
        const r = await fetch(`${WORKER_URL}?action=resolve-links`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: tanda.map(o => pend.get(o)) }),
        });
        if (!r.ok) throw new Error(`resolve-links ${r.status}`);
        for (const x of (await r.json()).results || []) res.set(x.url, x);
        for (const o of tanda) {
          const x = res.get(pend.get(o));
          if (!x) { out.set(o, { dest: '', kind: 'error', error: 'sin respuesta del worker' }); continue; }
          const d = x.dest && directo(x.dest);
          if (d) out.set(o, d);
          else if (x.dest && esTracker(x.dest)) siguiente.set(o, x.dest);
          else out.set(o, { dest: x.dest, kind: x.kind, error: x.error });
        }
      } catch (e) {
        // Una tanda fallida no tumba las demas, pero tampoco se calla.
        for (const o of tanda) if (!out.has(o)) out.set(o, { dest: '', kind: 'error', error: e.message });
      }
      if (salto === 0) { hechos = Math.min(i + 40, orig.length); if (onAvance) onAvance(hechos, total); }
    }
    pend = siguiente;
  }
  for (const [o, u] of pend) out.set(o, { dest: u, kind: 'error', error: 'demasiados saltos de tracker' });
  return out;
}

// Baja un promopack por el proxy del worker. Nunca con anchor-click: Dropbox
// redirige a una pagina intermedia y el navegador abandona el admin.
//   -> { ok:true, blob } | { ok:false, estado:'caducado'|'no-zip'|'error', detalle }
// El proxy da 410 en dos casos distintos y solo el texto los separa.
async function fetchZipViaProxy(secret, url) {
  let res;
  try {
    res = await fetch(`${WORKER_URL}?action=zip-proxy&url=${encodeURIComponent(url)}`,
                      { headers: { 'Authorization': `Bearer ${secret}` } });
  } catch (e) { return { ok: false, estado: 'error', detalle: e.message }; }
  if (res.ok) {
    try {
      const blob = await res.blob();      // espera al fichero COMPLETO
      return blob.size ? { ok: true, blob } : { ok: false, estado: 'no-zip', detalle: 'respuesta vacía' };
    } catch (e) { return { ok: false, estado: 'error', detalle: `cortado a medias: ${e.message}` }; }
  }
  let err = '';
  try { err = (await res.json()).error || ''; } catch { /* sin cuerpo JSON */ }
  if (res.status === 410 && /caducado/i.test(err)) return { ok: false, estado: 'caducado', detalle: err };
  if (res.status === 410) return { ok: false, estado: 'no-zip', detalle: err };
  if (res.status === 401) return { ok: false, estado: 'error', detalle: 'secreto incorrecto' };
  return { ok: false, estado: 'error', detalle: `HTTP ${res.status}${err ? ` · ${err}` : ''}` };
}

// Casar claves rdKey de una espina (la factura) con claves candidatas (ZIPs,
// catnos de email). Exacto primero; si no, sufijo de formato — los ficheros y
// los emails a veces llevan un token que el SKU de Rubadub omite ("AOS-111" ↔
// "aos111lp", "EB004" ↔ "EB004S"). Solo candidatas no reclamadas por un exacto,
// y solo si lo que sobra es un formato conocido: asi "AOS-432-J" (…432J) nunca
// se lleva lo de "AOS-432Z" (…432Z).
//   -> Map spineKey -> candKey
// DUB: la factura de Rubadub dice "AD002dub" y W&S y el email dicen "AD002"
// (154854-AD002.zip), y es el mismo disco — confirmado por Eduardo.
const FORMAT_SUFFIXES = ['LP','EP','S','RE','X','R','12','7','CD','DUB'];
function matchKeysWithSuffix(spineKeys, candKeys) {
  const cands = [...new Set(candKeys)];
  const candSet = new Set(cands);
  const out = new Map();
  const claimed = new Set();
  for (const k of spineKeys) if (candSet.has(k)) { out.set(k, k); claimed.add(k); }
  for (const k of spineKeys) {
    if (out.has(k)) continue;
    const hit = cands.find(zk => {
      if (claimed.has(zk)) return false;
      const [a, b] = zk.length > k.length ? [zk, k] : [k, zk];
      return a.startsWith(b) && FORMAT_SUFFIXES.includes(a.slice(b.length));
    });
    if (hit) { out.set(k, hit); claimed.add(hit); }
  }
  return out;
}

// ── TRIAGE DEL ARCHIVO DE EMAILS ───────────────────────────────
// El Apps Script archiva cada email del distribuidor como
// {PREFIJO}__{asunto}__{fecha}.html y lo empuja al worker. Aqui se clasifica
// por NOMBRE, sin abrir el cuerpo: abrir 207 emails para pintar una tabla seria
// absurdo, y el parseo de campos vive en parseDistributorEmail y en ningun otro
// sitio. Reglas descubiertas contra el archivo real (207 emails, abril-agosto).
const MAIL_SOURCES = {
  WS:    { label: 'Word & Sound',  kind: 'material' },
  DBH:   { label: 'DBH',           kind: 'material' },
  TV:    { label: 'Triple Vision', kind: 'material' },
  RD:    { label: 'Rubadub',       kind: 'material' },
  SUBWAX: { label: 'Subwax',       kind: 'material' },
  WSORD: { label: 'W&S · pedido',  kind: 'pedido'   },
  RDORD: { label: 'RD · pedido',   kind: 'pedido'   },
  TVORD: { label: 'TV · pedido',   kind: 'pedido'   },
  DBHORD: { label: 'DBH · pedido', kind: 'pedido'   },
  // Llegan como Fwd de Eduardo (ver FUENTES_REENVIO): sin parser todavia, se
  // listan como material para verlos en la tabla.
  MT:    { label: 'Mother Tongue', kind: 'material' },
  KUDOS: { label: 'Kudos',         kind: 'material' },
};


// Un catno de verdad mezcla letras y digitos; exigirlo evita colar "VIA" o
// "RAWAX" como si lo fueran. Es DECORATIVO — para reconocer el disco de un
// vistazo — y no empareja nada.
const mailLooksLikeCatno = (t) => /[A-Z]/.test(t) && /\d/.test(t) && t.length >= 4;
function mailCatno(prefix, subject) {
  const s = subject.replace(/-+/g, ' ').trim();
  if (prefix === 'TV') {
    const head = subject.replace(MAIL_REVISION, '').replace(/^-+/, '');
    return head.split(/---|-{1,2}/).map(t => t.trim()).find(mailLooksLikeCatno) || '';
  }
  if (prefix === 'RD') {
    const m = s.match(/([A-Z][A-Z0-9._#/-]*\d[A-Z0-9._#/-]*)\s*$/);
    return m && mailLooksLikeCatno(m[1]) ? m[1] : '';
  }
  if (prefix === 'DBH') {
    const after = s.split(/OUT SOON|Out soon|Upcoming/i)[1];
    return after ? (after.split(/\s+/).find(mailLooksLikeCatno) || '') : '';
  }
  return '';
}

function triageEmail(e) {
  const src = MAIL_SOURCES[e.prefix] || { label: e.prefix || '?', kind: 'material' };
  const esPedido = src.kind === 'pedido' || (!FUENTES_REENVIO.has(e.prefix) && MAIL_ORDER.test(e.subject));
  return {
    ...e,
    label: esPedido && src.kind === 'material' ? `${src.label} · pedido` : src.label,
    kind: esPedido ? 'pedido' : 'material',
    digest: MAIL_DIGEST.some(re => re.test(e.subject)),
    revision: MAIL_REVISION.test(e.subject),
    catno: esPedido ? '' : mailCatno(e.prefix, e.subject),
    tipo: esPedido ? 'pedido' : MAIL_REVISION.test(e.subject) ? 'revisión'
        : MAIL_DIGEST.some(re => re.test(e.subject)) ? 'digest' : 'per-release',
  };
}

// Estado por email. Clave = filename, igual que el ritual de terminal al que
// sustituye, para que uno pueda leer lo del otro si hiciera falta.
const MAIL_STATE_KEY = 'houseonly_email_state';
const loadMailState = () => {
  try { return JSON.parse(localStorage.getItem(MAIL_STATE_KEY)) || {}; } catch { return {}; }
};
const saveMailState = (s) => {
  try { localStorage.setItem(MAIL_STATE_KEY, JSON.stringify(s)); } catch { /* quota */ }
};

// ── PRE-ORDER / FORTHCOMING IMPORTER ───────────────────────────
// Lists distributor-announced records that have NOT yet arrived as paid
// pre-orders. Differs from the invoice-driven DBHImporter in its FRONT half:
//   • input is a MANIFEST (cat-no → artist/title/label/genre/release/price),
//     generated from the distributor "Coming soon" emails (CSV or JSON), not an
//     order invoice CSV. Pre-orders have no invoice.
//   • each release is matched to a ZIP folder (operator-downloaded) by cat-no.
//   • a RECONCILIATION view shows: ready (manifest+ZIP), manifest-but-no-ZIP
//     ("download these"), and ZIP-but-no-manifest ("need date/price").
// The BACK half (ZIP → R2 assets → row → Shopify CSV) reuses the existing
// machinery: uploadToR2, buildDescriptionHtml, loadJSZip, mapGenre, catnoFromZip.
//
// Pre-order rows carry the markers the Part-1 display layer reads:
//   • Variant Inventory Qty   : 0
//   • Variant Inventory Policy: continue   (oversell → negative stock = demand)
//   • Tags                    : + forthcoming + release:YYYY-MM-DD
// After bulk-upload to Shopify, the Forthcoming section shows them automatically.
// ── BANDEJA DE ESCUCHA (Pre-order, fase 2) ─────────────────────
// Los promopacks de RD/TV que el worker ya bajo a R2 (lib/listen.ts), con una
// cola propia: el admin no va dentro de PlayerProvider. Las URLs firmadas
// caducan en 1 h; si una pista falla por eso (401/403) se piden otra vez las
// de lo que hay en la cola y se sigue en la misma pista y segundo. Cada pestana
// carga solo su vista, de 30 en 30 (listen-list vista= / cursor).
// Decisiones: Pre-order solo marca (la carga al tab es la fase 3), Pendiente
// lo pasa a su pestana (sale de "por decidir"), Rechazar usa el mismo filtro
// del 20-10 (temporal/definitivo). Los precios son coste dealer, no de venta.
// Sin audio no es un error mudo: se ve con portada y prosa del correo, se puede
// decidir, y "subir audio" mete el que se consiga por otra via (listen-upload).
const LISTEN_ESTADO = {
  listo:           { txt: 'listo',           col: S.accent },
  descarga_manual: { txt: 'descarga manual', col: '#ff8800' },
  sin_zip:         { txt: 'sin ZIP',         col: '#ff8800', ayuda: 'el correo no trae promopack' },
  sin_audio:       { txt: 'sin audio',       col: '#ff8800', ayuda: 'el ZIP no trae MP3' },
  caducado:        { txt: 'enlace caducado', col: S.danger, ayuda: 'el Dropbox del promopack ya no baja: pide el promo' },
  error:           { txt: 'error',           col: S.danger },
};
const LISTEN_VISTAS = [
  ['por_decidir', 'Por decidir'],
  ['pendientes', 'Pendientes'],
  ['elegidos', 'Elegidos pre-order'],
  ['para_pedir', 'Para pedir'],
  ['rechazados', 'Rechazados'],
  ['cargados', 'Cargados'],
];
const vistaDeDecision = d => !d ? 'por_decidir' : d === 'pendiente' ? 'pendientes' : d === 'preorder' ? 'elegidos' : d === 'cargado' ? 'cargados'
  : (d === 'pedir' || d === 'pedido') ? 'para_pedir' : 'rechazados';
// "Para pedir": el texto que se pega en el carrito de DBH o en el correo a RD.
const textoPedido = (dist, items) => {
  const uds = items.reduce((s, x) => s + (x.cantidad || 2), 0);
  const total = items.reduce((s, x) => s + (x.dealerPrice || 0) * (x.cantidad || 2), 0);
  return [`Pedido ${dist} — ${items.length} discos, ${uds} uds, ${coma(total)} €`,
    ...items.map(x => [x.catno, `${x.artist} — ${x.title}`, `${x.cantidad || 2} uds`,
      x.dealerPrice == null ? '' : x.gbp != null ? `£${coma(x.gbp)}` : `${coma(x.dealerPrice)} €`, x.ficha_url || ''].filter(Boolean).join(' · '))].join('\n');
};
const LISTEN_PAGINA = 30;
const coma = n => Number(n).toFixed(2).replace('.', ',');
const mmss = s => (Number.isFinite(s) && s > 0) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '0:00';

// `onCargar(discos)`: lo pone el tab Pre-order; mete los elegidos en su manifest
// y devuelve {anadidos, enTienda: [{clave, catno, como, handle}], sinAudio, errores}.
// `ultimaCarga`: lo que "List pre-orders" acaba de marcar como cargado, para
// moverlo a Cargados sin esperar a la lista de KV (tarda hasta 60 s).
function ListenInbox({ onCargar, ultimaCarga }) {
  const [secret, setSecret] = useMailSecret();
  const [cache, setCache] = useState(() => new Map());  // clave -> disco (con _exp), de todas las cargas
  const [lista, setLista] = useState(null);       // {vista, claves, count, cursor}; null = sin cargar
  const [counts, setCounts] = useState(null);
  const [lastRun, setLastRun] = useState(null);
  const [cargando, setCargando] = useState(false);
  const [err, setErr] = useState('');
  const [aviso, setAviso] = useState('');
  const [vista, setVista] = useState('por_decidir');
  const [busy, setBusy] = useState('');           // clave con una decision en vuelo
  const [rechazando, setRechazando] = useState(''); // clave eligiendo temporal/definitivo
  const [cola, setCola] = useState([]);           // [{clave, idx}]
  const [pos, setPos] = useState(-1);
  const [playing, setPlaying] = useState(false);
  const [tiempo, setTiempo] = useState({ t: 0, d: 0 });
  const [verCola, setVerCola] = useState(false);
  const [toast, setToast] = useState('');
  const [todoAnadido, setTodoAnadido] = useState(null);  // {vista, n}: pistas que anadio "+ todo"
  const [motivoCarga, setMotivoCarga] = useState({});  // clave -> {txt, col}: por que no entro (o entro sin audio)
  const [promote, setPromote] = useState(null);       // {activo, pruebas, audio, covers} del worker
  const [modo, setModo] = useState('');               // meta:listen_mode ahora mismo
  // Con el secreto del login del admin no se pide nada (como las demas pestanas):
  // carga sola, sin desplegarse. El campo solo sale si no hay secreto.
  const [pideSecreto] = useState(() => !mailSecretStore.v);
  const [abierta, setAbierta] = useState(false);
  const [cargandoPre, setCargandoPre] = useState(false);
  const [subiendo, setSubiendo] = useState('');      // clave con una subida de audio en vuelo
  const [subida, setSubida] = useState({});          // clave -> { txt } (progreso) | { error }, junto al boton
  const toastRef = useRef(0);
  const audioRef = useRef(null);
  const cacheRef = useRef(new Map());
  const colaRef = useRef([]);
  const posRef = useRef(-1);
  const reanudarRef = useRef({ t: 0, play: true });
  const ultimoTRef = useRef(0);
  const reintentoRef = useRef('');                // "clave:idx" ya renovada una vez
  const decididoRef = useRef(new Map());          // clave -> decision tomada en esta pestana (la lista de KV tarda)
  useEffect(() => { colaRef.current = cola; }, [cola]);
  useEffect(() => { posRef.current = pos; }, [pos]);

  const porClave = cache;
  const actual = pos >= 0 ? cola[pos] : null;
  const actualItem = actual ? porClave.get(actual.clave) : null;
  const actualTrack = actualItem?.tracks?.[actual.idx] || null;
  const srcActual = actualTrack?.url || '';
  // Que pista toca, aparte de su URL: dos pistas con la misma URL, o volver a
  // pulsar la que suena, tambien tienen que recargar.
  const idActual = actual ? `${pos}:${actual.clave}:${actual.idx}` : '';

  const pide = async (qs) => {
    const r = await fetch(`${WORKER_URL}?action=listen-list&${qs}`, { headers: { 'Authorization': `Bearer ${secret}` } });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) throw new Error('Secreto incorrecto.');
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  };
  const guarda = (its, expiresIn) => {
    const exp = Date.now() + (expiresIn || 3600) * 1000;
    const m = new Map(cacheRef.current);
    for (const it of its) m.set(it.clave, { ...it, _exp: exp });
    cacheRef.current = m;
    setCache(m);
  };
  // Si al guardar cambia la URL de lo que suena, sigue donde iba y como iba.
  const mantener = () => { const a = audioRef.current; reanudarRef.current = { t: a?.currentTime || 0, play: a ? !a.paused : false }; };

  // Una pestana: la primera pagina, o la siguiente con `mas`.
  const cargarVista = async (v, mas = false) => {
    if (!secret) { setErr('Pega el BOOTSTRAP_AUTH_SECRET.'); return false; }
    setCargando(true); setErr('');
    try {
      const cur = mas && lista?.vista === v ? lista.cursor : null;
      const d = await pide(`vista=${v}&limit=${LISTEN_PAGINA}${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`);
      mantener();
      guarda(d.items || [], d.expires_in);
      setCounts(d.counts || null);
      setLastRun(d.last_run || null);
      setPromote(d.promote || null);
      setModo(d.modo || '');
      // La lista de KV va hasta 60 s por detras de lo recien decidido: en la
      // primera pagina se suma lo que esta pestana ya sabe que es de esta vista
      // y se quita lo que sabe que ya no lo es.
      let claves = (d.items || []).map(x => x.clave);
      let count = d.count ?? 0;
      if (!cur) {
        const cambiado = new Map([...decididoRef.current].map(([c, dec]) => [c, vistaDeDecision(dec)]));
        const fuera = claves.filter(c => cambiado.has(c) && cambiado.get(c) !== v);
        const dentro = [...cambiado].filter(([c, vv]) => vv === v && !claves.includes(c)).map(([c]) => c).filter(c => cacheRef.current.has(c));
        claves = [...dentro, ...claves.filter(c => !fuera.includes(c))];
        count = Math.max(0, count + dentro.length - fuera.length);
        if (d.counts) setCounts({ ...d.counts, [v]: count });
      }
      setLista(l => ({ vista: v, claves: [...(cur && l?.vista === v ? l.claves : []), ...claves], count, cursor: d.cursor || null }));
      return true;
    } catch (e) {
      setErr(`listen-list: ${e.message}`);
      return false;
    } finally { setCargando(false); }
  };
  const cambiaVista = (v) => { setVista(v); setRechazando(''); cargarVista(v); };
  useEffect(() => { if (!pideSecreto && secret) cargarVista('por_decidir'); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // URLs nuevas para todo lo que hay en la cola (de la pestana que sea).
  const renovar = async (reanudar) => {
    const claves = [...new Set(colaRef.current.map(c => c.clave))];
    try {
      reanudarRef.current = reanudar;
      for (let i = 0; i < claves.length; i += 100) {
        const d = await pide(`claves=${encodeURIComponent(claves.slice(i, i + 100).join(','))}`);
        guarda(d.items || [], d.expires_in);
      }
      return true;
    } catch (e) {
      setErr(`listen-list: ${e.message}`);
      return false;
    }
  };

  // Cambia la pista (o sus URLs tras renovar): carga y, si toca, suena.
  useEffect(() => {
    const a = audioRef.current; if (!a) return;
    if (!srcActual) { a.pause(); a.removeAttribute('src'); setPlaying(false); return; }
    const { t, play } = reanudarRef.current;
    reanudarRef.current = { t: 0, play: true };
    a.src = srcActual;
    const go = () => {
      if (t) { try { a.currentTime = t; } catch { /* sin metadata aun: empieza en 0 */ } }
      if (play) a.play().catch(() => setPlaying(false));
    };
    a.addEventListener('loadedmetadata', go, { once: true });
    return () => a.removeEventListener('loadedmetadata', go);
  }, [srcActual, idActual]);

  // A una pista concreta de la cola. Si a sus URLs les queda menos de un
  // minuto, se renuevan antes de empezar.
  const irA = async (i) => {
    if (i < 0 || i >= colaRef.current.length) { setPos(-1); return; }
    const it = cacheRef.current.get(colaRef.current[i].clave);
    if (!it || Date.now() > it._exp - 60_000) await renovar({ t: 0, play: true });
    reanudarRef.current = { t: 0, play: true };
    setPos(i);
  };
  const siguiente = () => irA(posRef.current + 1);

  const pistasDe = it => (it.tracks || []).map((_, idx) => ({ clave: it.clave, idx }));
  // Pulsar una pista: suena YA. Esa pista y las siguientes del disco pasan justo
  // detras de lo ya oido (si estaban en la cola, se mueven, no se duplican) y la
  // cola que hubiera sigue detras, en su orden.
  const escuchar = (it, idx = 0) => {
    const mueve = x => x.clave === it.clave && x.idx >= idx;
    const c = colaRef.current, p = posRef.current;
    const antes = c.slice(0, p + 1).filter(x => !mueve(x));
    const despues = c.slice(p + 1).filter(x => !mueve(x));
    const n = [...antes, ...pistasDe(it).slice(idx), ...despues];
    colaRef.current = n;
    setCola(n);
    setPos(-1);
    setTimeout(() => irA(antes.length), 0);
  };
  const avisa = (txt) => {
    setToast(txt);
    clearTimeout(toastRef.current);
    toastRef.current = setTimeout(() => setToast(''), 2000);
  };
  const enCola = useMemo(() => new Set(cola.map(c => `${c.clave}:${c.idx}`)), [cola]);
  const todoEnCola = it => (it.tracks || []).length > 0 && it.tracks.every((_, idx) => enCola.has(`${it.clave}:${idx}`));
  // Anade sin repetir; no arranca sola: la barra aparece y se le da a ▶.
  const aCola = (discos) => {
    const ya = new Set(colaRef.current.map(c => `${c.clave}:${c.idx}`));
    const nuevas = discos.flatMap(pistasDe).filter(c => !ya.has(`${c.clave}:${c.idx}`));
    if (nuevas.length) {
      const c = [...colaRef.current, ...nuevas];
      colaRef.current = c;
      setCola(c);
    }
    avisa(nuevas.length ? `Añadida${nuevas.length > 1 ? 's' : ''} ${nuevas.length} pista${nuevas.length > 1 ? 's' : ''} a la cola` : 'Ya estaban en la cola');
    return nuevas.length;
  };
  const quitarDeCola = (i) => {
    const c = colaRef.current.filter((_, j) => j !== i);
    colaRef.current = c;
    setCola(c);
    const p = posRef.current;
    if (i < p) setPos(p - 1);
    else if (i === p) {
      // La que sonaba: pasa a la siguiente, que ahora ocupa el mismo indice.
      if (i < c.length) { reanudarRef.current = { t: 0, play: !audioRef.current?.paused }; setPos(-1); setTimeout(() => setPos(i), 0); }
      else setPos(-1);
    }
    if (!c.length) setVerCola(false);
  };
  const vaciarCola = () => { colaRef.current = []; setCola([]); setPos(-1); setVerCola(false); setTodoAnadido(null); };

  const onError = async () => {
    const cur = colaRef.current[posRef.current]; if (!cur) return;
    const it = cacheRef.current.get(cur.clave);
    const tr = it?.tracks?.[cur.idx];
    if (!tr) { siguiente(); return; }
    const id = `${cur.clave}:${cur.idx}`;
    let status = 0;
    try { status = (await fetch(tr.url, { method: 'HEAD' })).status; } catch { /* sin red: status 0 */ }
    if ((status === 401 || status === 403 || Date.now() > it._exp) && reintentoRef.current !== id) {
      reintentoRef.current = id;
      if (await renovar({ t: ultimoTRef.current, play: true })) return;   // el efecto sigue en el mismo punto
    }
    setAviso(`No se pudo reproducir ${it.catno} · ${tr.name}${status ? ` (HTTP ${status})` : ''}: se salta.`);
    siguiente();
  };

  const toggle = () => {
    const a = audioRef.current; if (!a) return;
    if (!srcActual) { if (colaRef.current.length) irA(0); return; }
    if (a.paused) a.play().catch(() => {}); else a.pause();
  };
  const buscar = (e) => {
    const a = audioRef.current; if (!a || !tiempo.d) return;
    const r = e.currentTarget.getBoundingClientRect();
    a.currentTime = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * tiempo.d;
  };

  const decidir = async (it, decision, tipo, extra = {}) => {
    setBusy(it.clave); setErr('');
    try {
      const r = await fetch(`${WORKER_URL}?action=listen-decide`, {
        method: 'POST', headers: { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ clave: it.clave, decision, tipo, ...extra }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      const previo = cacheRef.current.get(it.clave);
      const nuevo = { ...previo, decision: d.item.decision || undefined, decided_at: d.item.decided_at || undefined, rechazo: d.item.rechazo || undefined,
        cantidad: d.item.cantidad ?? undefined, pedido_at: d.item.pedido_at ?? undefined,
        ...(previo?.decision === 'cargado' ? { cargado_at: undefined, handle: undefined, en_tienda_como: undefined, cargado_desde: undefined } : {}) };
      const m = new Map(cacheRef.current).set(it.clave, nuevo);
      cacheRef.current = m;
      setCache(m);
      decididoRef.current.set(it.clave, nuevo.decision);
      // Cambia de pestana: sale de la lista abierta y se mueven los contadores.
      const de = vistaDeDecision(it.decision), a = vistaDeDecision(nuevo.decision);
      if (de !== a) {
        setCounts(c => c && { ...c, [de]: Math.max(0, (c[de] || 0) - 1), [a]: (c[a] || 0) + 1 });
        setLista(l => l && l.vista === de ? { ...l, claves: l.claves.filter(c => c !== it.clave), count: Math.max(0, l.count - 1) } : l);
      }
      setRechazando('');
    } catch (e) {
      setErr(`No se pudo guardar la decisión de ${it.catno}: ${e.message}`);
    } finally { setBusy(''); }
  };

  // "Para pedir": copiar el pedido de un distribuidor y marcarlo pedido. Van
  // sobre TODOS sus discos en 'pedir', no solo la pagina abierta.
  const [pidiendo, setPidiendo] = useState('');
  const porPedir = async (dist) => {
    const todos = [];
    let cur = null;
    do {
      const d = await pide(`vista=para_pedir&limit=100${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`);
      guarda(d.items || [], d.expires_in);
      todos.push(...(d.items || []));
      cur = d.cursor || null;
    } while (cur);
    return todos.filter(x => x.decision === 'pedir' && x.distribuidor === dist);
  };
  const copiarPedido = async (dist) => {
    setPidiendo(dist); setErr('');
    try {
      const items = await porPedir(dist);
      if (!items.length) { setAviso(`No hay discos de ${dist} por pedir.`); return; }
      await navigator.clipboard.writeText(textoPedido(dist, items));
      setAviso(`Copiado el pedido de ${dist}: ${items.length} discos. Cuando lo hagas, pulsa "Marcar pedido".`);
    } catch (e) { setErr(`Copiar pedido: ${e.message}`); }
    finally { setPidiendo(''); }
  };
  const marcarPedido = async (dist) => {
    setPidiendo(dist); setErr('');
    try {
      const items = await porPedir(dist);
      if (!items.length) { setAviso(`No hay discos de ${dist} por pedir.`); return; }
      if (!window.confirm(`Marcar como pedidos ${items.length} discos de ${dist}?\n\n${items.map(x => `${x.catno}: ${x.cantidad || 2}`).join('\n')}`)) return;
      for (const it of items) await decidir(it, 'pedido');
      setAviso(`${items.length} discos de ${dist} marcados como pedidos. Entran en la tienda con la factura.`);
    } catch (e) { setErr(`Marcar pedido: ${e.message}`); }
    finally { setPidiendo(''); }
  };

  // Fichas que una pasada se salto (2026-12-03: el parser de Subwax perdia las
  // que traen el precio en un <div> aparte). El worker reabre los correos ya
  // cerrados; va por tandas (su tope por pasada) hasta que no quede nada.
  const [repasando, setRepasando] = useState(false);
  const repasarSubwax = async () => {
    setRepasando(true); setErr('');
    try {
      let nuevos = 0, vueltas = 0, quedan = true;
      while (quedan && vueltas++ < 12) {
        const r = await fetch(`${WORKER_URL}?action=listen-run&fuente=SUBWAX&dias=14&reabrir=1`, { method: 'POST', headers: { 'Authorization': `Bearer ${secret}` } });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        nuevos += d.nuevos || 0;
        quedan = !!d.quedan;
        setAviso(`Repasar Subwax — ${nuevos} disco(s) nuevos${quedan ? ', sigue…' : '.'}`);
      }
      await cargarVista(vista);
    } catch (e) { setErr(`Repasar Subwax: ${e.message}`); }
    finally { setRepasando(false); }
  };

  // "Cargar elegidos": TODOS los elegidos (no solo la pagina abierta) al
  // manifest del Pre-order. Solo mete filas; "cargado" lo marca "List pre-orders".
  // La lista de KV puede ir hasta 60 s por detras de una decision recien tomada
  // (2026-11-03: 4 elegidos, la lista solo dio 1), asi que se une con lo que
  // esta pestana sabe que es elegido y se confirma disco a disco con claves=,
  // que lee cada registro (get) y no la lista.
  const cargarElegidos = async () => {
    if (!onCargar) return;
    setCargandoPre(true); setErr('');
    try {
      const claves = new Set();
      let cur = null;
      do {
        const d = await pide(`vista=elegidos&limit=100${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`);
        for (const it of d.items || []) claves.add(it.clave);
        cur = d.cursor || null;
      } while (cur);
      for (const it of cacheRef.current.values()) if (it.decision === 'preorder') claves.add(it.clave);
      const todos = [];
      const pedir = [...claves];
      for (let i = 0; i < pedir.length; i += 100) {
        const d = await pide(`claves=${encodeURIComponent(pedir.slice(i, i + 100).join(','))}`);
        mantener();
        guarda(d.items || [], d.expires_in);
        todos.push(...(d.items || []).filter(it => it.decision === 'preorder'));
      }
      if (!todos.length) { setAviso('No hay elegidos que cargar.'); return; }
      const deTodos = new Map(todos.map(x => [x.clave, x]));
      // La pestana y su contador, con los elegidos confirmados (no los de la lista atrasada).
      setCounts(c => c && { ...c, elegidos: todos.length });
      setLista(l => l && l.vista === 'elegidos' ? { ...l, claves: [...new Set([...l.claves, ...todos.map(x => x.clave)])], count: Math.max(l.count, todos.length) } : l);
      // Lo que ya se envia (preorder: false) no es un pre-order: ni stock 0 ni
      // forthcoming. Se pide desde "Para pedir"; el worker ya no deja elegirlo,
      // esto cubre los que se eligieron antes del 10-11.
      const disponibles = todos.filter(it => it.preorder === false);
      const motivos = {};
      for (const it of disponibles) motivos[it.clave] = { txt: 'no entra: ya disponible, no es un pre-order (va a Para pedir)', col: '#ff8800' };
      const cargables = todos.filter(it => it.preorder !== false);
      if (!cargables.length) { setMotivoCarga(m => ({ ...m, ...motivos })); setAviso(`Cargar elegidos — ${disponibles.length} ya disponible(s): no van al Pre-order.`); return; }
      const res = await onCargar(cargables);
      for (const x of res.enTienda || []) motivos[x.clave] = { txt: `no entra: ya en tienda como ${x.handle || x.como}${x.handle && x.como !== x.handle ? ` (SKU ${x.como})` : ''}`, col: '#ff8800' };
      for (const c of res.sinAudio || []) motivos[c] = { txt: 'en el manifest sin audio: espera su ZIP', col: '#ff8800' };
      for (const e of res.errores || []) if (e.clave !== '—') motivos[e.clave] = { txt: `no entra: ${e.error}`, col: S.danger };
      for (const c of res.anadidos || []) if (!motivos[c]) motivos[c] = { txt: 'en el manifest: falta "List pre-orders"', col: S.accent };
      setMotivoCarga(m => ({ ...m, ...motivos }));
      // Lo que ya esta en la tienda no se queda en Elegidos: pasa a Cargados con
      // su motivo (sin copiar nada), y "deshacer carga" lo devuelve.
      const aCargados = [];
      for (const x of res.enTienda || []) {
        const como = x.handle || x.como;
        try {
          const r = await fetch(`${WORKER_URL}?action=listen-decide`, {
            method: 'POST', headers: { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ clave: x.clave, decision: 'cargado', en_tienda: como }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
          aCargados.push({ clave: x.clave, cargado_at: d.item.cargado_at, en_tienda_como: d.item.en_tienda_como });
        } catch (e) { motivos[x.clave] = { txt: `ya en tienda como ${como}, pero no se pudo pasar a Cargados: ${e.message}`, col: S.danger }; }
      }
      if (aCargados.length) {
        const m = new Map(cacheRef.current);
        for (const x of aCargados) {
          m.set(x.clave, { ...(m.get(x.clave) || deTodos.get(x.clave)), decision: 'cargado', decided_at: x.cargado_at, cargado_at: x.cargado_at, en_tienda_como: x.en_tienda_como });
          decididoRef.current.set(x.clave, 'cargado');
        }
        cacheRef.current = m;
        setCache(m);
        const fuera = new Set(aCargados.map(x => x.clave));
        setCounts(c => c && { ...c, elegidos: Math.max(0, (c.elegidos || 0) - fuera.size), cargados: (c.cargados || 0) + fuera.size });
        setLista(l => l && l.vista === 'elegidos' ? { ...l, claves: l.claves.filter(c => !fuera.has(c)), count: Math.max(0, l.count - fuera.size) } : l);
        setMotivoCarga(mc => { const n = { ...mc }; for (const c of fuera) delete n[c]; return n; });
      }
      setMotivoCarga(m => ({ ...m, ...Object.fromEntries(Object.entries(motivos).filter(([c]) => !aCargados.some(x => x.clave === c))) }));
      setAviso(`Cargar elegidos — ${resumenCarga(todos.length, res)}${aCargados.length ? ` Los ya en tienda pasan a Cargados (${aCargados.length}).` : ''} "Cargado" se marca al pulsar "List pre-orders".`);
    } catch (e) {
      setErr(`Cargar elegidos: ${e.message}`);
    } finally { setCargandoPre(false); }
  };

  // Tras "List pre-orders": lo cargado pasa a Cargados aqui mismo.
  useEffect(() => {
    if (!ultimaCarga?.items?.length) return;
    const m = new Map(cacheRef.current);
    const movidos = [];
    for (const x of ultimaCarga.items) {
      const prev = m.get(x.clave);
      if (prev && prev.decision !== 'cargado') movidos.push({ clave: x.clave, de: vistaDeDecision(prev.decision) });
      m.set(x.clave, { ...(prev || { clave: x.clave, catno: x.clave, tracks: [] }), decision: 'cargado', decided_at: x.cargado_at, cargado_at: x.cargado_at, handle: x.handle });
      decididoRef.current.set(x.clave, 'cargado');
    }
    cacheRef.current = m;
    setCache(m);
    setMotivoCarga(mc => { const n = { ...mc }; for (const x of ultimaCarga.items) delete n[x.clave]; return n; });
    if (movidos.length) {
      setCounts(c => {
        if (!c) return c;
        const n = { ...c };
        for (const x of movidos) { n[x.de] = Math.max(0, (n[x.de] || 0) - 1); n.cargados = (n.cargados || 0) + 1; }
        return n;
      });
      const fuera = new Set(movidos.map(x => x.clave));
      setLista(l => l && l.vista !== 'cargados' ? { ...l, claves: l.claves.filter(c => !fuera.has(c)), count: Math.max(0, l.count - l.claves.filter(c => fuera.has(c)).length) } : l);
    }
  }, [ultimaCarga]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Descarga manual": un ZIP, o MP3 sueltos (se empaquetan aqui), al worker.
  // "Descarga manual": fichero a fichero, no en un ZIP. Cloudflare corta toda
  // peticion de mas de 100 MB sin cabeceras CORS (HG001, 103 MB: el boton no
  // hacia nada). El ZIP se abre aqui, se elige con las reglas del worker y cada
  // fichero va aparte (listen-upload &parte=fichero); el audio de antes solo se
  // sustituye al cerrar (&parte=fin).
  const subirAudio = async (it, files) => {
    const fs = [...(files || [])];
    if (!fs.length) return;
    const pon = (x) => setSubida(s => { const n = { ...s }; if (x) n[it.clave] = x; else delete n[it.clave]; return n; });
    const mb = (n) => `${(n / 1048576).toFixed(1).replace('.', ',')} MB`;
    const lote = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const url = (qs) => `${WORKER_URL}?action=listen-upload&clave=${encodeURIComponent(it.clave)}&lote=${lote}&${qs}`;
    const cab = { 'Authorization': `Bearer ${secret}` };
    let empezado = false;
    setSubiendo(it.clave); setErr(''); pon({ txt: 'Preparando…' });
    try {
      let piezas;
      if (fs.length === 1 && /\.zip$/i.test(fs[0].name)) {
        pon({ txt: `Abriendo ${fs[0].name} (${mb(fs[0].size)})…` });
        const JSZip = await loadJSZip();
        let z;
        try { z = await JSZip.loadAsync(fs[0]); } catch (e) { throw new Error(`${fs[0].name} no es un ZIP válido (${e.message})`); }
        const lista = Object.values(z.files).filter(f => !f.dir).map(f => ({ name: f.name, size: f._data?.uncompressedSize ?? 0 }));
        const el = eligeFicheros(lista);
        if (!el.mp3.length) throw new Error(`${fs[0].name} no trae MP3`);
        const pieza = (tipo, name, n) => ({ tipo, n, nombre: baseFichero(name), tam: lista.find(x => x.name === name)?.size || 0, datos: () => z.file(name).async('blob') });
        piezas = [...el.mp3.map((n, i) => pieza('pista', n, i + 1)),
          ...[['portada', el.portada], ['promotext', el.promotext], ['salespaper', el.salespaper]].filter(([, n]) => n).map(([t, n]) => pieza(t, n))];
      } else {
        const mp3 = fs.filter(f => /\.mp3$/i.test(f.name));
        if (!mp3.length) throw new Error('elige un ZIP o MP3');
        piezas = eligeFicheros(mp3.map(f => ({ name: f.name, size: f.size }))).mp3
          .map((name, i) => { const f = mp3.find(x => x.name === name); return { tipo: 'pista', n: i + 1, nombre: name, tam: f.size, datos: async () => f }; });
      }
      const grande = piezas.find(p => p.tam > PARTE_MAX_BYTES);
      if (grande) throw new Error(`${grande.nombre} pesa ${mb(grande.tam)}; el máximo por fichero es ${PARTE_MAX_BYTES / 1048576} MB`);
      empezado = true;
      for (const [i, p] of piezas.entries()) {
        pon({ txt: `Subiendo ${i + 1}/${piezas.length}: ${p.nombre} (${mb(p.tam)})` });
        const blob = await p.datos();
        let r;
        try {
          r = await fetch(url(`parte=fichero&tipo=${p.tipo}&nombre=${encodeURIComponent(p.nombre)}${p.n ? `&n=${p.n}` : ''}`),
            { method: 'POST', headers: { ...cab, 'Content-Type': 'application/octet-stream' }, body: blob });
        } catch (e) { throw new Error(`${p.nombre} (${mb(blob.size)}): se cortó la conexión (${e.message})`); }
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `${p.nombre} (${mb(blob.size)}): HTTP ${r.status}`);
      }
      pon({ txt: 'Cerrando…' });
      const r = await fetch(url('parte=fin'), { method: 'POST', headers: cab });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `al cerrar: HTTP ${r.status}`);
      mantener();
      guarda([d.item], 3600);
      pon(null);
      avisa(`${it.catno}: ${d.item.tracks.length} pista${d.item.tracks.length === 1 ? '' : 's'} subida${d.item.tracks.length === 1 ? '' : 's'}`);
    } catch (e) {
      const msg = `No se pudo subir el audio de ${it.catno}: ${e.message}`;
      setErr(msg);
      pon({ error: msg });
      // Lo que llego a subirse de este intento, fuera; el audio de antes sigue.
      if (empezado) fetch(url('parte=cancelar'), { method: 'POST', headers: cab }).catch(() => {});
    } finally { setSubiendo(''); }
  };

  const visibles = (lista?.claves || []).map(c => cache.get(c)).filter(Boolean);
  const conAudio = visibles.filter(it => it.tracks?.length);
  const pistasVisibles = conAudio.reduce((n, it) => n + it.tracks.length, 0);
  const todoVisibleEnCola = conAudio.length > 0 && conAudio.every(todoEnCola);
  const btn = { background: 'none', border: `1px solid ${S.border}`, color: S.muted, cursor: 'pointer', fontSize: 8, padding: '2px 7px', borderRadius: 2, fontFamily: 'inherit', flexShrink: 0, whiteSpace: 'nowrap' };
  const btnOn = { ...btn, background: S.accent, color: '#080808', borderColor: S.accent, fontWeight: 700 };

  return (
    <details style={{ marginBottom: 14, border: `1px solid ${S.border}`, borderRadius: 4, background: S.bg }} open={abierta} onToggle={e => setAbierta(e.currentTarget.open)}>
      <summary style={{ cursor: 'pointer', padding: '8px 14px', fontSize: 9, color: S.muted, letterSpacing: 1.5, textTransform: 'uppercase', fontWeight: 700 }}>
        🎧 Bandeja de escucha {counts ? `· ${counts.por_decidir} por decidir` : ''}
      </summary>
      <div style={{ padding: cola.length ? '0 14px 76px' : '0 14px 14px' }}>
        <audio ref={audioRef} preload="metadata"
          onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
          onPlaying={() => { reintentoRef.current = ''; }}
          onTimeUpdate={e => { ultimoTRef.current = e.currentTarget.currentTime; setTiempo({ t: e.currentTarget.currentTime, d: e.currentTarget.duration || 0 }); }}
          onEnded={siguiente} onError={onError} />
        {err && <div style={{ marginBottom: 10, padding: 8, background: '#1a0000', border: `1px solid ${S.danger}44`, borderRadius: 2, fontSize: 10, color: S.danger }}>{err}</div>}
        {aviso && <div onClick={() => setAviso('')} style={{ marginBottom: 10, padding: 8, border: '1px solid #ff880055', borderRadius: 2, fontSize: 10, color: '#ff8800', cursor: 'pointer' }}>{aviso} <span style={{ color: S.muted }}>(cerrar)</span></div>}

        {lista === null && !pideSecreto && secret ? (
          <div style={{ fontSize: 10, color: S.muted }}>
            {cargando ? 'Cargando la bandeja…' : <button onClick={() => cargarVista(vista)} style={{ background: 'none', border: `1px solid ${S.border}`, color: S.muted, cursor: 'pointer', fontSize: 9, padding: '3px 10px', borderRadius: 2, fontFamily: 'inherit' }}>↻ reintentar</button>}
          </div>
        ) : lista === null ? (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input type="password" value={secret} onChange={e => setSecret(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') cargarVista(vista).then(ok => ok && setAbierta(true)); }}
              placeholder="BOOTSTRAP_AUTH_SECRET"
              style={{ flex: '1 1 260px', background: S.surf, border: `1px solid ${S.border}`, color: S.text, borderRadius: 2, padding: '6px 10px', fontSize: 11, fontFamily: 'monospace', outline: 'none' }} />
            <button onClick={() => cargarVista(vista).then(ok => ok && setAbierta(true))} disabled={cargando} style={{ background: S.accent, border: 'none', color: '#080808', cursor: 'pointer', fontSize: 9, padding: '6px 16px', borderRadius: 2, letterSpacing: 1, textTransform: 'uppercase', fontFamily: 'inherit', fontWeight: 700 }}>
              {cargando ? 'Cargando…' : 'Cargar'}
            </button>
          </div>
        ) : (<>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
            {LISTEN_VISTAS.map(([k, label]) => (
              <button key={k} onClick={() => cambiaVista(k)} style={vista === k ? btnOn : btn}>{label} ({counts?.[k] ?? 0})</button>
            ))}
            <span style={{ flex: 1 }} />
            {vista === 'elegidos' && onCargar && (counts?.elegidos || 0) > 0 && (
              <button onClick={cargarElegidos} disabled={cargandoPre} title="Mete los elegidos en el manifest de abajo. Lo que ya está en la tienda no entra."
                style={{ ...btn, background: S.accent, color: '#080808', borderColor: S.accent, fontWeight: 700 }}>
                {cargandoPre ? 'Cargando…' : `Cargar elegidos al Pre-order (${counts.elegidos})`}
              </button>
            )}
            {conAudio.length > 0 && (todoVisibleEnCola
              ? <span style={{ ...btn, color: S.accent, borderColor: `${S.accent}55`, cursor: 'default' }}>✓ {todoAnadido?.vista === vista ? todoAnadido.n : pistasVisibles} en cola</span>
              : <button onClick={() => setTodoAnadido({ vista, n: aCola(conAudio) })} style={btn}>+ todo a la cola ({pistasVisibles} pistas)</button>)}
            <button onClick={() => cargarVista(vista)} disabled={cargando} style={btn}>{cargando ? '…' : '↻ recargar'}</button>
            <button onClick={repasarSubwax} disabled={repasando} style={btn}
              title="Vuelve a leer los correos de Subwax de los últimos 14 días. Lo que ya está en la bandeja, rechazado o en la tienda no se toca: solo entra lo que faltó.">
              {repasando ? 'Repasando…' : '↻ repasar Subwax (14 días)'}</button>
          </div>
          {promote?.pruebas && <div style={{ marginBottom: 10, padding: '6px 10px', border: '1px solid #ff880077', background: '#1a1000', borderRadius: 2, fontSize: 10, color: '#ff8800', fontWeight: 700 }}>
            CSV de pruebas: "List pre-orders" copia el audio a {promote.audio} y {promote.covers}. No importes ese CSV en Shopify.
          </div>}
          <div style={{ fontSize: 9, color: S.muted, marginBottom: 10 }}>
            Ingesta <b style={{ color: modo === 'live' ? S.accent : '#ff8800' }}>{modo === 'live' ? 'encendida' : `apagada${modo ? ` (${modo})` : ''}`}</b>
            {lastRun && <> · última pasada {String(lastRun.finished_at || '').slice(0, 16).replace('T', ' ')} UTC, {lastRun.nuevos ?? 0} nuevos</>}
            {/* Lo que la ingesta no abre por el asunto (pedidos, listas masivas, digests de TV): si se queda algo fuera, se ve aqui. */}
            {lastRun?.descartados_asunto?.length > 0 && <details style={{ marginTop: 4 }}>
              <summary style={{ cursor: 'pointer' }}>{lastRun.descartados_asunto.length} correos sin abrir por el asunto</summary>
              {lastRun.descartados_asunto.map(d => <div key={d} style={{ paddingLeft: 10 }}>{d.replace(/\.html \(/, ' (')}</div>)}
            </details>}
          </div>
          {vista === 'para_pedir' && (() => {
            const grupos = {};
            for (const x of visibles) if (x.decision === 'pedir') (grupos[x.distribuidor] ||= []).push(x);
            return Object.keys(grupos).length > 0 && <div style={{ marginBottom: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              {Object.entries(grupos).map(([dist, its]) => {
                const uds = its.reduce((s, x) => s + (x.cantidad || 2), 0);
                const total = its.reduce((s, x) => s + (x.dealerPrice || 0) * (x.cantidad || 2), 0);
                return <div key={dist} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '6px 10px', border: `1px solid ${S.border}`, borderRadius: 2, fontSize: 10 }}>
                  <b style={{ color: S.text }}>{dist}</b>
                  <span style={{ color: S.muted }}>{its.length} discos por pedir · {uds} uds · <b style={{ color: S.text }}>{coma(total)} €</b> coste dealer{lista?.cursor ? ' (de lo cargado)' : ''}</span>
                  <span style={{ flex: 1 }} />
                  <button disabled={!!pidiendo} onClick={() => copiarPedido(dist)} title="Copia la lista (catno, disco, unidades, coste, ficha) para el carrito o el correo" style={btn}>{pidiendo === dist ? '…' : 'Copiar pedido'}</button>
                  <button disabled={!!pidiendo} onClick={() => marcarPedido(dist)} title="Los pasa a pedidos; llegan a la tienda con la factura" style={{ ...btn, color: S.accent, borderColor: `${S.accent}55` }}>Marcar pedido</button>
                </div>;
              })}
            </div>;
          })()}
          {!visibles.length && <div style={{ fontSize: 10, color: S.muted, padding: '10px 0' }}>{cargando ? 'Cargando…' : 'Nada en esta vista.'}</div>}

          {visibles.map(it => {
            const est = LISTEN_ESTADO[it.estado] || LISTEN_ESTADO.error;
            const sonando = actual?.clave === it.clave;
            return (
              <div key={it.clave} style={{ display: 'flex', gap: 10, padding: '10px 0', borderTop: `1px solid ${S.border}` }}>
                <div style={{ width: 56, height: 56, flexShrink: 0, background: S.surf, borderRadius: 2, overflow: 'hidden' }}>
                  {it.cover?.url && <img src={it.cover.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 9, color: S.accent, fontFamily: 'monospace' }}>{it.catno}</span>
                    <span style={{ fontSize: 11, color: S.text, fontWeight: 700 }}>{it.artist} — {it.title}</span>
                    <span style={{ fontSize: 8, color: est.col, border: `1px solid ${est.col}66`, borderRadius: 2, padding: '0 5px', textTransform: 'uppercase', letterSpacing: 1 }}>{est.txt}</span>
                    {it.preorder === false && <span title="Ya se envía (New this week, New last week o Back in Stock): no es un pre-order" style={{ fontSize: 8, color: '#5ad1ff', border: '1px solid #5ad1ff66', borderRadius: 2, padding: '0 5px', textTransform: 'uppercase', letterSpacing: 1 }}>disponible ya</span>}
                    {it.audio_limpiado_at && <span style={{ fontSize: 8, color: S.muted }}>audio borrado el {fechaCorta(it.audio_limpiado_at)}</span>}
                    {motivoCarga[it.clave] && it.decision === 'preorder' && <span title="Resultado del último Cargar elegidos. Add stock no se toca desde aquí." style={{ fontSize: 8, color: motivoCarga[it.clave].col, border: `1px solid ${motivoCarga[it.clave].col}66`, borderRadius: 2, padding: '0 5px' }}>{motivoCarga[it.clave].txt}</span>}
                  </div>
                  <div style={{ fontSize: 9, color: S.muted, marginTop: 2 }}>
                    {[it.label, it.format, it.release ? `sale ${fechaCorta(it.release)}` : '',
                      it.dealerPrice == null ? '' : it.gbp != null
                        ? `£${coma(it.gbp)} × ${String(it.fx ?? RD_GBP_EUR).replace('.', ',')} = ${coma(it.dealerPrice)} € coste dealer`
                        : `${coma(it.dealerPrice)} € coste dealer`,
                      it.distribuidor].filter(Boolean).join(' · ')}
                  </div>
                  {it.estado !== 'listo' && <div style={{ fontSize: 9, color: est.col, marginTop: 3 }}>
                    {it.detalle || est.ayuda || ''}{it.zip_link && <> · <a href={it.zip_link} target="_blank" rel="noreferrer" style={{ color: est.col }}>bajar el ZIP ↗</a></>}
                  </div>}
                  {!it.tracks?.length && it.resumen && <div title={it.resumen} style={{ fontSize: 9, color: S.muted, marginTop: 3, lineHeight: 1.4, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{it.resumen}</div>}
                  {!it.tracks?.length && it.decision !== 'cargado' && (
                    <label title="Si consigues el audio por otra vía: un ZIP o los MP3. Se guarda en la bandeja como un promopack." style={{ ...btn, display: 'inline-block', marginTop: 6, color: '#ff8800', borderColor: '#ff880066', cursor: subiendo === it.clave ? 'default' : 'pointer' }}>
                      {subiendo === it.clave ? 'Subiendo…' : '⬆ Descarga manual: subir audio (ZIP o MP3)'}
                      <input type="file" accept=".zip,.mp3,audio/mpeg,application/zip" multiple disabled={subiendo === it.clave} style={{ display: 'none' }}
                        onChange={e => { subirAudio(it, e.target.files); e.target.value = ''; }} />
                    </label>
                  )}
                  {subida[it.clave] && <div style={{ fontSize: 9, marginTop: 3, lineHeight: 1.4, color: subida[it.clave].error ? S.danger : '#ff8800' }}>
                    {subida[it.clave].error || subida[it.clave].txt}</div>}
                  {it.estado === 'listo' && it.detalle && <div style={{ fontSize: 8, color: S.muted, marginTop: 2 }}>{it.detalle}</div>}
                  {it.tracks?.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 6 }}>
                    {it.tracks.map((t, idx) => {
                      const esta = sonando && actual.idx === idx;
                      return <button key={idx} onClick={() => escuchar(it, idx)} title={t.name}
                        style={{ ...btn, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', color: esta ? '#080808' : S.text, background: esta ? S.accent : 'none' }}>
                        {esta && playing ? '♪ ' : '▶ '}{t.name}</button>;
                    })}
                    {todoEnCola(it)
                      ? <span style={{ ...btn, color: S.accent, borderColor: `${S.accent}55`, cursor: 'default' }}>✓ en cola</span>
                      : <button onClick={() => aCola([it])} style={btn}>+ cola</button>}
                  </div>}
                  <div style={{ display: 'flex', gap: 4, marginTop: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    {it.decision === 'preorder' && <span style={{ fontSize: 8, color: S.accent, fontWeight: 700 }}>✓ ELEGIDO PARA PRE-ORDER</span>}
                    {it.decision === 'pedir' && <span style={{ fontSize: 8, color: '#5ad1ff', fontWeight: 700, display: 'inline-flex', gap: 4, alignItems: 'center' }}>PARA PEDIR ·
                      <input type="number" min="1" max="99" defaultValue={it.cantidad || 2} key={`${it.clave}-${it.cantidad || 2}`} disabled={busy === it.clave}
                        onBlur={e => { const n = parseInt(e.target.value, 10); if (n >= 1 && n <= 99 && n !== (it.cantidad || 2)) decidir(it, 'pedir', undefined, { cantidad: n }); else e.target.value = it.cantidad || 2; }}
                        onKeyDown={e => { if (e.key === 'Enter') e.target.blur(); }}
                        style={{ width: 38, background: S.bg, border: `1px solid ${S.border}`, color: S.text, borderRadius: 2, fontSize: 9, padding: '0 3px' }} /> uds</span>}
                    {it.decision === 'pedido' && <span title="Entra en la tienda con la factura del distribuidor: su importer copia el audio de la bandeja" style={{ fontSize: 8, color: '#5ad1ff', fontWeight: 700 }}>PEDIDO EL {fechaCorta(it.pedido_at || it.decided_at)} · {it.cantidad || 2} uds</span>}
                    {it.decision === 'cargado' && (it.en_tienda_como
                      ? <span title="No se copió nada: ya estaba en la tienda. Deshacer lo devuelve a Elegidos." style={{ fontSize: 8, color: '#ff8800', fontWeight: 700 }}>CARGADO EL {fechaCorta(it.cargado_at)} · ya en tienda como {it.en_tienda_como}</span>
                      : <span title="Audio y portada copiados al producto por List pre-orders; la copia de la bandeja se borra a los 7 días" style={{ fontSize: 8, color: S.accent, fontWeight: 700 }}>✓ CARGADO EL {fechaCorta(it.cargado_at)}{it.handle ? ` · ${it.handle}` : ''}</span>)}
                    {it.decision === 'pendiente' && <span title="El audio se borra a los 30 días de entrar en la bandeja" style={{ fontSize: 8, color: '#ff8800' }}>pendiente desde {fechaCorta(it.decided_at)}</span>}
                    {it.decision === 'rechazado' && <span style={{ fontSize: 8, color: S.danger }}>{it.rechazo === 'definitivo' ? 'Nunca' : `No, por ahora (${DIAS_RECHAZO_TEMPORAL} días)`} · {fechaCorta(it.decided_at)}</span>}
                    {it.decision === 'cargado' ? (
                      <button disabled={busy === it.clave} onClick={() => decidir(it, it.cargado_desde || (it.preorder === false ? 'pedido' : 'preorder'))} title={it.preorder === false ? 'Vuelve a Para pedir; lo ya copiado al producto se queda' : 'Vuelve a Elegidos; lo ya copiado al producto se queda'} style={btn}>deshacer carga</button>
                    ) : rechazando === it.clave ? (<>
                      <button disabled={busy === it.clave} onClick={() => decidir(it, 'rechazado', 'temporal')} title={`Oculto ${DIAS_RECHAZO_TEMPORAL} días; luego vuelve marcado`} style={btn}>No, por ahora</button>
                      <button disabled={busy === it.clave} onClick={() => decidir(it, 'rechazado', 'definitivo')} title="No vuelve a salir (se puede recuperar)" style={{ ...btn, color: S.danger, borderColor: `${S.danger}55` }}>Nunca</button>
                      <button onClick={() => setRechazando('')} style={btn}>cancelar</button>
                    </>) : (<>
                      {it.preorder === false
                        ? (it.decision !== 'pedir' && it.decision !== 'pedido' && <button disabled={busy === it.clave} onClick={() => decidir(it, 'pedir')} title="Ya se envía: a la lista Para pedir (2 uds por defecto)" style={{ ...btn, color: '#5ad1ff', borderColor: '#5ad1ff55' }}>Pedir</button>)
                        : (it.decision !== 'preorder' && <button disabled={busy === it.clave} onClick={() => decidir(it, 'preorder')} style={{ ...btn, color: S.accent, borderColor: `${S.accent}55` }}>Pre-order</button>)}
                      {it.decision === 'pedido' && <button disabled={busy === it.clave} onClick={() => decidir(it, 'pedir')} title="Vuelve a por pedir (si al final no se pidió)" style={btn}>no pedido</button>}
                      {it.decision !== 'pendiente' && it.decision !== 'rechazado' && <button disabled={busy === it.clave} onClick={() => decidir(it, 'pendiente')} title="Se queda en la bandeja; el audio se borra a los 30 días de entrar" style={btn}>Pendiente</button>}
                      {it.decision !== 'rechazado' && <button disabled={busy === it.clave} onClick={() => setRechazando(it.clave)} style={{ ...btn, color: S.danger, borderColor: `${S.danger}55` }}>Rechazar</button>}
                      {it.decision && <button disabled={busy === it.clave} onClick={() => decidir(it, null)} style={btn}>deshacer</button>}
                    </>)}
                  </div>
                </div>
              </div>
            );
          })}

          {lista.cursor && (
            <button onClick={() => cargarVista(vista, true)} disabled={cargando} style={{ ...btn, display: 'block', margin: '10px auto 0', fontSize: 9, padding: '5px 14px' }}>
              {cargando ? 'Cargando…' : `Cargar ${Math.min(LISTEN_PAGINA, lista.count - visibles.length)} más (quedan ${lista.count - visibles.length})`}
            </button>
          )}

          {cola.length > 0 && (
            <div style={{ position: 'fixed', left: '50%', transform: 'translateX(-50%)', bottom: 12, width: 'min(900px, calc(100vw - 32px))', zIndex: 50 }}>
              {toast && <div style={{ marginBottom: 6, padding: '5px 10px', background: S.accent, color: '#080808', fontSize: 10, fontWeight: 700, borderRadius: 3, width: 'fit-content' }}>{toast}</div>}
              {verCola && (
                <div style={{ marginBottom: 6, maxHeight: 260, overflowY: 'auto', background: S.surf, border: `1px solid ${S.border}`, borderRadius: 4, padding: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontSize: 9, color: S.muted, letterSpacing: 1, textTransform: 'uppercase', flex: 1 }}>Cola · {cola.length} pistas</span>
                    <button onClick={vaciarCola} style={{ ...btn, color: S.danger, borderColor: `${S.danger}55` }}>vaciar cola</button>
                  </div>
                  {cola.map((c, i) => {
                    const it = porClave.get(c.clave);
                    const t = it?.tracks?.[c.idx];
                    return (
                      <div key={`${c.clave}:${c.idx}`} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '3px 0', borderTop: i ? `1px solid ${S.border}` : 'none' }}>
                        <span style={{ fontSize: 9, color: i === pos ? S.accent : S.muted, width: 18, textAlign: 'right' }}>{i === pos ? '♪' : i + 1}</span>
                        <button onClick={() => irA(i)} style={{ flex: 1, minWidth: 0, background: 'none', border: 'none', textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit', fontSize: 10, color: i === pos ? S.accent : S.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', padding: 0 }}>
                          <span style={{ fontFamily: 'monospace' }}>{it?.catno || c.clave}</span> · {t?.name || `pista ${c.idx + 1}`}
                        </button>
                        <button onClick={() => quitarDeCola(i)} title="Quitar de la cola" style={btn}>✕</button>
                      </div>
                    );
                  })}
                </div>
              )}
              <div style={{ padding: '8px 10px', background: S.surf, border: `1px solid ${S.border}`, borderRadius: 4, display: 'flex', alignItems: 'center', gap: 10 }}>
                {actualItem?.cover?.url && <img src={actualItem.cover.url} alt="" style={{ width: 36, height: 36, objectFit: 'cover', borderRadius: 2 }} />}
                <button onClick={() => irA(pos - 1)} disabled={pos <= 0} style={btn}>⏮</button>
                <button onClick={toggle} style={{ width: 30, height: 30, borderRadius: '50%', background: S.accent, border: 'none', cursor: 'pointer', fontSize: 11, color: '#080808' }}>{playing ? '⏸' : '▶'}</button>
                <button onClick={siguiente} disabled={pos >= cola.length - 1} style={btn}>⏭</button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 10, color: S.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {actualTrack
                      ? <><span style={{ color: S.accent, fontFamily: 'monospace' }}>{actualItem.catno}</span> · {actualTrack.name}</>
                      : <span style={{ color: S.muted }}>Cola lista — dale a ▶</span>}
                  </div>
                  <div onClick={buscar} style={{ height: 6, background: S.border, borderRadius: 3, marginTop: 4, cursor: 'pointer', overflow: 'hidden' }}>
                    <div style={{ width: `${actualTrack && tiempo.d ? (tiempo.t / tiempo.d) * 100 : 0}%`, height: '100%', background: S.accent }} />
                  </div>
                </div>
                <span style={{ fontSize: 9, color: S.muted, whiteSpace: 'nowrap' }}>{actualTrack ? `${mmss(tiempo.t)} / ${mmss(tiempo.d)}` : ''}</span>
                <button onClick={() => setVerCola(v => !v)} title="Ver la cola" style={{ ...btn, fontSize: 10, color: verCola ? '#080808' : S.text, background: verCola ? S.accent : 'none' }}>☰ {cola.length}</button>
              </div>
            </div>
          )}
        </>)}
      </div>
    </details>
  );
}

function PreorderImporter() {
  const [manifest, setManifest]     = useState([]);   // [{catno, artist, title, label, genre, release, dealerPrice, tracks, format, coverUrl, zipUrl, source}]
  const [manifestName, setManifestName] = useState(null);
  const [zipFiles, setZipFiles]     = useState([]);
  const [edits, setEdits]           = useState({});   // catno -> {artist?, title?} operator overrides
  const [status, setStatus]         = useState('idle');// idle | processing | review
  const [progress, setProgress]     = useState({ done:0, total:0, current:'' });
  const [results, setResults]       = useState([]);
  const [excluded, setExcluded]     = useState({}); // catno -> true: dropped from CSV export
  const [liveHandles, setLiveHandles] = useState(null); // Set of lowercased live handles+SKUs (null = not yet fetched)
  const [error, setError]           = useState('');
  const [margin, setMargin]         = useState(60);
  const [ignoredKeys, setIgnoredKeys] = useState([]);  // manifest fields normalizeRow dropped
  const [rdText, setRdText]         = useState('');    // pasted Rubadub email(s)
  const [rdFx, setRdFx]             = useState(RD_GBP_EUR);  // GBP→EUR, applied in the parser (misma constante que la bandeja)
  const [rdDate, setRdDate]         = useState(() => new Date().toISOString().slice(0,10));
  const [rdPreview, setRdPreview]   = useState(null);  // parsed rows awaiting confirmation
  const [rdError, setRdError]       = useState('');
  const [rdPasteNote, setRdPasteNote] = useState('');  // set when a paste carried no text/html
  const [rdChecked, setRdChecked]   = useState({});    // catno -> included in the add
  // Archivo de emails servido por el worker. El secreto se pega una vez y vive
  // solo aqui — nunca se empaqueta en el bundle, que es publico. Mismo criterio
  // que DiscogsReviewPanel.
  const [mailSecret, setMailSecret] = useMailSecret();
  const [mailIdx, setMailIdx]       = useState(null);  // null = sin cargar
  const [mailState, setMailState]   = useState(loadMailState);
  const [mailBusy, setMailBusy]     = useState('');
  const [mailError, setMailError]   = useState('');
  const [mailShowDone, setMailShowDone] = useState(false);
  const [mailRows, setMailRows]     = useState(null);  // vista unica de releases
  const [mailPick, setMailPick]     = useState({});    // rdKey(catno) -> elegido
  const [mailRechazos, setMailRechazos] = useState(() => new Map()); // rdKey(catno) -> rechazo guardado en el worker
  const [mailRechazando, setMailRechazando] = useState('');  // rdKey en vuelo, para no pulsar dos veces
  const [mailProgress, setMailProgress] = useState({ done:0, total:0 });
  // Carpeta local de promopacks (Assets/). El handle sobrevive a la recarga.
  const [zipDir, setZipDir]         = useState(null);   // {idx:Map, vistos:number}
  const [zipDirName, setZipDirName] = useState('');
  const [zipDirBusy, setZipDirBusy] = useState(false);
  const [mailLinking, setMailLinking] = useState(null);  // {done,total} al resolver enlaces bajo demanda
  const [downloading, setDownloading] = useState(false);
  const [ultimaCarga, setUltimaCarga] = useState(null);  // {items:[{clave, cargado_at, handle}]}: para la bandeja
  const [downloadDone, setDownloadDone] = useState(false);   // true after a full download-all run completes
  const [downloadProgress, setDownloadProgress] = useState(0); // n of total fired, for live button label
  const [downloadStats, setDownloadStats] = useState({ ok: 0, missing: 0, failed: 0 }); // download-all outcome breakdown
  const manifestRef = useRef(null);
  const zipRef = useRef(null);

  // ── manifest parsing ────────────────────────────────────────
  // Genre mapping mirrors DBHImporter.mapGenre but keeps non-house genres
  // (e.g. "Techno - Dub") intact rather than forcing them into a house bucket.
  // Maps ONE genre token to a normalized value.
  function mapOneGenre(genreStr) {
    const g = (genreStr || '').toLowerCase();
    if (g.includes('deep house') || g.includes('deep')) return 'Deep House';
    if (g.includes('tech house')) return 'Tech House';
    if (g.includes('afro')) return 'Afro House';
    if (g.includes('chicago')) return 'Chicago House';
    if (g.includes('soulful')) return 'Soulful House';
    if (g.includes('acid')) return 'Acid House';
    if (g.includes('detroit')) return 'Detroit House';
    if (g.includes('disco')) return 'Disco House';
    if (g.includes('house')) return 'House';
    // Non-house: title-case the raw value ("Techno - Dub" → "Techno - Dub").
    return genreStr ? genreStr.replace(/\b\w/g, c => c.toUpperCase()) : '';
  }
  // W&S may carry multiple genres ("House, Techno"). Map EACH independently so
  // both survive as separate tags; dedupe and rejoin comma-separated.
  function mapGenrePreorder(genreStr) {
    if (!genreStr) return '';
    const mapped = String(genreStr).split(',')
      .map(s => mapOneGenre(s.trim()))
      .filter(Boolean);
    return [...new Set(mapped)].join(', ');
  }

  // Light title-casing for messy feed values ("various artist" → "Various
  // Artists", "houseworx" → "Houseworx"). Operator can override in the
  // reconciliation view; we never block on cosmetics.
  function titleCaseSoft(s) {
    if (!s) return '';
    // Normalize "various artist(s)" → "Various Artists" regardless of case.
    if (/^various\s+artist(s)?$/i.test(s.trim())) return 'Various Artists';
    // Leave strings that already contain an uppercase letter alone (likely
    // already correct, e.g. "M.S.", "Raw House EP").
    if (/[A-Z]/.test(s)) return s;
    return s.replace(/\b\w/g, c => c.toUpperCase());
  }

  // Is this release a Various-Artists compilation? VA cat-nos end in _va/-va,
  // or the artist field is some flavour of "various artist(s)".
  function isVA(m) {
    return /[-_]va$/i.test(String(m.catno || '').trim()) ||
           /^various\s+artist/i.test(String(m.artist || '').trim());
  }

  // VA titles from the DBH feed are junk ("va_10", "VA_10"). Derive a real
  // title from the cat-no instead: strip the trailing _va, swap separators for
  // spaces, uppercase the series token. "stardub_10_va" → "STARDUB 10".
  // Non-VA releases keep their real title (title-cased softly).
  function deriveTitle(m) {
    const raw = String(m.title || '').trim();
    if (!isVA(m)) return titleCaseSoft(raw);
    // If the manifest title is itself a junk "va_NN" style value, rebuild it.
    if (!raw || /^va[\s_-]*\d*$/i.test(raw)) {
      const base = String(m.catno || '').trim().replace(/[-_]va$/i, '');
      const derived = base.replace(/[_-]+/g, ' ').trim().toUpperCase();
      return derived || 'Various';
    }
    return titleCaseSoft(raw);
  }

  function deriveArtist(m) {
    if (isVA(m)) return 'Various Artists';
    return titleCaseSoft(String(m.artist || '').trim());
  }

  function catnoFromZip(name) {
    return name.replace(/\.zip$/i,'').replace(/\s*\(\d+\)\s*$/,'').trim().toUpperCase();
  }

  function parseManifestCsv(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    // Standard comma-delimited CSV with quoted fields (matches build_manifest output).
    const rows = []; let cur = [], field = '', inQ = false, i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"' && text[i+1] === '"') { field += '"'; i += 2; continue; }
        if (ch === '"') { inQ = false; i++; continue; }
        field += ch; i++; continue;
      }
      if (ch === '"') { inQ = true; i++; continue; }
      if (ch === ',') { cur.push(field); field = ''; i++; continue; }
      if (ch === '\r') { i++; continue; }
      if (ch === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; i++; continue; }
      field += ch; i++;
    }
    if (field || cur.length) { cur.push(field); rows.push(cur); }
    if (rows.length < 2) return [];
    const headers = rows[0].map(h => h.trim());
    return rows.slice(1).map(vals => {
      const obj = {};
      headers.forEach((h, idx) => obj[h] = (vals[idx] || '').trim());
      return obj;
    }).filter(r => r.catno);
  }

  // The canonical manifest shape. Anything outside this list is DROPPED — a
  // manifest written to a different field naming ends up silently priced at the
  // €9.99 floor with no date and no ZIP, which is indistinguishable from a bad
  // feed. loadManifest reports whatever it had to ignore.
  const MANIFEST_KEYS = ['catno','artist','title','label','genre','release',
                         'dealerPrice','tracks','format','coverUrl','zipUrl',
                         'source','forthcoming'];

  // Normalize a parsed row (from CSV or JSON) into the canonical manifest shape.
  function normalizeRow(r) {
    const dp = r.dealerPrice;
    return {
      catno: String(r.catno || '').trim(),
      artist: String(r.artist || '').trim(),
      title: String(r.title || '').trim(),
      label: String(r.label || '').trim(),
      genre: String(r.genre || '').trim(),
      release: String(r.release || '').trim(),
      dealerPrice: dp === '' || dp == null ? null : Number(dp),
      tracks: r.tracks === '' || r.tracks == null ? null : Number(r.tracks),
      format: String(r.format || '').trim(),
      coverUrl: String(r.coverUrl || '').trim(),
      zipUrl: String(r.zipUrl || '').trim(),
      source: String(r.source || 'dbh').trim(),
      // Optional. Absent → true, so every existing manifest keeps behaving
      // exactly as before; only a row that says forthcoming:false loses the tag.
      forthcoming: r.forthcoming === false || r.forthcoming === 'false' ? false : true,
    };
  }

  // Keys present in the file that normalizeRow would throw away, for the UI.
  function unknownManifestKeys(rows) {
    const seen = new Set();
    for (const r of rows.slice(0, 50)) {
      if (!r || typeof r !== 'object') continue;
      for (const k of Object.keys(r)) {
        if (!MANIFEST_KEYS.includes(k) && !k.startsWith('_')) seen.add(k);
      }
    }
    return [...seen];
  }

  const loadManifest = (file) => {
    const rd = new FileReader();
    rd.onload = () => {
      try {
        let rows;
        const txt = rd.result;
        const isJson = /\.json$/i.test(file.name) || /^\s*[[{]/.test(txt);
        if (isJson) {
          const parsed = JSON.parse(txt);
          rows = Array.isArray(parsed) ? parsed : (parsed.releases || parsed.items || []);
        } else {
          rows = parseManifestCsv(txt);
        }
        const norm = rows.map(normalizeRow).filter(r => r.catno);
        setManifest(norm);
        setManifestName(file.name);
        setIgnoredKeys(unknownManifestKeys(rows));
        setError('');
        setDownloadDone(false);     // new manifest → clear any prior "done" signal
        setDownloadProgress(0);
        setDownloadStats({ ok: 0, missing: 0, failed: 0 });
        // Fetch live catalogue handles/SKUs so the reconciliation view can
        // auto-exclude any pre-order whose cat-no already exists as a product.
        setLiveHandles(null);
        fetchLiveHandles()
          .then(setLiveHandles)
          .catch(() => setLiveHandles(new Set())); // on failure: no exclusions, never blocks the import
      } catch (e) {
        setError(`Manifest parse failed: ${e.message}`);
      }
    };
    rd.readAsText(file, 'UTF-8');
  };

  // Download every pre-sale ZIP the manifest references. Anchor-click per URL on
  // a 2.5s stagger (the proven mechanism — pop-up blockers kill window.open).
  const downloadAllZips = async () => {
    // Source-aware. Two distributor URL shapes need two mechanisms:
    //   • DBH  → https://.../release_zip/{id}  — no CORS headers, so we CANNOT
    //     fetch it from the browser. We proxy through our own Worker
    //     (?action=dbh-zip&id=...) which fetches server-side and re-streams
    //     WITH CORS, letting us await each blob to full completion.
    //   • W&S  → https://wordandsound.net/release/{id}-{catno}-.../assets — this
    //     is a session-authenticated direct ZIP download. A cross-origin fetch()
    //     would be blocked AND would not carry the W&S session cookies, so the
    //     real URL is opened as a normal navigation (same as by hand) — in ONE
    //     helper tab opened within the click, never in the admin's own tab: a
    //     W&S answer that is a page instead of a ZIP used to navigate the admin
    //     away and kill the run (2026-10-20, WHYT085). See below.
    const isLiveDl = (catno) => liveHandles ? liveHandles.has(rdKey(catno)) : false;
    const skipped = { live: 0, dropped: 0 };
    const rows = manifest
      .filter(m => {
        if (!m.zipUrl) return false;
        if (isLiveDl(m.catno)) { skipped.live++; return false; }
        if (excluded[m.catno])  { skipped.dropped++; return false; }
        return true;
      })
      .map(m => {
        const url = String(m.zipUrl).trim();
        const dbhId = url.match(/\/release_zip\/(\d+)/)?.[1];
        // Los hosts que el worker puede servir de proxy. Los demas —W&S— siguen
        // por anchor-click porque necesitan la sesion del navegador.
        const proxiable = /^https:\/\/((www\.)?dropbox\.com|dl\.dropboxusercontent\.com|triple-vision-assets\.ams3\.cdn\.digitaloceanspaces\.com|xcdn\.triplevision\.nl)\//i.test(url);
        return { url, catno: m.catno, dbhId, isDbh: !!dbhId, proxiable };
      });
    if (!rows.length) {
      const had = manifest.some(m => m.zipUrl);
      setError(had
        ? `Nothing new to download — every ZIP is already live or excluded (${skipped.live} live, ${skipped.dropped} dropped).`
        : 'No ZIP URLs in the manifest to download.');
      return;
    }
    // W&S en una pestaña AUXILIAR, nunca en la del admin (2026-10-20). Con el
    // anchor-click en la misma pestaña, si W&S contestaba una pagina en vez del
    // ZIP —reto de Cloudflare, login, un release sin assets como WHYT085— el
    // navegador abandonaba el admin y la descarga en curso moria. La auxiliar se
    // abre AQUI, antes de cualquier await, para que cuente como parte del clic y
    // el bloqueador de ventanas no la frene; despues solo se le cambia la URL.
    // Es navegacion normal, asi que lleva tu sesion de W&S. Desde aqui no se
    // puede leer que contesto (otro dominio): lo que no baje se ve alli.
    const hayWs = rows.some(r => !r.proxiable && !r.isDbh);
    let wsWin = null;
    if (hayWs) {
      wsWin = window.open('about:blank', 'houseonly-descargas-ws');
      if (wsWin) {
        try {
          wsWin.document.title = 'Descargas W&S — House Only';
          wsWin.document.body.innerHTML = '<p style="font:13px system-ui;padding:20px">Descargas de Word &amp; Sound en curso desde el admin. No cierres esta pestaña hasta que termine. Si alguna no baja, aquí verás la página que devolvió W&amp;S.</p>';
        } catch { /* ya era de otro dominio: da igual */ }
      } else {
        setError('El navegador bloqueó la pestaña de descargas de W&S: permite ventanas emergentes para este sitio y repite. Los de W&S no se han tocado.');
      }
    }
    setDownloadDone(false);
    setDownloadProgress(0);
    setDownloadStats({ ok: 0, missing: 0, failed: 0 });
    setDownloading(true);

    let ok = 0, missing = 0, failed = 0;

    for (let i = 0; i < rows.length; i++) {
      const { url, catno, dbhId, isDbh, proxiable } = rows[i];
      try {
        if (proxiable) {
          // Por el proxy del worker y guardando el blob. NUNCA con anchor-click
          // a la URL del distribuidor: Dropbox responde con un redirect y una
          // pagina intermedia, asi que el navegador ABANDONA el admin y se
          // lleva por delante la propia descarga que estaba corriendo.
          if (!mailSecret) {
            failed++;
            setError('Para bajar de Dropbox o Triple Vision hace falta el secreto: cárgalo en "Archivo de emails".');
            setDownloadStats({ ok, missing, failed });
            setDownloadProgress(i + 1);
            continue;
          }
          const got = await fetchZipViaProxy(mailSecret, url);
          if (!got.ok) {
            // caducado = el token st= de Dropbox dura horas; hay que recoger el
            // enlace fresco del email.
            failed++;
            setDownloadStats({ ok, missing, failed });
            setDownloadProgress(i + 1);
            continue;
          }
          const blob = got.blob;
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = blobUrl;
          a.download = `${(catno || 'promopack').replace(/[\/\\]/g, '_')}.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch (e) {} }, 4000);
          ok++;
          setDownloadStats({ ok, missing, failed });
          setDownloadProgress(i + 1);
          await new Promise(r => setTimeout(r, 300));
        } else if (isDbh) {
          // DBH: proxy through the Worker so we can await the full blob. If the
          // release has no ZIP yet the proxy returns JSON {ok:false,missing:true};
          // a real ZIP comes back as application/zip.
          const res = await fetchAdmin(`${WORKER_URL}?action=dbh-zip&id=${dbhId}`, {}, mailSecret);
          const ctype = res.headers.get('content-type') || '';
          if (!res.ok || ctype.includes('application/json')) {
            missing++;
            setDownloadStats({ ok, missing, failed });
            setDownloadProgress(i + 1);
            await new Promise(r => setTimeout(r, 200));
            continue;
          }
          const blob = await res.blob();      // waits for the FULL file
          const blobUrl = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = blobUrl;
          // Name by CAT-NO so the importer's catnoFromZip() can match the
          // dropped ZIP back to its manifest row. Sanitize path separators only.
          const safeCatno = (catno || `dbh_${dbhId}`).replace(/[\/\\]/g, '_');
          a.download = `${safeCatno}.zip`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch (e) {} }, 4000);
          ok++;
          setDownloadStats({ ok, missing, failed });
          setDownloadProgress(i + 1);
          await new Promise(r => setTimeout(r, 300)); // breather between DBH files
        } else {
          // W&S / any direct session-auth URL: anchor-click the real URL. We
          // can't set a.download to force a name (cross-origin downloads ignore
          // it for security) — the server's content-disposition decides the
          // filename, which for W&S already carries the cat-no. We let it open
          // in the same gesture; the browser saves the ZIP with W&S cookies.
          // En la pestaña auxiliar (ver arriba). Sin ella —bloqueada o cerrada
          // a medias— no se intenta en la del admin: se cuenta como fallido.
          if (!wsWin || wsWin.closed) {
            failed++;
            setDownloadStats({ ok, missing, failed });
            setDownloadProgress(i + 1);
            continue;
          }
          wsWin.location.href = url;
          ok++;
          setDownloadStats({ ok, missing, failed });
          setDownloadProgress(i + 1);
          // Longer stagger for direct downloads — each one is a separate browser
          // navigation/download; too fast and the browser drops some.
          await new Promise(r => setTimeout(r, 2500));
        }
      } catch (e) {
        // Network/proxy error for this one — count and continue, never abort.
        failed++;
        setDownloadStats({ ok, missing, failed });
        setDownloadProgress(i + 1);
      }
    }
    setDownloading(false);
    setDownloadDone(true);
  };

  // Resolver los enlaces que van detras del tracker de Mailchimp. POR TANDAS y
  // sin truncar: antes se cortaba en 60 URLs, y como cada email aporta hasta 12
  // trackers eso eran unos cinco discos — el resto se quedaba sin ZIP en
  // silencio, que es justo el sintoma que veia Eduardo en Triple Vision.
  const resolverTrackers = async (filas, onAvance) => {
    const out = new Map();
    const urls = [...new Set(filas.flatMap(r => r._trackers || []))];
    if (!urls.length) return out;
    const mapa = await resolveZipLinks(mailSecret, urls, (hechos, total) => {
      setMailProgress(x => x.total ? { ...x, fase: `resolviendo enlaces ${hechos}/${total}` } : x);
      if (onAvance) onAvance(hechos, total);
    });
    for (const row of filas) {
      const hit = (row._trackers || []).map(u => mapa.get(u))
        .find(x => x && (x.kind === 'dropbox' || x.kind === 'tvassets'));
      if (hit) out.set(rdKey(row.catno), hit.dest);
    }
    return out;
  };

  // ── Carpeta local de promopacks ─────────────────────────────
  const zipDirConnect = async (handleGuardado) => {
    if (!window.showDirectoryPicker && !handleGuardado) {
      setMailError('Tu navegador no permite leer carpetas. Hace falta Chrome o Edge; en otro caso arrastra los ZIP como siempre.');
      return;
    }
    setZipDirBusy(true); setMailError('');
    try {
      let h = handleGuardado;
      if (!h) {
        h = await window.showDirectoryPicker({ id: 'houseonly-assets', mode: 'read' });
        await idbSet(ZIPDIR_KEY, h);
      }
      // El permiso hay que reclamarlo en cada sesion aunque el handle persista:
      // Chrome no deja que una web lea tu disco en silencio, y me parece bien.
      const q = await h.queryPermission?.({ mode: 'read' });
      if (q !== 'granted') {
        const r = await h.requestPermission?.({ mode: 'read' });
        if (r !== 'granted') { setMailError('Sin permiso para leer la carpeta.'); setZipDirBusy(false); return; }
      }
      const res = await scanZipDir(h, () => {});
      setZipDir(res); setZipDirName(h.name);
    } catch (e) {
      if (e.name !== 'AbortError') setMailError('No pude leer la carpeta: ' + e.message);
    } finally { setZipDirBusy(false); }
  };

  // Reconectar sola al abrir, si ya se eligio carpeta alguna vez.
  useEffect(() => {
    let vivo = true;
    idbGet(ZIPDIR_KEY).then(async (h) => {
      if (!h || !vivo) return;
      const q = await h.queryPermission?.({ mode: 'read' });
      // Solo si el permiso SIGUE concedido: pedirlo sin que nadie haya pulsado
      // nada saldria como un dialogo surgido de la nada.
      if (q === 'granted') zipDirConnect(h);
      else setZipDirName(h.name + ' (pulsa para reconectar)');
    });
    return () => { vivo = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Archivo de emails (worker) ──────────────────────────────
  const mailLoad = async (sec) => {
    const s = sec ?? mailSecret;
    if (!s.trim()) { setMailError('Pega el BOOTSTRAP_AUTH_SECRET de producción.'); return; }
    setMailBusy('lista'); setMailError('');
    try {
      const emails = await mailFetchIndex(s);
      if (!emails.length) setMailError('El worker respondió bien pero no tiene ningún email guardado todavía.');
      setMailIdx(emails);
      setMailSecret(s);
    } catch (e) {
      setMailError(e.message);
      setMailIdx(null);
    }
    finally { setMailBusy(''); }
  };

  // Parsear TODO el archivo de una vez y montar una sola vista, como hacen los
  // demas importers. Nada de ir email por email: eso era pedirle al operador que
  // hiciera de bucle.
  //
  // Verde  = lo pediste (hay un Fwd/Re tuyo al distribuidor para ese release)
  // Gris   = ya esta en la tienda (lo dice fetchLiveHandles, no una suposicion)
  // Rojo   = ni pedido ni en tienda — lo eliges a mano si lo quieres
  // Parsear TODO el archivo y montar UNA vista, como los demas importers. Nada
  // de ir email por email: eso era pedirle al operador que hiciera de bucle.
  //
  //   verde  = lo pediste — sale de la señal de pedido de cada distribuidor
  //   gris   = ya esta en la tienda, lo dice fetchLiveHandles y no una suposicion
  //   rojo   = ni pedido ni en tienda; lo eliges a mano si lo quieres
  const mailParseAll = async () => {
    if (!mailIdx) return;
    setMailBusy('todos'); setMailError('');
    // El total se fija ANTES de empezar y cuenta las cuatro fases. Si solo se
    // cuenta el material, los primeros segundos —leer las señales de pedido— se
    // pasan en "0/0" y el boton parece colgado.
    const nSeñales = mailIdx.filter(e => ['WSORD','TVORD','DBHORD'].includes(e.prefix)).length
                   + mailIdx.filter(e => e.kind === 'pedido' && e.prefix === 'RD').length;
    const nMaterial = mailIdx.filter(e => e.kind === 'material' && ['RD','TV'].includes(e.prefix)).length;
    setMailProgress({ done: 0, total: nSeñales + nMaterial, fase: 'leyendo pedidos' });
    const paso = () => setMailProgress(x => ({ ...x, done: x.done + 1 }));
    const traer = (name) => mailFetchBody(mailSecret, name);

    // ── 1. Señal de pedido, una lectura por distribuidor ──────
    // Cada uno la deja en otro formato, pero todos producen lo mismo: por catno,
    // cuanto se pidio y a que precio. W&S y TV lo dicen por catno directamente;
    // Rubadub va por email y hay que casar el texto con el release.
    const pedidoPorCatno = new Map();   // rdKey(catno) -> {qty, dealerPrice, zipUrl, src}
    const anotar = (catno, d) => {
      const k = rdKey(catno);
      if (!k) return;
      const prev = pedidoPorCatno.get(k);
      // Si el mismo disco aparece en varios pedidos, manda el mas reciente pero
      // se conserva lo que el otro supiera (precio, enlace). Y se acumula DE
      // QUIEN vino cada uno: si el mismo disco esta pedido a dos distribuidores
      // llegara por duplicado, y eso hay que avisarlo antes de que pase.
      const srcs = new Set([...(prev?.srcs || []), d.src].filter(Boolean));
      // La fecha que cuenta para "pedido antiguo" es la del pedido MAS RECIENTE:
      // el indice va de nuevo a viejo y el spread dejaria la del mas viejo.
      const _fechaPedido = [prev?._fechaPedido, d._fecha].filter(Boolean).sort().pop() || '';
      pedidoPorCatno.set(k, { ...prev, ...Object.fromEntries(Object.entries(d).filter(([, v]) => v != null && v !== '')), srcs, _fechaPedido });
    };

    for (const e of mailIdx.filter(x => x.prefix === 'WSORD')) {
      const { items } = parseWsOrder(await traer(e.name));
      for (const it of items) anotar(it.catno, { ...it, src: 'ws', _fecha: e.date });
      paso();
    }
    for (const e of mailIdx.filter(x => x.prefix === 'TVORD')) {
      // Confirmacion de pedido reenviada o shelf list semanal: lo distingue el
      // cuerpo (parseTvOrderSignal), no el nombre.
      const { items } = parseTvOrderSignal(await traer(e.name));
      for (const it of items) anotar(it.catno, { ...it, src: 'tv', _fecha: e.date });
      paso();
    }
    // DBH: "Your Order has been received". Trae catno, artista, titulo y
    // cantidad, sin precio; la ficha completa (dealer, portada, ZIP, fecha) se
    // busca despues en sus anuncios archivados.
    const pedidosDbh = new Map();   // rdKey(catno) -> catno
    for (const e of mailIdx.filter(x => x.prefix === 'DBHORD')) {
      const { items } = parseDbhOrder(await traer(e.name));
      for (const it of items) {
        anotar(it.catno, { ...it, src: 'dbh', _fecha: e.date });
        if (rdKey(it.catno)) pedidosDbh.set(rdKey(it.catno), it.catno);
      }
      paso();
    }

    // ── 2. Material: los emails de anuncio que el parser entiende ──
    // W&S y DBH no tienen parser de anuncios; W&S no lo necesita porque su
    // confirmacion ya trae la ficha entera.
    const material = mailIdx.filter(e => e.kind === 'material' && (e.prefix === 'RD' || e.prefix === 'TV'));
    const rdPedidos = mailIdx.filter(e => e.kind === 'pedido' && e.prefix === 'RD');
    const señales = new Map();
    for (const p of rdPedidos) {
      const base = p.subject.replace(MAIL_ORDER, '');
      const casan = material.filter(m => m.prefix === 'RD' && (m.subject.startsWith(base) || base.startsWith(m.subject)));
      if (casan.length) {
        const sig = parseOrderSignal(await traer(p.name));
        for (const m of casan) señales.set(m.name, { ...sig, _fecha: p.date });
      }
      paso();
    }

    setMailProgress(x => ({ ...x, fase: 'parseando anuncios' }));
    const rank = (e) => (e.digest ? 0 : e.revision ? 1 : 2);
    const best = new Map();
    // Anuncios antes que digests, para que "el digest solo completa" no dependa
    // del orden del indice.
    const enOrden = [...material].sort((a, b) => Number(a.digest) - Number(b.digest));
    for (let i = 0; i < enOrden.length; i += 8) {
      const tanda = await Promise.all(enOrden.slice(i, i + 8).map(async (e) => {
        const html = await traer(e.name);
        paso();
        return { e, html };
      }));
      for (const b of tanda) {
        let rows = [];
        try { rows = parseDistributorEmail(b.html, { fx: rdFx, emailDate: parseLocalDate(b.e.date) || new Date() }); }
        catch { /* un email raro no puede tumbar la vista entera */ }
        for (const row of rows) {
          if (!row.catno) continue;
          const k = rdKey(row.catno);
          // Un digest solo completa lo que ya salio de otro email; no abre filas.
          // Desde que los digests en texto plano parsean (antes el \r los dejaba
          // en cero) traen ~3.000 bloques de catalogo que nadie ha pedido.
          if (b.e.digest && !best.has(k)) continue;
          const sig = señales.get(b.e.name);
          const pedidoRd = !!sig && orderMatchesRelease(sig.target, row);
          // Los enlaces "Download Zip" DE ESTE bloque (parseDistributorEmail).
          // Antes eran todos los trackers del email, y un email de varios discos
          // le daba a cada uno el primer Dropbox que resolviera — el de LOG88 a
          // LOG86, el de UNI10-002 a UNI10-001 y -003, que no tienen.
          const trackers = row._zipLinks || [];
          const cand = { ...row, _email: b.e.name, _emailDate: b.e.date, _rank: rank(b.e),
                         _ordered: pedidoRd, _qty: pedidoRd ? (sig.qty || null) : null, _trackers: trackers,
                         _fechaPedido: pedidoRd ? (sig._fecha || '') : '' };
          const prev = best.get(k);
          if (!prev || cand._rank > prev._rank || (cand._rank === prev._rank && (cand._emailDate || '') > (prev._emailDate || ''))) {
            // Una revision (ART-UPDATE…) gana por fecha pero suele venir sin
            // enlace: entonces se conserva el del anuncio al que corrige.
            best.set(k, { ...cand, _trackers: trackers.length ? trackers : (prev?._trackers || []),
                          _ordered: cand._ordered || prev?._ordered || false, _qty: cand._qty ?? prev?._qty ?? null,
                          _fechaPedido: [cand._fechaPedido, prev?._fechaPedido].filter(Boolean).sort().pop() || '' });
          } else if (cand._ordered && prev) {
            best.set(k, { ...prev, _ordered: true, _qty: prev._qty ?? cand._qty ?? null,
                          _fechaPedido: [cand._fechaPedido, prev._fechaPedido].filter(Boolean).sort().pop() || '' });
          }
        }
      }
    }

    // ── 2b. Ficha de DBH para lo pedido a DBH ─────────────────
    // Los anuncios de DBH no pasan por el parseo de arriba (van a la bandeja de
    // escucha), asi que un pedido de DBH no tendria ni precio ni ZIP. Se buscan
    // SOLO los anuncios cuyo asunto nombra el catno pedido: abrir los ~100
    // correos de DBH para cuatro discos seria tirar peticiones.
    for (const [k] of pedidosDbh) {
      if (best.has(k)) continue;
      const cand = mailIdx.filter(e => e.prefix === 'DBH' && rdKey(e.subject).includes(k)).slice(0, 4);
      for (const e of cand) {
        let rows = [];
        try { rows = parseDbhEmail(await traer(e.name)); } catch { /* un email raro no tumba la vista */ }
        const row = rows.find(r => rdKey(r.catno) === k);
        if (!row) continue;
        best.set(k, { ...row, _email: e.name, _emailDate: e.date, _rank: 2,
                      _ordered: false, _qty: null, _trackers: [], _fechaPedido: '' });
        break;
      }
    }

    // ── 3. Cruzar con la señal de pedido ──────────────────────
    for (const [k, ped] of pedidoPorCatno) {
      const r = best.get(k);
      if (r) {
        // El precio del pedido es el pactado; gana al del anuncio.
        const srcs = new Set([...(ped.srcs || []), ...(r._ordered ? [r.source] : [])]);
        best.set(k, { ...r, _ordered: true, _qty: ped.qty ?? r._qty,
                      _fechaPedido: [ped._fechaPedido, r._fechaPedido].filter(Boolean).sort().pop() || '',
                      dealerPrice: ped.dealerPrice ?? r.dealerPrice,
                      zipUrl: r.zipUrl || ped.zipUrl || '', _ready: ped.ready,
                      _ordSrcs: [...srcs] });
      } else if (ped.catno) {
        // Pedido sin email de anuncio que el parser entienda — el caso normal en
        // W&S. La confirmacion trae ficha suficiente para importarlo igual.
        best.set(k, {
          catno: ped.catno, artist: ped.artist || '', title: ped.title || '', label: '', genre: '',
          release: '', dealerPrice: ped.dealerPrice ?? null, format: '', coverUrl: '',
          zipUrl: ped.zipUrl || '', source: ped.src, forthcoming: true,
          _ordered: true, _qty: ped.qty ?? null, _ready: ped.ready, _ordSrcs: [...(ped.srcs || [])],
          _fechaPedido: ped._fechaPedido || '',
          _warnings: ['sin email de anuncio — ficha montada desde la confirmación de pedido'],
          _trackers: [],
        });
      }
    }

    // ── 4. Resolver los enlaces que van detras del tracker ────
    // Solo de lo que interesa: pedido o sin ZIP conocido. Resolver 60 emails
    // enteros seria tirar peticiones por gusto.
    const porResolver = [...best.values()].filter(r => r._ordered && !r.zipUrl && r._trackers?.length);
    if (porResolver.length) {
      setMailProgress(x => ({ ...x, fase: 'resolviendo enlaces de promopack' }));
      const resueltos = await resolverTrackers(porResolver);
      for (const [k, dest] of resueltos) best.set(k, { ...best.get(k), zipUrl: dest });
    }

    // ── 5. Clasificar ────────────────────────────────────────
    setMailProgress(x => ({ ...x, fase: 'comprobando qué hay ya en la tienda' }));
    const live = liveHandles || await fetchLiveHandles().then(x => { setLiveHandles(x); return x; }).catch(() => new Set());
    // No solo igual: UR-025 del pedido es UR-025A / UR-025J en la tienda, y
    // FR315 es FR315R. Las reglas, en lib/preorder-rechazos.mjs (buscaEnTienda).
    // UNLISTED: en la tienda pero fuera del listado de la Storefront API. Si el
    // worker no contesta se avisa y se sigue sin ellos: saldrian como sin alta,
    // que es lo de antes, no algo peor.
    let unlisted = [];
    try { unlisted = await preorderUnlistedFetch(mailSecret); }
    catch (e) { setMailError(`No se pudieron leer los productos unlisted (${e.message}); pueden salir como sin alta.`); }
    // El worker solo da SKU y estado: se cruza por SKU.
    const clavesUnlisted = new Set(unlisted.map(u => rdKey(u.sku)).filter(Boolean));
    const skuUnlisted = new Map(unlisted.map(u => [rdKey(u.sku), u.sku]));
    const indice = indiceTienda([...live, ...clavesUnlisted]);
    // El mismo disco con el catno escrito distinto por otro distribuidor
    // (MO50 de Rubadub = M050 de W&S): duplicados.mjs, por titulo + artista +
    // catno casi igual. Si lo que llega manda sobre lo que hay (W&S sobre
    // Rubadub) no se bloquea: se avisa de que ficha borrar.
    const fichasTienda = indiceFichas(live.fichas);
    const dupLote = duplicadosEnLote([...best.values()].filter(r => !buscaEnTienda(indice, r.catno)));
    const all = [...best.values()].map(r => {
      const como = buscaEnTienda(indice, r.catno);
      const esUnlisted = !!como && clavesUnlisted.has(como) && !live.has(como);
      const dup = como ? null : buscaDuplicado(fichasTienda, r);
      const manda = !!dup && prioridadFuente(r.source) < prioridadFuente(dup.source);
      const jefe = como ? null : dupLote.get(rdKey(r.catno));
      return {
      ...r,
      _live: !!como || (!!dup && !manda),
      _unlisted: esUnlisted,
      _dupSustituye: manda ? `${dup.sku || dup.handle}${dup.source ? ` (${dup.source})` : ''}` : '',
      _dupDe: jefe ? `${jefe.catno}${jefe.source ? ` (${jefe.source})` : ''}` : '',
      // Con que SKU encajo cuando no es el mismo catno: se ve en "ya en tienda".
      _liveComo: dup && !manda ? (dup.sku || dup.handle)
        : como && como !== rdKey(r.catno) ? (live.skuReal?.get(como) || skuUnlisted.get(como) || como) : '',
      _ordSrcs: r._ordSrcs || (r._ordered ? [r.source] : []),
      };
    });
    all.sort((x, y) => Number(y._ordered) - Number(x._ordered) || (y.release || '').localeCompare(x.release || ''));

    // Lo ya rechazado ("No, por ahora" / "Nunca") vive en el worker. Si no se
    // puede leer, se avisa y no se oculta nada: mejor ver de mas que perder un
    // disco sin saberlo.
    let rechazos = new Map();
    try { rechazos = await preorderRechazosFetch(mailSecret); }
    catch (e) { setMailError(`No se pudieron leer los rechazos (${e.message}); se lista todo.`); }
    setMailRechazos(rechazos);
    const { visibles } = clasificaFilas(all, { enTienda: k => live.has(k), rechazos });

    setMailRows(all);
    // Solo se marcan solos los pedidos que se ven: un rechazado no se cuela, ni
    // un duplicado de otro distribuidor.
    setMailPick(Object.fromEntries(visibles.map(r => [rdKey(r.catno), !!r._ordered && !r._live && !r._dupDe])));
    setMailBusy('');
    if (!all.length) setMailError('No salió ningún release del archivo.');
  };

  // "No, por ahora" (temporal, 90 dias) o "Nunca" (definitivo). Se guarda en el
  // worker y la fila pasa al contador de rechazados sin volver a parsear.
  const mailRechazar = async (r, tipo) => {
    const k = rdKey(r.catno);
    setMailRechazando(k);
    try {
      const item = await preorderRechazoSend(mailSecret, 'POST', {
        catno: r.catno, tipo, distribuidor: (r._ordSrcs?.length ? r._ordSrcs : [r.source]).filter(Boolean).join('+'),
        artist: r.artist || '', title: r.title || '',
      });
      setMailRechazos(m => new Map(m).set(k, item));
      setMailPick(p => ({ ...p, [k]: false }));
    } catch (e) {
      setMailError(`No se pudo rechazar ${r.catno}: ${e.message}`);
    } finally { setMailRechazando(''); }
  };
  const mailRecuperar = async (r) => {
    const k = rdKey(r.catno);
    setMailRechazando(k);
    try {
      await preorderRechazoSend(mailSecret, 'DELETE', { catno: r.catno });
      setMailRechazos(m => { const n = new Map(m); n.delete(k); return n; });
    } catch (e) {
      setMailError(`No se pudo recuperar ${r.catno}: ${e.message}`);
    } finally { setMailRechazando(''); }
  };

  // Bandeja de escucha → manifest (fase 3). Por cada elegido: si ya esta en la
  // tienda (las mismas reglas que el archivo: buscaEnTienda + UNLISTED) no entra
  // y se devuelve "en tienda como X"; si no, se reconstruye la fila analizando
  // su email con el mismo parser que el archivo y entra marcada `_listen`, para
  // que el Process tome el audio de la bandeja en vez de un ZIP. Repetible: el
  // manifest se indexa por catno. "Cargado" lo marca el Process, no esto.
  const cargarDesdeBandeja = async (discos) => {
    const out = { anadidos: [], enTienda: [], sinAudio: [], errores: [] };
    const live = liveHandles || await fetchLiveHandles().then(x => { setLiveHandles(x); return x; }).catch(() => new Set());
    let unlisted = [];
    try { unlisted = await preorderUnlistedFetch(mailSecret); }
    catch (e) { out.errores.push({ clave: '—', error: `sin productos unlisted (${e.message}); pueden contar como sin alta` }); }
    const clavesUnlisted = new Set(unlisted.map(u => rdKey(u.sku)).filter(Boolean));
    const skuUnlisted = new Map(unlisted.map(u => [rdKey(u.sku), u.sku]));
    const indice = indiceTienda([...live, ...clavesUnlisted]);
    const filas = [];
    const fichasTienda = indiceFichas(live.fichas);
    for (const d of discos) {
      const como = buscaEnTienda(indice, d.catno);
      // Mismo disco con otro catno (duplicados.mjs). La bandeja no trae W&S,
      // asi que lo que hay en la tienda nunca pierde contra lo que llega aqui
      // salvo que la prioridad diga otra cosa.
      const dup = como ? null : buscaDuplicado(fichasTienda, { catno: d.catno, title: d.title, artist: d.artist });
      if (dup && !(prioridadFuente(String(d.distribuidor || '').toLowerCase()) < prioridadFuente(dup.source))) {
        out.enTienda.push({ clave: d.clave, catno: d.catno, como: dup.sku || dup.handle, handle: dup.handle });
        continue;
      }
      if (como) {
        out.enTienda.push({ clave: d.clave, catno: d.catno, como: live.skuReal?.get(como) || skuUnlisted.get(como) || como,
          handle: live.handleDe?.get(como) || (clavesUnlisted.has(como) ? `${skuUnlisted.get(como) || como} (unlisted)` : '') });
        continue;
      }
      const html = await mailFetchBody(mailSecret, d.email);
      if (!html) { out.errores.push({ clave: d.clave, error: 'no se pudo leer su email' }); continue; }
      let rows = [];
      try {
        rows = d.distribuidor === 'DBH' ? parseDbhEmail(html)
          : d.distribuidor === 'SUBWAX' ? parseSubwaxEmail(html)
          : parseDistributorEmail(html, { fx: rdFx, emailDate: parseLocalDate(d.email_date) || new Date() });
      }
      catch (e) { out.errores.push({ clave: d.clave, error: e.message }); continue; }
      const row = rows.find(r => rdKey(r.catno) === d.clave);
      if (!row) { out.errores.push({ clave: d.clave, error: 'su email ya no lo trae' }); continue; }
      // Como mailAddPicked: fuera los campos de trabajo del parseo; `_desc` se queda.
      const limpia = { ...row };
      for (const k of ['_gbp', '_warnings', '_digest', '_zipLinks', '_enlacesFicha', '_textoEnlace', '_trackers']) delete limpia[k];
      // Sin audio en la bandeja (descarga manual): entra como cualquier fila, a la espera de ZIP.
      if (d.tracks?.length) limpia._listen = d.clave; else out.sinAudio.push(d.clave);
      filas.push(limpia);
      out.anadidos.push(d.clave);
    }
    if (filas.length) {
      setManifest(prev => {
        const byCatno = new Map(prev.map(r => [r.catno.toUpperCase(), r]));
        for (const row of filas) byCatno.set(row.catno.toUpperCase(), row);
        return [...byCatno.values()];
      });
      setManifestName(name => name || 'Bandeja de escucha');
    }
    return out;
  };

  const mailAddPicked = async () => {
    const vivos = new Set((mailRows || []).filter(r => r._live).map(r => rdKey(r.catno)));
    const cl = clasificaFilas(mailRows || [], { enTienda: k => vivos.has(k), rechazos: mailRechazos });
    const visibles = new Set([...cl.visibles, ...cl.antiguos].map(r => rdKey(r.catno)));
    const picked = (mailRows || []).filter(r => mailPick[rdKey(r.catno)] && visibles.has(rdKey(r.catno)) && !r._added);
    if (!picked.length) return;
    // Las filas rojas —lo que no salio en ninguna señal de pedido— no se
    // resolvieron al parsear, para no gastar cientos de peticiones en discos que
    // nadie va a importar. Se resuelven ahora, que es cuando se sabe cuales son.
    // SOLO las que de verdad lo necesitan. El enlace sirve para UNA cosa:
    // descargar el ZIP. Si ya lo tienes en la carpeta de Drive no hay nada que
    // descargar y resolverlo es trabajo tirado. Sin este filtro, marcar "Todos"
    // lanzaba ~1.200 peticiones y la interfaz se quedaba minutos sin dar señal,
    // que es exactamente lo que parecia un bloqueo.
    const faltan = picked.filter(r =>
      !r.zipUrl && r._trackers?.length && !(zipDir && zipDir.idx.has(rdKey(r.catno))));
    if (faltan.length) {
      setMailLinking({ done: 0, total: faltan.length });
      try {
        const res = await resolverTrackers(faltan, (h, t) => setMailLinking({ done: h, total: t }));
        for (const r of picked) { const d = res.get(rdKey(r.catno)); if (d) r.zipUrl = d; }
        setMailRows(rows => (rows || []).map(r => {
          const d = res.get(rdKey(r.catno));
          return d ? { ...r, zipUrl: d } : r;
        }));
      } finally { setMailLinking(null); }
    }
    // `_desc` es la prosa del correo de anuncio, y hasta ahora se tiraba aqui:
    // el manifest guardaba todo menos ella, y al crear el producto la
    // descripcion salia del ZIP o de ningun sitio. 71 pre-orders vivos no tienen
    // texto por esto. Se queda en el manifest para que process() pueda usarla.
    const clean = picked.map(({ _gbp, _warnings, _digest, _email, _emailDate, _rank, _ordered,
                                _live, _qty, _ready, _ordSrcs, _trackers,
                                _liveComo, _rechazadoEl, _fechaPedido, _unlisted, _dupSustituye, _dupDe, ...row }) => row);
    setManifest(prev => {
      const byCatno = new Map(prev.map(r => [r.catno.toUpperCase(), r]));
      for (const row of clean) byCatno.set(row.catno.toUpperCase(), row);
      return [...byCatno.values()];
    });
    setManifestName(name => name || 'Archivo de emails');
    // Antes solo se limpiaba la seleccion, asi que las filas se quedaban
    // exactamente igual pero desmarcadas: desde fuera parecia que no habia
    // pasado nada. Ahora quedan marcadas como que ya estan en el manifest.
    const metidos = new Set(picked.map(r => rdKey(r.catno)));
    setMailRows(rows => (rows || []).map(r => metidos.has(rdKey(r.catno)) ? { ...r, _added: true } : r));
    setMailPick({});
    setDownloadDone(false);
    setDownloadProgress(0);
    setDownloadStats({ ok: 0, missing: 0, failed: 0 });
  };

  // ── Rubadub paste → manifest rows ───────────────────────────
  // Copying from the rendered mailchi.mp page puts BOTH flavours on the
  // clipboard, but a textarea only ever takes text/plain — so the cover <img>
  // and the Dropbox <a href> are thrown away before the parser ever sees them,
  // and every paste comes out "sin Dropbox / sin portada". Take the HTML
  // flavour ourselves when the clipboard offers it.
  const rdPaste = (e) => {
    const cb = e.clipboardData;
    if (!cb) return;                       // no clipboard API: let the browser paste
    const html  = (cb.getData('text/html')  || '').trim();
    const plain = (cb.getData('text/plain') || '').trim();
    const chosen = html || plain;
    if (!chosen) return;                   // nothing useful: let the browser paste
    e.preventDefault();
    const el = e.target;
    const start = el.selectionStart ?? rdText.length;
    const end   = el.selectionEnd   ?? rdText.length;
    setRdText(rdText.slice(0, start) + chosen + rdText.slice(end));
    setRdPasteNote(html ? '' : 'El portapapeles no traía versión HTML — copia desde la página del email en el navegador, no desde un cliente en texto plano.');
    setRdPreview(null);
  };

  // What the parser will actually branch on — derived from the content, not
  // from the paste event, so it stays honest after edits and repeated pastes.
  const rdIsHtml = /<[a-z!/][^>]*>/i.test(rdText);

  // Rubadub publishes no manifest and no invoice for pre-sales, so the email IS
  // the feed. Parse to a preview first: the operator sees the warnings (approx
  // dates, missing ZIP, not-a-pre-order) BEFORE the rows join the manifest.
  const rdParse = () => {
    setRdError('');
    if (!rdText.trim()) { setRdPreview(null); return; }
    try {
      const rows = parseDistributorEmail(rdText, {
        fx: rdFx,
        emailDate: parseLocalDate(rdDate) || new Date(),
      });
      if (!rows.length) {
        setRdPreview(null);
        // The weekly round-up is the common way to land here: it lists one link
        // per release and carries no field blocks at all, so there is nothing
        // to parse and no amount of re-pasting will change that.
        setRdError(RD_DIGEST_PRESALES.test(rdText)
          ? 'Esto es el round-up semanal de pre-sales: no trae bloques de campos, solo un enlace por release, así que no hay nada que parsear. Abre el enlace del release que quieras y pega ESE email.'
          : 'No encontré ningún bloque de campos con "Cat:". Pega el email completo (el HTML del .html de Drive, o el texto plano).');
        return;
      }
      setRdPreview(rows);
      // Per-release paste → everything ticked: pasting three announcements in
      // one go is three deliberate picks. Digest → nothing ticked: it is a
      // catalogue, so the operator ticks what was actually ordered.
      const preselect = !rows[0]._digest;
      setRdChecked(Object.fromEntries(rows.map(r => [r.catno, preselect])));
    } catch (e) { setRdPreview(null); setRdError(e.message); }
  };

  const rdCheckedRows = () => (rdPreview || []).filter(r => rdChecked[r.catno]);
  const rdSetAll = (on) =>
    setRdChecked(Object.fromEntries((rdPreview || []).map(r => [r.catno, on])));

  const rdAddToManifest = () => {
    const picked = rdCheckedRows();
    if (!picked.length) return;
    const clean = picked.map(({ _gbp, _warnings, _digest, ...row }) => row);
    setManifest(prev => {
      const byCatno = new Map(prev.map(r => [r.catno.toUpperCase(), r]));
      for (const row of clean) byCatno.set(row.catno.toUpperCase(), row);  // re-paste overwrites
      return [...byCatno.values()];
    });
    setManifestName(name => name || 'Rubadub (pegado)');
    setRdPreview(null);
    setRdChecked({});
    setRdText('');
    setRdPasteNote('');
    setDownloadDone(false);
    setDownloadProgress(0);
    setDownloadStats({ ok: 0, missing: 0, failed: 0 });
    if (liveHandles === null) {
      fetchLiveHandles().then(setLiveHandles).catch(() => setLiveHandles(new Set()));
    }
  };

  const assignZips = (files) => {
    const zips = [...files].filter(f => /\.zip$/i.test(f.name));
    setZipFiles(prev => {
      const existing = new Set(prev.map(f=>f.name));
      return [...prev, ...zips.filter(f=>!existing.has(f.name))];
    });
  };

  // ── reconciliation ──────────────────────────────────────────
  // Build a map of ZIP-by-catno (uppercased), and classify each side.
  const zipMap = useMemo(() => {
    const m = {};
    zipFiles.forEach(f => { m[catnoFromZip(f.name)] = f; });
    return m;
  }, [zipFiles]);

  function zipForCatno(catno) {
    const up = catno.toUpperCase();
    return zipMap[up] || zipFiles.find(f => {
      const zc = catnoFromZip(f.name);
      return zc.includes(up) || up.includes(zc);
    }) || null;
  }

  const recon = useMemo(() => {
    const ready = [], needZip = [], orphanZip = [];
    const matchedZipNames = new Set();
    const isLive = (catno) => liveHandles ? liveHandles.has(rdKey(catno)) : false;
    for (const m of manifest) {
      const alreadyLive = isLive(m.catno);
      // Fila de la bandeja de escucha: el audio ya esta en R2, no espera ZIP.
      if (m._listen) { ready.push({ ...m, _zip: '🎧 bandeja de escucha', _alreadyLive: alreadyLive }); continue; }
      const zf = zipForCatno(m.catno);
      if (zf) { ready.push({ ...m, _zip: zf.name, _alreadyLive: alreadyLive }); matchedZipNames.add(zf.name); }
      else needZip.push({ ...m, _alreadyLive: alreadyLive });
    }
    for (const f of zipFiles) {
      if (!matchedZipNames.has(f.name)) {
        const zc = catnoFromZip(f.name);
        const inManifest = manifest.some(m => m.catno.toUpperCase() === zc || zc.includes(m.catno.toUpperCase()) || m.catno.toUpperCase().includes(zc));
        if (!inManifest) orphanZip.push({ catno: zc, name: f.name });
      }
    }
    return { ready, needZip, orphanZip };
  }, [manifest, zipFiles, liveHandles]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── processing (back half — mirrors DBHImporter) ────────────
  // Los pre-orders D&B/Jungle de TV llevan los tags del storefront para aparecer
  // en la sección "Drum & Bass" (y bajo Jungle) como el stock TV facturado:
  // siempre `dnb`, más `jungle` cuando aplica. Solo para source:tv D&B/jungle.
  // (La descarga de los ZIP de TV se hace con tv-download.sh sobre las URLs
  // xcdn — el importer no descarga, solo reconcilia los ZIP que sueltas.)
  const dnbTagsFor = (source, genre) => {
    if ((source || '') !== 'tv') return [];
    const g = (genre || '').toLowerCase();
    if (!/drum\s*(&|n|and)?\s*bass|jungle|liquid funk/i.test(g)) return [];
    const tags = ['dnb'];
    if (/jungle/i.test(g)) tags.push('jungle');
    return tags;
  };

  const process = async () => {
    if (!recon.ready.length) return;
    setError(''); setStatus('processing'); setResults([]);
    try {
      const JSZip = await loadJSZip();
      const list = recon.ready;
      const total = list.length;
      const processed = [];
      const cargadosBandeja = [];

      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const catno  = m.catno.toUpperCase().trim();
        const ov     = edits[m.catno] || {};
        const artist = (ov.artist != null ? ov.artist : deriveArtist(m)).trim();
        const title  = (ov.title  != null ? ov.title  : deriveTitle(m)).trim();
        const label  = m.label;
        // DBH: su genero tal cual ("Techno - Detroit"); mapGenrePreorder lo
        // convertiria en "Detroit House". tagsDeGenero(libre) le da su tag si
        // genres.mjs no lo conoce.
        // Subwax no trae genero: vacio, sin bloquear (generoValido).
        let   genre  = m.source === 'dbh' || m.source === 'subwax' ? (m.genre || '') : mapGenrePreorder(m.genre);   // may be empty (W&S); filled from ZIP SALESPAPER below
        const release = m.release;                          // YYYY-MM-DD (raw street date)
        // Nunca sin año. El escaparate trata la ausencia de etiqueta de año como
        // "agotado de verdad" (isBackorderEligible corta con `if (!y) return
        // false`), asi que un disco sin fecha entraba sin boton de peticion —
        // aunque estuviera de camino. Lo que se importa aqui viene de un feed de
        // distribuidor, o sea que es actual por definicion: si no hay fecha, el
        // año en curso es mejor suposicion que ninguna.
        const year    = release ? new Date(release).getFullYear() : new Date().getFullYear();
        const dealer  = m.dealerPrice != null ? m.dealerPrice : 0;
        const rawPrice = dealer * (1 + margin / 100);
        let price = Math.ceil(rawPrice) - 0.01;
        // €9.99 floor (per existing pricing rules).
        if (price < 9.99) price = 9.99;
        price = price.toFixed(2);
        const format = m.format || '';
        const grams  = gramosDesdeFormato(format, title);   // regla comun (vinyl-weight.mjs)
        // HANDLE — conserva separadores ("YORE-011LTD" -> "yore-011ltd"),
        // al reves que el RubadubImporter de facturas, que los quita. Divergen
        // a proposito: la explicacion completa y lo que hay que saber antes de
        // unificarlos esta junto al otro generador, en RubadubImporter.
        // El dedup no depende de que coincidan: fetchLiveHandles compara por
        // rdKey, que colapsa las dos formas sobre la misma clave.
        const handle = catno.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/-+$/,'');
        const safeKey = catno.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g,'-').replace(/^-|-$/g,'');

        setProgress({ done:i, total, current:`${catno} — processing…` });

        let coverUrl = '';
        let coverNamedInZip = null;   // null = no hubo ZIP; false = habia imagenes pero ninguna se llamaba funda
        let tracks   = [];
        let itemError = '';
        let bloqueo  = '';   // fila _listen sin audio copiado: no puede ir al CSV
        let zipDesc  = '';   // press text from ZIP SALESPAPER.pdf (W&S), enriches description

        // Primero lo arrastrado; si no, la carpeta de Drive. Asi quien prefiera
        // seguir arrastrando no nota el cambio, y quien conecte la carpeta se
        // ahorra el paso entero.
        // Filas _listen (bandeja de escucha): ni ZIP soltado ni carpeta; el audio
        // lo copia el worker (listen-promote) mas abajo. El resto, como siempre.
        let zipFile = m._listen ? null : zipForCatno(catno);
        if (!zipFile && zipDir && !m._listen) {
          const h = zipDir.idx.get(rdKey(catno));
          if (h) {
            try {
              setProgress({ done:i, total, current:`${catno} — leyendo ZIP de la carpeta…` });
              zipFile = await h.getFile();
            } catch (e) { itemError = 'no pude leer el ZIP de la carpeta: ' + e.message; }
          }
        }
        if (zipFile) {
          try {
            setProgress({ done:i, total, current:`${catno} — extracting ZIP…` });
            const zip   = await JSZip.loadAsync(zipFile);
            const files = Object.values(zip.files).filter(f=>!f.dir);

            const imgFiles  = files.filter(f=>/\.(jpg|jpeg|png)$/i.test(f.name));
            const namedCover = imgFiles.find(f=>/front|cover|artwork/i.test(f.name.toLowerCase()));
            coverNamedInZip = !!namedCover;
            const coverFile = namedCover || imgFiles[0];
            if (coverFile) {
              setProgress({ done:i, total, current:`${catno} — uploading cover…` });
              const blob = await coverFile.async('blob');
              const ext  = coverFile.name.split('.').pop().toLowerCase();
              coverUrl = await uploadToR2(blob, `covers/${safeKey}.${ext}`, ext==='png'?'image/png':'image/jpeg');
            }

            const audioFiles = files.filter(f=>/\.(mp3|wav|flac|aac|ogg)$/i.test(f.name)).sort((a,b)=>a.name.localeCompare(b.name));
            for (const af of audioFiles) {
              const filename = af.name.split('/').pop();
              const safeFilename = filename.replace(/[^A-Za-z0-9._-]+/g, '-');
              setProgress({ done:i, total, current:`${catno} — uploading ${filename}…` });
              const blob = await af.async('blob');
              const url  = await uploadToR2(blob, `audio/${safeKey}/${safeFilename}`, 'audio/mpeg');
              tracks.push({ name: filename.replace(/\.[^.]+$/,''), url });
            }

            // W&S genre solution: the email never carries genre, but the ZIP's
            // SALESPAPER.pdf does. Reuse the same extractSalesPaperText helper
            // the main W&S ZipImporter uses. Only fill genre when the manifest
            // didn't already provide one (DBH manifests do; W&S don't). The
            // press text also enriches the description.
            // La descripcion vive en un sitio distinto en cada distribuidor:
            // W&S en SALESPAPER.pdf, Triple Vision en un {CATNO}_promotext.txt
            // plano. Solo se buscaba el PDF, asi que las de TV se perdian todas.
            const txtFile = files.find(f => /_promotext\.txt$/i.test(f.name)) || files.find(f => /\.txt$/i.test(f.name));
            if (txtFile) {
              try {
                const raw = (await txtFile.async('string')).trim();
                if (raw) zipDesc = raw;
              } catch (e) { /* mejor sin descripcion que sin producto */ }
            }
            const pdfFile = files.find(f => /SALESPAPER\.pdf$/i.test(f.name)) || files.find(f => /\.pdf$/i.test(f.name));
            if (pdfFile) {
              try {
                setProgress({ done:i, total, current:`${catno} — reading press text…` });
                const pblob = await pdfFile.async('blob');
                const extracted = await extractSalesPaperText(pblob);
                if (extracted) {
                  if (!genre && extracted.genre) genre = mapGenrePreorder(extracted.genre);
                  if (extracted.desc) zipDesc = extracted.desc;
                }
              } catch (e) { /* PDF parse is best-effort; never block the import */ }
            }
          } catch(e) { itemError = e.message; }
        }

        if (m._listen) {
          try {
            // El texto, si la bandeja lo guardo: el mismo tratamiento que dentro del ZIP.
            const lr = await fetch(`${WORKER_URL}?action=listen-list&claves=${encodeURIComponent(m._listen)}`, { headers: { 'Authorization': `Bearer ${mailSecret}` } });
            const textos = lr.ok ? ((await lr.json()).items?.[0]?.textos || {}) : {};
            if (textos.promotext) {
              try { const t = (await (await fetch(textos.promotext)).text()).trim(); if (t) zipDesc = t; } catch { /* mejor sin descripcion que sin producto */ }
            }
            if (textos.salespaper) {
              try {
                const extracted = await extractSalesPaperText(await (await fetch(textos.salespaper)).blob());
                if (extracted) {
                  if (!genre && extracted.genre) genre = mapGenrePreorder(extracted.genre);
                  if (extracted.desc) zipDesc = extracted.desc;
                }
              } catch { /* PDF parse is best-effort; never block the import */ }
            }
            setProgress({ done:i, total, current:`${catno} — copiando audio de la bandeja…` });
            const r = await fetchAdmin(`${WORKER_URL}?action=listen-promote`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ clave: m._listen, safeKey, handle }),
            }, mailSecret);
            const d = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
            tracks = d.tracks || [];
            coverUrl = d.coverUrl || '';
            // La de la bandeja ya es la buena (la del ZIP o la del email espejada).
            coverNamedInZip = coverUrl ? true : null;
            if (tracks.length) cargadosBandeja.push({ clave: m._listen, cargado_at: d.cargado_at, handle });
            bloqueo = bloqueoListen({ listen: m._listen, error: '', tracks });
          } catch (e) { bloqueo = bloqueoListen({ listen: m._listen, error: e.message, tracks: [] }); }
          if (bloqueo) itemError = bloqueo;
        }

        // Fallback cover: if no ZIP cover, use the manifest's distributor cover
        // URL (img.php). It's an external hotlink, not on R2, but better than
        // a blank pre-order tile until the ZIP lands.
        // Antes el ZIP ganaba siempre y el email solo servia de reserva. Eso vale
        // con W&S y TV, que nombran la funda (front/cover/artwork), pero los ZIP
        // de Rubadub traen fotos con nombre de Instagram
        // (733019542_988549377418142_….jpg) y el selector se quedaba con la
        // primera que pillara — una cualquiera, no la portada. Si el ZIP no
        // nombra ninguna imagen como funda, manda la del email.
        if (m.coverUrl && (!coverUrl || coverNamedInZip === false)) {
          // Y no se enlaza: se ESPEJA a R2. Poner la URL de Mailchimp en el CSV
          // deja la portada del producto colgando de un servidor ajeno — si
          // Shopify falla al descargarla en el momento del import, el producto
          // entra sin imagen y no te enteras; y aunque entre, la ficha depende
          // para siempre de que Mailchimp siga sirviendo ese fichero.
          // El navegador no puede leer esos bytes (mcusercontent no manda
          // cabeceras CORS), asi que lo hace el worker, que es justo para lo que
          // existe ?action=mirror desde el importer de Mother Tongue.
          setProgress({ done:i, total, current:`${catno} — espejando portada del email…` });
          const ext = (m.coverUrl.split('?')[0].match(/\.(jpe?g|png|webp)$/i)?.[1] || 'jpg').toLowerCase();
          try {
            const r = await fetchAdmin(`${WORKER_URL}?action=mirror`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url: m.coverUrl, key: `covers/${safeKey}.${ext}` }),
            }, mailSecret);
            const data = r.ok ? await r.json().catch(() => ({})) : {};
            // Si el espejo falla se cae al enlace directo: una portada prestada
            // es mejor que ninguna, pero se avisa para poder arreglarlo.
            coverUrl = data.url || m.coverUrl;
            if (!data.url) itemError = itemError || 'portada sin espejar: queda enlazada al servidor del distribuidor';
          } catch (e) {
            coverUrl = m.coverUrl;
            itemError = itemError || 'portada sin espejar: ' + e.message;
          }
        }

        // El ZIP manda cuando trae texto —es el del sello—; si no, la prosa del
        // correo de anuncio, que para eso se extrajo.
        const descHtml  = buildDescriptionHtml({ artist, title, label, year, tracks, sourceNotes: zipDesc || m._desc || '' });
        const audioHtml = tracks.length ? `<script type="application/json" id="tracks">${JSON.stringify(tracks)}<\/script>` : '';

        // Tags: the forthcoming markers + release date are what the Part-1
        // display layer keys off. release: tag stores the RAW street date;
        // the +14-day buffer is applied at display time only.
        const tagList = [
          'vinyl',
          `source:${m.source || 'dbh'}`,
          label ? tagSello(label) : '',
          ...tagsDeGenero(genre, { sku: m.catno || '', title: m.title || '', libre: m.source === 'dbh' }).tags,
          ...dnbTagsFor(m.source, genre),
          year ? String(year) : '',
          // Only a release that is genuinely still forthcoming gets the tag.
          // Stock already shipping (a Rubadub digest, say) would be un-tagged by
          // the graduation cron ~15 min later and look like a sync bug.
          m.forthcoming === false ? '' : 'forthcoming',
          release ? `release:${release}` : '',
        ].filter(Boolean);
        const shopifyTags = tagList.join(', ');

        processed.push({
          _catno: catno, _title: title, _artist: artist,
          _coverUrl: coverUrl, _tracks: tracks, _error: itemError, _bloqueo: bloqueo, _listen: m._listen || '',
          _zipFound: !!zipFile, _release: release,
          _alreadyLive: !!m._alreadyLive,             // exact cat-no already a live product
          _genre: genre,                              // editable in review; rebuilds Tags
          _label: label, _source: (m.source || 'dbh'), _year: year ? String(year) : '',
          _forthcoming: m.forthcoming !== false,      // keeps tagsForRow in step with process()
          'Handle': handle,
          'Title': title || catno,
          'Body (HTML)': `${descHtml}${audioHtml}`,
          'Vendor': artist,
          'Product Category': 'Media > Music & Sound Recordings > Vinyl',
          'Type': '',
          'Tags': shopifyTags,
          'Published': 'TRUE',
          'Option1 Name':'Title','Option1 Value':'Default Title','Option1 Linked To':'',
          'Option2 Name':'','Option2 Value':'','Option2 Linked To':'',
          'Option3 Name':'','Option3 Value':'','Option3 Linked To':'',
          'Variant SKU': catno,
          'Variant Grams': grams,
          'Variant Inventory Tracker': 'shopify',
          'Variant Inventory Qty': '0',                 // pre-order: no stock yet
          'Variant Inventory Policy': 'continue',        // oversell on → demand ledger
          'Variant Fulfillment Service': 'manual',
          'Variant Price': price,
          'Variant Compare At Price': '',
          'Variant Requires Shipping': 'TRUE',
          'Variant Taxable': 'TRUE',
          'Unit Price Total Measure':'','Unit Price Total Measure Unit':'',
          'Unit Price Base Measure':'','Unit Price Base Measure Unit':'',
          // El `Barcode:` del correo del distribuidor para este catno (RD lo trae a
          // veces; TV, DBH y Subwax no). Nunca el SALESPAPER de un ZIP enlazado.
          'Variant Barcode': eanDeDistribuidor(m.barcode),
          'Image Src': coverUrl,
          'Image Position': coverUrl ? '1' : '',
          'Image Alt Text': coverUrl ? `${title} - ${artist}` : '',
          'Gift Card': 'FALSE','SEO Title':'','SEO Description':'',
          'Variant Image':'','Variant Weight Unit':'kg',
          'Variant Tax Code':'','Cost per item': dealer ? dealer.toFixed(2) : '','Status':'active',
        });

        setProgress({ done:i+1, total, current:'' });
      }

      setResults(processed);
      if (cargadosBandeja.length) setUltimaCarga({ items: cargadosBandeja });
      autoRecomputeEntities('Pre-order');
      setStatus('review');
    } catch(e) {
      setError(e.message);
      setStatus('idle');
    }
  };

  // Rebuild the Tags string for a row from its (possibly edited) _genre so a
  // genre change in the review view flows into the exported CSV.
  const tagsForRow = (r) => [
    'vinyl',
    `source:${r._source || 'dbh'}`,
    r._label ? tagSello(r._label) : '',
    ...tagsDeGenero(r._genre, { sku: r._catno || '', title: r._title || '', libre: r._source === 'dbh' }).tags,
    ...dnbTagsFor(r._source, r._genre),
    r._year || '',
    r._forthcoming === false ? '' : 'forthcoming',
    r._release ? `release:${r._release}` : '',
  ].filter(Boolean).join(', ');

  const downloadCSV = async () => {
    // Una fila de la bandeja sin su audio copiado saldria como producto sin
    // pistas: el CSV no se genera hasta excluirla o repetir "List pre-orders".
    const bloqueadas = filasBloqueadas(results, excluded);
    if (bloqueadas.length) {
      setError(`CSV bloqueado: ${bloqueadas.map(r => `${r._catno} (${r._bloqueo})`).join('; ')}. Exclúyela(s) con ✕ o vuelve a pulsar "List pre-orders".`);
      return;
    }
    // Rubadub no trae genero en el correo: una fila de la bandeja sin genero que
    // resuelva se completa a mano en su tarjeta (como en el importer de Rubadub).
    const sinGenero = filasSinGenero(results, excluded, generoValido);
    if (sinGenero.length) {
      setError(`Falta el género de ${sinGenero.map(r => r._catno).join(', ')}: escríbelo en su tarjeta (o exclúyela con ✕) antes de generar el CSV.`);
      return;
    }
    setError('');
    // Sin cola autenticada no se genera CSV (ver exigirColaAutenticada).
    exigirColaAutenticada();
    const kept = results.filter(r => !excluded[r._catno] && !r._alreadyLive);
    if (!kept.length) return;
    // Fase 4 (docs/entities.md): el slug canonico de artista y sello viaja en
    // el CSV, en dos columnas de metafield. Lo que este en la cola de revision
    // sale con la celda vacia y NO frena la importacion.
    // Aqui el sello NO sale de los tags: los monta tagsForRow() al escribir,
    // y el valor bueno esta en _label desde el parseo.
    const ent = await withEntityColumns(kept, { labelOf: r => r._label });
    if (ent.reason) alert(`CSV generated WITHOUT entity columns: ${ent.reason}`);
    const rows = ent.rows;
    const CSV_KEYS = Object.keys(rows[0]).filter(k=>!k.startsWith('_'));
    const lines = [CSV_KEYS.join(','), ...rows.map(row=>CSV_KEYS.map(h=>{
      const val = h==='Tags' ? tagsForRow(row) : row[h];
      return `"${String(val||'').replace(/"/g,'""')}"`;
    }).join(','))];
    await descargarCsvDeImporter(lines.join('\n'), 'preorder_shopify_import.csv', 'preorder');
  };

  const pct       = progress.total ? Math.round((progress.done/progress.total)*100) : 0;
  const covered   = results.filter(r=>r._coverUrl).length;
  const withAudio = results.filter(r=>r._tracks?.length>0).length;
  const errors    = results.filter(r=>r._error).length;

  const setEdit = (catno, key, val) =>
    setEdits(prev => ({ ...prev, [catno]: { ...(prev[catno]||{}), [key]: val } }));

  return (
    <div>
      <p style={{fontSize:10,color:S.muted,margin:'0 0 14px',lineHeight:1.6}}>
        Pre-order / Forthcoming. Upload a <b style={{color:S.text}}>manifest</b> (CSV or JSON, generated from the distributor "Coming soon" emails) plus the <b style={{color:S.text}}>ZIP folders</b> you downloaded. Matched by catalog number. Listed as <b style={{color:S.accent}}>paid pre-orders</b>: stock 0, oversell on, tagged <span style={{background:S.bg,color:S.accent,padding:'1px 6px',borderRadius:3,fontFamily:'monospace',fontSize:9,border:`1px solid ${S.border}`}}>forthcoming</span> + <span style={{background:S.bg,color:S.accent,padding:'1px 6px',borderRadius:3,fontFamily:'monospace',fontSize:9,border:`1px solid ${S.border}`}}>release:</span>. Customers reserve now; you ship when it lands.
      </p>

      {/* Drop zone */}
      <div
        onDragOver={e=>e.preventDefault()}
        onDrop={e=>{e.preventDefault();const files=[...e.dataTransfer.files];const mf=files.find(f=>/\.(csv|json)$/i.test(f.name));if(mf)loadManifest(mf);assignZips(files);}}
        style={{border:`2px dashed ${(manifestName||zipFiles.length)?S.accent:S.border}`,borderRadius:3,padding:'20px',textAlign:'center',marginBottom:14,transition:'border 0.15s'}}
      >
        <div style={{fontSize:28,marginBottom:6}}>📅</div>
        <div style={{fontSize:11,color:(manifestName||zipFiles.length)?S.accent:S.muted,fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:10}}>
          Drag manifest (CSV/JSON) + ZIPs here
        </div>
        <div style={{display:'flex',gap:8,justifyContent:'center',flexWrap:'wrap'}}>
          <input ref={manifestRef} type="file" accept=".csv,.json" style={{display:'none'}} onChange={e=>{if(e.target.files[0])loadManifest(e.target.files[0]);e.target.value='';}} />
          <input ref={zipRef} type="file" accept=".zip" multiple style={{display:'none'}} onChange={e=>{assignZips(e.target.files);e.target.value='';}} />
          <button onClick={()=>manifestRef.current.click()} style={{background:manifestName?S.accent:S.border,border:'none',color:manifestName?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {manifestName?`✓ ${manifestName}`:'+ Manifest'}
          </button>
          <button onClick={()=>zipRef.current.click()} style={{background:zipFiles.length?S.accent:S.border,border:'none',color:zipFiles.length?'#080808':S.muted,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
            {zipFiles.length?`✓ ${zipFiles.length} ZIPs`:'+ ZIPs'}
          </button>
          {zipFiles.length>0&&<button onClick={()=>setZipFiles([])} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'6px 10px',borderRadius:2,fontFamily:'inherit'}}>Clear ZIPs</button>}
          {manifest.length>0&&manifest.some(m=>m.zipUrl)&&(()=>{
            const isLiveC = (catno) => liveHandles ? liveHandles.has(rdKey(catno)) : false;
            const total = manifest.filter(m=>m.zipUrl && !isLiveC(m.catno) && !excluded[m.catno]).length;
            const label = downloading
              ? `Downloading… ${downloadProgress}/${total}`
              : downloadDone
                ? `✓ Done — ${downloadStats.ok} downloaded${downloadStats.missing?`, ${downloadStats.missing} no ZIP yet`:''}${downloadStats.failed?`, ${downloadStats.failed} failed`:''}`
                : `↓ Download all ZIPs (${total})`;
            const col = downloadDone && !downloading ? S.accent : S.accent;
            return (
            <button onClick={downloadAllZips} disabled={downloading} title={downloadDone?'Click to download again':''} style={{background:downloadDone&&!downloading?`${S.accent}22`:'none',border:`1px solid ${col}`,color:col,cursor:downloading?'default':'pointer',fontSize:9,padding:'6px 16px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
              {label}
            </button>
            );
          })()}
        </div>
      </div>

      {/* Siempre montada (tambien durante y despues de "List pre-orders"): no pierde
          su estado y se puede seguir decidiendo con los resultados delante. */}
      <ListenInbox onCargar={cargarDesdeBandeja} ultimaCarga={ultimaCarga} />

      {/* Archivo de emails → una sola vista de todos los releases */}
      {status==='idle'&&(
        <details style={{marginBottom:14,border:`1px solid ${S.border}`,borderRadius:4,background:S.bg}} open={!!mailRows}>
          <summary style={{cursor:'pointer',padding:'8px 14px',fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',fontWeight:700}}>
            📥 Archivo de emails {mailRows?`· ${mailRows.length} releases`:''}
          </summary>
          <div style={{padding:'0 14px 14px'}}>
            {mailError&&<div style={{marginBottom:10,padding:8,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger,lineHeight:1.5}}>{mailError}</div>}
            {mailIdx&&<MailArchiveStatus idx={mailIdx} />}

            {mailIdx===null?(
              <>
                <p style={{fontSize:10,color:S.muted,lineHeight:1.6,margin:'0 0 6px'}}>
                  Pega el <b style={{color:S.text}}>BOOTSTRAP_AUTH_SECRET</b> — vive solo en esta pestaña y se pierde al recargar, nunca va en el código.
                </p>
                <p style={{fontSize:9,color:S.muted,margin:'0 0 10px',fontFamily:'monospace',wordBreak:'break-all'}}>
                  worker: <span style={{color:S.accent}}>{WORKER_URL.replace('https://','')}</span>
                  <span style={{fontFamily:'inherit'}}> · usa el secreto de <b style={{color:S.text}}>{WORKER_URL.includes('staging')?'staging':'producción'}</b></span>
                </p>
                <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                  <input type="password" value={mailSecret} onChange={e=>setMailSecret(e.target.value)}
                    onKeyDown={e=>{if(e.key==='Enter')mailLoad();}} placeholder="BOOTSTRAP_AUTH_SECRET"
                    style={{flex:'1 1 260px',background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'6px 10px',fontSize:11,fontFamily:'monospace',outline:'none'}} />
                  <button onClick={()=>mailLoad()} disabled={mailBusy==='lista'} style={{background:S.accent,border:'none',color:'#080808',cursor:'pointer',fontSize:9,padding:'6px 16px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
                    {mailBusy==='lista'?'Cargando…':'Cargar'}
                  </button>
                </div>
              </>
            ):!mailRows?(
              <div>
                <p style={{fontSize:10,color:S.muted,lineHeight:1.6,margin:'0 0 10px'}}>
                  {mailIdx.filter(e=>e.kind==='material'&&['RD','TV'].includes(e.prefix)).length} emails de anuncio (Rubadub y Triple Vision)
                  {' '}y {mailIdx.filter(e=>e.kind==='pedido').length} señales de pedido — tus reenvíos a Rubadub,
                  {' '}las confirmaciones de Word &amp; Sound y el shelf list de Triple Vision.
                  Se parsean todos y sale una sola lista.
                </p>
                {mailBusy
                  ? (()=>{const pc = mailProgress.total ? Math.round((mailProgress.done/mailProgress.total)*100) : 0; return (
                    <div style={{padding:12,background:S.surf,borderRadius:3,border:`1px solid ${S.border}`}}>
                      <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
                        <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>{(mailProgress.fase||'leyendo').toUpperCase()}…</span>
                        <span style={{fontSize:10,color:S.muted}}>{mailProgress.done} / {mailProgress.total} · {pc}%</span>
                      </div>
                      <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden'}}>
                        <div style={{height:'100%',background:S.accent,width:`${pc}%`,transition:'width 0.3s'}} />
                      </div>
                      <div style={{fontSize:9,color:S.muted,marginTop:6}}>
                        Son {mailProgress.total} correos; tarda unos segundos.
                      </div>
                    </div>
                  );})()
                  : <Btn ch="📖 Parsear todo el archivo" onClick={mailParseAll} full />}
              </div>
            ):(()=>{
              // Dos filtros (lib/preorder-rechazos.mjs): lo que ya esta en la
              // tienda por SKU y lo rechazado no se listan; cada uno queda tras
              // su contador desplegable.
              const liveKeys = new Set(mailRows.filter(r=>r._live).map(r=>rdKey(r.catno)));
              const { visibles, antiguos, yaEnTienda: live, rechazados } = clasificaFilas(mailRows, { enTienda: k => liveKeys.has(k), rechazos: mailRechazos });
              const ord  = visibles.filter(r=>r._ordered);
              const rest = visibles.filter(r=>!r._ordered);
              const botonRechazo = {background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:8,padding:'2px 7px',borderRadius:2,fontFamily:'inherit',flexShrink:0,whiteSpace:'nowrap'};
              const n = Object.values(mailPick).filter(Boolean).length;
              // map() pasa (fila, indice, array): conZip va cuarto para que el
              // array no lo active. Solo el bloque de pedidos sin alta lo pide.
              const fila = (r, _i, _arr, conZip=false)=>{
                const k = rdKey(r.catno);
                const on = !!mailPick[k];
                // El mismo disco pedido a dos distribuidores llega dos veces.
                const dup = (r._ordSrcs||[]).length > 1;
                const bloqueada = r._live || r._added || !!r._dupDe;
                const enCarpeta = !!(zipDir && zipDir.idx.has(k));
                const col = r._live?S.muted:r._ordered?S.accent:S.danger;
                return (
                <div key={k} onClick={()=>{ if(!bloqueada) setMailPick(p=>({...p,[k]:!p[k]})); }}
                  style={{display:'flex',gap:8,alignItems:'center',padding:'4px 8px',borderLeft:`3px solid ${r._added?S.accent:col}`,
                          borderBottom:`1px solid ${S.border}44`,background:r._added?`${S.accent}18`:on?`${S.accent}11`:'transparent',minHeight:38,
                          opacity:bloqueada?0.5:on?1:0.72,cursor:bloqueada?'default':'pointer'}}>
                  <input type="checkbox" checked={on||!!r._added} disabled={bloqueada} readOnly style={{accentColor:S.accent,flexShrink:0}} />
                  {/* loading="lazy": son 187 filas y cargarlas todas de golpe
                      seria traerse decenas de MB para ver las diez primeras.
                      Las que no tienen portada son casi siempre las que entran
                      solo por confirmacion de pedido (W&S), que no trae imagen. */}
                  {r.coverUrl
                    ? <img src={r.coverUrl} alt="" loading="lazy"
                        onError={e=>{e.target.style.visibility='hidden';}}
                        style={{width:30,height:30,objectFit:'cover',borderRadius:2,flexShrink:0,background:S.bg}} />
                    : <span style={{width:30,height:30,flexShrink:0,borderRadius:2,background:S.bg,border:`1px solid ${S.border}`,display:'flex',alignItems:'center',justifyContent:'center',fontSize:11,color:S.border}}>♪</span>}
                  <span style={{fontSize:10,color:col,fontFamily:'monospace',width:104,flexShrink:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.catno}</span>
                  {/* Sin artista no se pinta separador: el shelf list trae lineas
                      donde solo hay titulo y salia un "— Titulo" huerfano. */}
                  <span style={{fontSize:10,color:S.text,flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>
                    {r.artist ? `${r.artist} — ${r.title}` : r.title}
                  </span>
                  <span style={{fontSize:9,color:S.muted,width:78,flexShrink:0}}>{r.release||'sin fecha'}</span>
                  <span style={{fontSize:9,color:S.text,width:54,flexShrink:0,textAlign:'right'}}>
                    {r.dealerPrice!=null?`€${(Math.max(9.99,Math.ceil(r.dealerPrice*(1+margin/100))-0.01)).toFixed(2)}`:'—'}
                  </span>
                  <span style={{fontSize:9,color:S.muted,width:34,flexShrink:0,textAlign:'right'}}>{r._qty?`×${r._qty}`:''}</span>
                  <span style={{fontSize:8,color:S.muted,width:96,flexShrink:0}}>
                    {(r._ordSrcs||[]).join('+').toUpperCase()}{enCarpeta?' · 📁':r.zipUrl?' · zip':''}{r.forthcoming?'':' · envío'}
                  </span>
                  {/* Sin ZIP y de Triple Vision: su pagina del portal SI tiene el
                      promopack, pero pide sesion. Va aqui, en la fila, porque es
                      donde se mira — antes solo estaba en el panel de "faltan", que
                      encima solo aparece con la carpeta conectada. Pasa sobre todo
                      con lo anterior a julio, que no tiene email archivado. */}
                  {!r.zipUrl && !enCarpeta && (r.source==='tv' || (r._ordSrcs||[]).includes('tv')) && (
                    <a href={`https://distribution.triplevision.nl/release/${encodeURIComponent(r.catno)}/`}
                       target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()}
                       title="Abrir en Triple Vision (con tu sesión) para bajar el promopack"
                       style={{fontSize:8,color:'#ff8800',flexShrink:0,textDecoration:'none',border:'1px solid #ff880066',borderRadius:2,padding:'1px 5px'}}>
                      buscar ↗
                    </a>
                  )}
                  {esPedidoAntiguo(r)&&<span title={`Pedido hace más de ${DIAS_PEDIDO_ANTIGUO} días y sin alta en la tienda`} style={{fontSize:8,color:'#ff8800',flexShrink:0,whiteSpace:'nowrap'}}>pedido el {fechaCorta(r._fechaPedido)}</span>}
                  {r._unlisted&&<span title="Existe en Shopify con estado Unlisted: se vende por enlace directo pero no sale en la tienda" style={{fontSize:8,color:'#ff8800',fontWeight:700,flexShrink:0,whiteSpace:'nowrap'}}>en tienda, unlisted</span>}
                  {conZip&&(()=>{
                    // ¿Se puede importar ya? Lo seguro: el ZIP en la carpeta de
                    // Drive. Si W&S lo sigue sirviendo no se puede saber desde
                    // aqui —su web responde con un reto de Cloudflare a todo lo que
                    // no sea tu navegador con sesion—, asi que se abre para mirarlo.
                    const esWs = /wordandsound\.net/.test(r.zipUrl||'');
                    return (
                      <span style={{fontSize:8,width:92,flexShrink:0,whiteSpace:'nowrap',textAlign:'right'}}>
                        <span style={{color:S.muted,letterSpacing:1}}>ZIP </span>
                        {enCarpeta
                          ? <b style={{color:S.accent}}>📁 en carpeta</b>
                          : r.zipUrl
                          ? <a href={r.zipUrl} target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()}
                               title={esWs?'Abre la descarga de W&S con tu sesión: si baja, se puede importar':'Abre el enlace del promopack'}
                               style={{color:'#ff8800',textDecoration:'none',border:'1px solid #ff880066',borderRadius:2,padding:'1px 5px'}}>{esWs?'comprobar ↗':'abrir ↗'}</a>
                          : <span style={{color:S.muted}}>—</span>}
                      </span>);
                  })()}
                  {r._liveComo&&<span title="Mismo disco con otro sufijo o ceros en Shopify" style={{fontSize:8,color:S.muted,flexShrink:0,whiteSpace:'nowrap'}}>en tienda como {r._liveComo}</span>}
                  {r._dupDe&&<span title="El mismo disco anunciado por otro distribuidor en este lote: entra solo el que manda (W&S sobre Rubadub)" style={{fontSize:8,color:'#ff8800',fontWeight:700,flexShrink:0,whiteSpace:'nowrap'}}>duplicado de {r._dupDe}</span>}
                  {r._dupSustituye&&<span title="Ya está en la tienda desde otro distribuidor con el catno escrito distinto. W&S manda: si cargas este, borra la otra ficha en Shopify" style={{fontSize:8,color:'#ff8800',fontWeight:700,flexShrink:0,whiteSpace:'nowrap'}}>duplica a {r._dupSustituye} — bórrala al cargar este</span>}
                  {r._rechazadoEl&&<span title={`"No, por ahora" caducado: pasaron ${DIAS_RECHAZO_TEMPORAL} días`} style={{fontSize:8,color:'#ff8800',flexShrink:0,whiteSpace:'nowrap'}}>rechazado el {fechaCorta(r._rechazadoEl)}</span>}
                  {!r._live && !r._added && (
                    <>
                      <button disabled={mailRechazando===k} onClick={e=>{e.stopPropagation(); mailRechazar(r,'temporal');}}
                        title={`Oculto ${DIAS_RECHAZO_TEMPORAL} días; luego vuelve marcado`} style={botonRechazo}>No, por ahora</button>
                      <button disabled={mailRechazando===k} onClick={e=>{e.stopPropagation(); mailRechazar(r,'definitivo');}}
                        title="No vuelve a salir (se puede recuperar en Rechazados)" style={{...botonRechazo,color:S.danger,borderColor:`${S.danger}55`}}>Nunca</button>
                    </>
                  )}
                  {r._added&&<span style={{fontSize:8,color:S.accent,fontWeight:700,flexShrink:0}}>✓ EN EL MANIFEST</span>}
                  {dup&&<span title="Pedido a dos distribuidores — llegará por duplicado" style={{fontSize:8,color:S.danger,fontWeight:700,flexShrink:0}}>⚠ DOBLE</span>}
                </div>);
              };
              return (
              <>
                <div style={{fontSize:10,color:S.muted,display:'flex',gap:14,flexWrap:'wrap',marginBottom:8,alignItems:'center'}}>
                  <span><b style={{color:S.accent}}>{ord.length}</b> pedidos</span>
                  <span><b style={{color:S.danger}}>{rest.length}</b> sin pedir</span>
                  <span><b style={{color:'#ff8800'}}>{antiguos.length}</b> pedidos sin alta</span>
                  <span><b style={{color:S.muted}}>{live.length}</b> ya en tienda</span>
                  <span><b style={{color:S.muted}}>{rechazados.length}</b> rechazados</span>
                  <span>· <b style={{color:S.text}}>{n}</b> seleccionados</span>
                  {mailRows.some(r=>r._added)&&<span>· <b style={{color:S.accent}}>{mailRows.filter(r=>r._added).length}</b> en el manifest</span>}
                  <button onClick={()=>setMailPick(Object.fromEntries(visibles.filter(r=>!r._added).map(r=>[rdKey(r.catno),true])))} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'2px 10px',borderRadius:2,fontFamily:'inherit'}}>Todos</button>
                  <button onClick={()=>setMailPick({})} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'2px 10px',borderRadius:2,fontFamily:'inherit'}}>Ninguno</button>
                  <button onClick={()=>{setMailRows(null);setMailPick({});}} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'2px 10px',borderRadius:2,fontFamily:'inherit'}}>Volver a parsear</button>
                </div>
                {(()=>{const d=mailRows.filter(r=>(r._ordSrcs||[]).length>1); return d.length>0&&(
                  <div style={{marginBottom:8,padding:'8px 12px',background:'#1a0000',border:`1px solid ${S.danger}66`,borderRadius:3,fontSize:10,color:S.danger,lineHeight:1.6}}>
                    <b>{d.length} pedido{d.length===1?'':'s'} por duplicado a dos distribuidores</b> — llegarán dos veces:
                    <div style={{marginTop:4,fontFamily:'monospace',fontSize:9,color:S.text}}>
                      {d.map(r=>`${r.catno} (${(r._ordSrcs||[]).join(' + ').toUpperCase()})`).join(' · ')}
                    </div>
                  </div>
                );})()}
                <div style={{maxHeight:520,overflowY:'auto',border:`1px solid ${S.border}`,borderRadius:3}}>
                  {ord.length>0&&<div style={{fontSize:8,color:S.accent,letterSpacing:1,textTransform:'uppercase',padding:'5px 8px',background:S.surf}}>Pedidos — marcados solos</div>}
                  {ord.map(fila)}
                  {rest.length>0&&<div style={{fontSize:8,color:S.danger,letterSpacing:1,textTransform:'uppercase',padding:'5px 8px',background:S.surf}}>Sin pedir — márcalos si los quieres</div>}
                  {rest.map(fila)}
                  {!visibles.length&&<div style={{fontSize:10,color:S.muted,padding:'14px 8px',textAlign:'center'}}>Nada nuevo: todo está ya en la tienda o rechazado.</div>}
                </div>
                {/* Pedidos de hace mas de 4 semanas que no estan en la tienda: ni
                    se marcan solos ni se ocultan solos. Salen de aqui al darlos de
                    alta o al rechazarlos. lib/preorder-rechazos.mjs */}
                {antiguos.length>0&&(
                  <details style={{marginTop:8,border:'1px solid #ff880066',borderRadius:3}}>
                    <summary style={{cursor:'pointer',padding:'6px 10px',fontSize:9,color:'#ff8800',letterSpacing:1,textTransform:'uppercase',fontWeight:700}}>
                      {antiguos.length} pedidos sin alta en la tienda <span style={{fontWeight:400,textTransform:'none',letterSpacing:0,color:S.muted}}>— pedidos hace más de {DIAS_PEDIDO_ANTIGUO} días y sin producto en Shopify; no se marcan solos</span>
                    </summary>
                    <div style={{maxHeight:320,overflowY:'auto'}}>{antiguos.map((r,i)=>fila(r,i,null,true))}</div>
                  </details>
                )}
                {live.length>0&&(
                  <details style={{marginTop:8,border:`1px solid ${S.border}`,borderRadius:3}}>
                    <summary style={{cursor:'pointer',padding:'6px 10px',fontSize:9,color:S.muted,letterSpacing:1,textTransform:'uppercase',fontWeight:700}}>
                      {live.length} ya en tienda <span style={{fontWeight:400,textTransform:'none',letterSpacing:0}}>— existen en Shopify por SKU; llegada de stock, no se importan</span>
                    </summary>
                    <div style={{maxHeight:260,overflowY:'auto'}}>{live.map(fila)}</div>
                  </details>
                )}
                {rechazados.length>0&&(
                  <details style={{marginTop:8,border:`1px solid ${S.border}`,borderRadius:3}}>
                    <summary style={{cursor:'pointer',padding:'6px 10px',fontSize:9,color:S.muted,letterSpacing:1,textTransform:'uppercase',fontWeight:700}}>
                      {rechazados.length} rechazados <span style={{fontWeight:400,textTransform:'none',letterSpacing:0}}>— {rechazados.filter(r=>r._estadoRechazo==='definitivo').length} nunca · {rechazados.filter(r=>r._estadoRechazo!=='definitivo').length} por ahora</span>
                    </summary>
                    <div style={{maxHeight:260,overflowY:'auto'}}>
                      {rechazados.map(r=>{
                        const k = rdKey(r.catno);
                        const def = r._estadoRechazo==='definitivo';
                        return (
                          <div key={k} style={{display:'flex',gap:8,alignItems:'center',padding:'5px 8px',borderLeft:`3px solid ${def?S.danger:'#ff8800'}`,borderBottom:`1px solid ${S.border}44`,minHeight:30}}>
                            <span style={{fontSize:10,color:S.muted,fontFamily:'monospace',width:104,flexShrink:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.catno}</span>
                            <span style={{fontSize:10,color:S.text,flex:1,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.artist ? `${r.artist} — ${r.title}` : r.title}</span>
                            <span style={{fontSize:8,fontWeight:700,flexShrink:0,color:def?S.danger:'#ff8800',textTransform:'uppercase',letterSpacing:1}}>{def?'Nunca':'Por ahora'}</span>
                            <span style={{fontSize:9,color:S.muted,flexShrink:0,whiteSpace:'nowrap'}}>{fechaCorta(r._rechazo.fecha)}{r._rechazo.distribuidor?` · ${r._rechazo.distribuidor.toUpperCase()}`:''}</span>
                            <button disabled={mailRechazando===k} onClick={()=>mailRecuperar(r)} style={{background:'none',border:`1px solid ${S.accent}66`,color:S.accent,cursor:'pointer',fontSize:8,padding:'2px 8px',borderRadius:2,fontFamily:'inherit',flexShrink:0}}>Recuperar</button>
                          </div>);
                      })}
                    </div>
                  </details>
                )}
                <div style={{marginTop:10}}>
  {mailLinking
                    ? (()=>{const pc = mailLinking.total ? Math.round((mailLinking.done/mailLinking.total)*100) : 0; return (
                      <div style={{padding:12,background:S.surf,borderRadius:3,border:`1px solid ${S.border}`}}>
                        <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
                          <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>BUSCANDO ENLACES DE PROMOPACK…</span>
                          <span style={{fontSize:10,color:S.muted}}>{mailLinking.done} / {mailLinking.total} · {pc}%</span>
                        </div>
                        <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden'}}>
                          <div style={{height:'100%',background:S.accent,width:`${pc}%`,transition:'width 0.3s'}} />
                        </div>
                        <div style={{fontSize:9,color:S.muted,marginTop:6}}>Solo de los que no tienes ya en la carpeta. No cierres la pestaña.</div>
                      </div>);})()
                    : n>0
                    ? <Btn ch={`+ Añadir ${n} al manifest`} onClick={mailAddPicked} full />
                    : <div style={{textAlign:'center',fontSize:9,color:S.muted,padding:'8px 0',border:`1px dashed ${S.border}`,borderRadius:2}}>Marca al menos un release</div>}
                </div>
              </>);
            })()}
          </div>
        </details>
      )}

      {/* Rubadub: the email IS the feed — no manifest file, no invoice */}
      {status==='idle'&&(
        <details style={{marginBottom:14,border:`1px solid ${S.border}`,borderRadius:4,background:S.bg}}>
          <summary style={{cursor:'pointer',padding:'8px 14px',fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',fontWeight:700}}>
            📧 Pegar un email a mano (Rubadub o Triple Vision)
          </summary>
          <div style={{padding:'0 14px 14px'}}>
            <p style={{fontSize:10,color:S.muted,lineHeight:1.6,margin:'0 0 10px'}}>
              Para un email suelto que no esté en el archivo. Pega el <b style={{color:S.text}}>HTML</b> (trae portada y enlace) o el texto plano; puedes pegar varios de golpe. El FX solo se aplica a Rubadub, que factura en libras — Triple Vision ya viene en euros. El margen lo sigue aplicando el tab.
            </p>
            <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:8,flexWrap:'wrap'}}>
              <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase'}}>GBP→EUR</span>
              <input type="number" step="0.01" min="0.01" value={rdFx} onChange={e=>setRdFx(Math.max(0.01,parseFloat(e.target.value)||1))} style={{width:64,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:12,fontFamily:'inherit',outline:'none',textAlign:'center'}} />
              <span style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase'}}>Fecha del email</span>
              <input type="date" value={rdDate} onChange={e=>setRdDate(e.target.value)} style={{background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
              <span style={{fontSize:9,color:S.muted}}>(decide el año de "Shipping 24th August")</span>
            </div>
            <textarea
              value={rdText}
              onChange={e=>setRdText(e.target.value)}
              onPaste={rdPaste}
              placeholder={'Pega aquí el email completo…\n\nPlease Pre-Order\nShipping 24th August\n\nArtist: Hot Towel\nTitle: Warm in Your Office EP\nLabel: Hot Towel Records\nCat: HT001\nFormat: 12" w / Full sleeve\nPrice: £8.99'}
              style={{width:'100%',minHeight:130,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'8px 10px',fontSize:11,fontFamily:'monospace',outline:'none',resize:'vertical',boxSizing:'border-box'}}
            />
            {rdText.trim()&&(
              <div style={{marginTop:6,fontSize:9,letterSpacing:0.5,color:rdIsHtml?S.accent:'#ff8800',display:'flex',alignItems:'center',gap:6}}>
                {rdIsHtml
                  ? <><b>HTML ✓</b> portada + Dropbox limpio</>
                  : <><b>Solo texto</b> — sin portada, y en los digests el enlace del ZIP llega corrupto</>}
                <span style={{color:S.muted}}>· {rdText.length.toLocaleString()} caracteres</span>
              </div>
            )}
            {rdPasteNote&&<div style={{marginTop:4,fontSize:9,color:'#ff8800',lineHeight:1.5}}>⚠ {rdPasteNote}</div>}
            <div style={{display:'flex',gap:8,marginTop:8,flexWrap:'wrap'}}>
              <button onClick={rdParse} disabled={!rdText.trim()} style={{background:rdText.trim()?S.accent:S.border,border:'none',color:rdText.trim()?'#080808':S.muted,cursor:rdText.trim()?'pointer':'default',fontSize:9,padding:'6px 16px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
                Parsear
              </button>
              {(rdText||rdPreview)&&<button onClick={()=>{setRdText('');setRdPreview(null);setRdChecked({});setRdError('');setRdPasteNote('');}} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'6px 12px',borderRadius:2,fontFamily:'inherit'}}>Limpiar</button>}
            </div>

            {rdError&&<div style={{marginTop:8,padding:8,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger}}>{rdError}</div>}

            {rdPreview&&(()=>{
              const nChecked = rdCheckedRows().length;
              const kind = rdPreview[0]._digest;
              return (
              <div style={{marginTop:10}}>
                <div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',marginBottom:6}}>
                  <span style={{fontSize:10,color:S.accent,fontWeight:700}}>
                    {rdPreview.length} release{rdPreview.length===1?'':'s'}
                    {' · '}
                    <span style={{color:nChecked?S.accent:'#ff8800'}}>{nChecked} marcada{nChecked===1?'':'s'}</span>
                  </span>
                  <button onClick={()=>rdSetAll(true)} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'3px 10px',borderRadius:2,fontFamily:'inherit'}}>Todos</button>
                  <button onClick={()=>rdSetAll(false)} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'3px 10px',borderRadius:2,fontFamily:'inherit'}}>Ninguno</button>
                </div>
                {kind==='shipping'&&(
                  <div style={{fontSize:9,color:'#ff8800',lineHeight:1.6,marginBottom:8,padding:'6px 10px',background:'#1a1000',border:'1px solid #ff880044',borderRadius:3}}>
                    Es un <b>digest de envíos</b>: catálogo de lo que ya sale hacia ti, no un pedido. Ninguno lleva <code style={{fontFamily:'monospace'}}>forthcoming</code> y nada viene marcado — marca solo lo que pediste.
                  </div>
                )}
                {rdPreview.map((r,i)=>(
                  <div key={i} onClick={()=>setRdChecked(c=>({...c,[r.catno]:!c[r.catno]}))} style={{border:`1px solid ${rdChecked[r.catno]?S.accent:r._warnings.length?'#ff8800':S.border}`,borderRadius:3,padding:'8px 10px',marginBottom:6,background:S.surf,opacity:rdChecked[r.catno]?1:0.55,cursor:'pointer',transition:'opacity 0.12s,border 0.12s'}}>
                    <div style={{display:'flex',gap:10,flexWrap:'wrap',alignItems:'baseline'}}>
                      <input type="checkbox" checked={!!rdChecked[r.catno]} onChange={()=>setRdChecked(c=>({...c,[r.catno]:!c[r.catno]}))} onClick={e=>e.stopPropagation()} style={{accentColor:S.accent,cursor:'pointer'}} />
                      <span style={{fontFamily:'monospace',fontSize:11,color:S.accent,fontWeight:700}}>{r.catno}</span>
                      <span style={{fontSize:11,color:S.text}}>{r.artist} — {r.title}</span>
                      <span style={{fontSize:9,color:S.muted}}>{r.label}</span>
                    </div>
                    <div style={{fontSize:9,color:S.muted,marginTop:4,display:'flex',gap:12,flexWrap:'wrap'}}>
                      <span>£{r._gbp ?? '—'} × {rdFx} = <b style={{color:S.text}}>€{r.dealerPrice ?? '—'}</b> dealer → <b style={{color:S.accent}}>€{r.dealerPrice!=null?(Math.max(9.99,Math.ceil(r.dealerPrice*(1+margin/100))-0.01)).toFixed(2):'—'}</b> con {margin}%</span>
                      <span>envío: {r.release||'—'}</span>
                      <span style={{color:r.forthcoming?S.accent:'#ff8800'}}>{r.forthcoming?'pre-order → forthcoming':'ya enviándose → SIN forthcoming'}</span>
                      <span>{r.zipUrl?'✓ Dropbox':'✗ sin ZIP'}</span>
                      <span>{r.coverUrl?'✓ portada':'✗ sin portada'}</span>
                    </div>
                    {r._warnings.map((w,j)=>(
                      <div key={j} style={{fontSize:9,color:'#ff8800',marginTop:3,lineHeight:1.5}}>⚠ {w}</div>
                    ))}
                  </div>
                ))}
                {/* Carpeta local: que ZIP hay ya en Drive y cuales faltan. Es la
                    pregunta que Eduardo hace de verdad — "¿qué me falta por
                    bajar?" — y antes solo se sabia procesando y viendo el hueco. */}
                <div style={{margin:'8px 0',padding:'8px 12px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:3}}>
                  {!zipDir ? (
                    <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
                      <button onClick={()=>zipDirConnect()} disabled={zipDirBusy}
                        style={{background:'none',border:`1px solid ${S.accent}`,color:S.accent,cursor:'pointer',fontSize:9,padding:'6px 14px',borderRadius:2,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
                        {zipDirBusy?'Leyendo…':'📁 Conectar carpeta de ZIPs'}
                      </button>
                      <span style={{fontSize:9,color:S.muted,lineHeight:1.5}}>
                        Elige <code style={{fontFamily:'monospace'}}>Houseonly.store/Assets</code> una vez. Se lee de ahí en vez de arrastrar.
                        {zipDirName&&<> · <span style={{color:'#ff8800'}}>{zipDirName}</span></>}
                      </span>
                    </div>
                  ) : (()=>{
                    const sel = mailRows.filter(r=>mailPick[rdKey(r.catno)]||r._added);
                    const hay = sel.filter(r=>zipDir.idx.has(rdKey(r.catno)));
                    const falta = sel.filter(r=>!zipDir.idx.has(rdKey(r.catno)));
                    return (
                    <>
                      <div style={{fontSize:10,color:S.muted,display:'flex',gap:14,flexWrap:'wrap',alignItems:'center'}}>
                        <span>📁 <b style={{color:S.text}}>{zipDirName}</b> · {zipDir.vistos} ZIP</span>
                        <span>✅ Ya tienes: <b style={{color:S.accent}}>{hay.length}</b></span>
                        <span>⚠ Faltan: <b style={{color:falta.length?'#ff8800':S.muted}}>{falta.length}</b></span>
                        <button onClick={()=>zipDirConnect()} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,padding:'2px 10px',borderRadius:2,fontFamily:'inherit'}}>Re-escanear</button>
                      </div>
                      {falta.length>0&&(
                        <div style={{marginTop:6,fontSize:9,color:'#ff8800',lineHeight:1.6}}>
                          Sin promopack en la carpeta — bájalos y vuelve a escanear:
                          <div style={{marginTop:3,display:'flex',flexWrap:'wrap',gap:4}}>
                            {falta.map(r=>{
                              // Sin enlace y de Triple Vision: su pagina de release
                              // si tiene el promopack, pero pide sesion. Se enlaza
                              // para que sea un clic y no una busqueda. Pasa sobre
                              // todo con lo anterior a que empezara el archivo de
                              // correos: sin email no hay tracker que seguir.
                              const portal = !r.zipUrl && (r.source === 'tv' || (r._ordSrcs||[]).includes('tv'))
                                ? `https://distribution.triplevision.nl/release/${encodeURIComponent(r.catno)}/` : '';
                              const contenido = <>{r.catno}{r.zipUrl?' ↓':portal?' ↗':''}</>;
                              const estilo = {background:S.surf,border:`1px solid ${r.zipUrl?S.accent:portal?'#ff8800':S.border}`,borderRadius:10,padding:'1px 8px',fontFamily:'monospace',color:r.zipUrl?S.accent:portal?'#ff8800':S.muted,textDecoration:'none'};
                              return portal
                                ? <a key={rdKey(r.catno)} href={portal} target="_blank" rel="noreferrer" title="Abrir en Triple Vision (necesitas tu sesión) y bajar el promopack" style={estilo}>{contenido}</a>
                                : <span key={rdKey(r.catno)} title={r.zipUrl?'tiene enlace: entra en "Bajar los ZIP"':'sin enlace conocido — búscalo a mano'} style={estilo}>{contenido}</span>;
                            })}
                          </div>
                          <div style={{color:S.muted,marginTop:4}}>
                            Los que llevan ↓ se bajan con el botón de abajo. Los ↗ abren su página en Triple Vision, donde con tu sesión sí está el promopack — suele pasar con lo anterior a julio, que no tiene email archivado. El resto hay que buscarlos a mano.
                          </div>
                        </div>
                      )}
                    </>);
                  })()}
                </div>

                {/* Bajar los ZIP de lo que ya esta en el manifest. Llama a la
                    MISMA downloadAllZips del tab — no hay una segunda descarga —
                    y de paso resuelve las portadas que faltan: las 50 de W&S no
                    estan en su confirmacion de pedido pero si dentro del ZIP. */}
                {(()=>{const conZip = mailRows.filter(r=>r._added && r.zipUrl).length;
                       const sinZip = mailRows.filter(r=>r._added && !r.zipUrl).length;
                       return (conZip>0||sinZip>0)&&(
                  <div style={{margin:'8px 0',padding:'8px 12px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:3}}>
                    <div style={{display:'flex',gap:10,alignItems:'center',flexWrap:'wrap'}}>
                      <button onClick={downloadAllZips} disabled={downloading||!conZip}
                        style={{background:conZip?'none':S.border,border:`1px solid ${conZip?S.accent:S.border}`,color:conZip?S.accent:S.muted,
                                cursor:conZip&&!downloading?'pointer':'default',fontSize:9,padding:'6px 14px',borderRadius:2,
                                letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
                        {downloading?`Bajando… ${downloadProgress}/${conZip}`:`↓ Bajar los ZIP (${conZip})`}
                      </button>
                      <span style={{fontSize:9,color:S.muted,lineHeight:1.5}}>
                        La portada de muchos discos solo está dentro del ZIP — sobre todo los de Word &amp; Sound,
                        cuya confirmación de pedido no lleva imagen.
                        {sinZip>0&&<> {sinZip} sin enlace de ZIP: ésos se bajan a mano.</>}
                      </span>
                    </div>
                    {downloadDone&&<div style={{fontSize:9,color:S.accent,marginTop:6}}>
                      ✓ {downloadStats.ok} bajados{downloadStats.missing?`, ${downloadStats.missing} sin ZIP todavía`:''}{downloadStats.failed?`, ${downloadStats.failed} fallaron`:''} — suéltalos en la zona de arriba
                    </div>}
                  </div>
                );})()}

                {/* Says what will actually enter, not what was parsed */}
                {nChecked>0
                  ? <Btn ch={`+ Añadir ${nChecked} al manifest`} onClick={rdAddToManifest} full />
                  : <div style={{textAlign:'center',fontSize:9,color:S.muted,padding:'8px 0',border:`1px dashed ${S.border}`,borderRadius:2}}>Marca al menos un release para añadirlo</div>}
              </div>
              );
            })()}
          </div>
        </details>
      )}

      {/* A manifest written to different field names loses price/date/ZIP in silence */}
      {ignoredKeys.length>0&&status==='idle'&&(
        <div style={{marginBottom:12,padding:'8px 14px',background:'#1a1000',border:'1px solid #ff880044',borderRadius:4,fontSize:10,color:'#ff8800',lineHeight:1.6}}>
          ⚠ Campos ignorados del manifest: <code style={{fontFamily:'monospace'}}>{ignoredKeys.join(', ')}</code>
          <div style={{color:S.muted,marginTop:3}}>No están en el esquema y se han descartado. Si ahí venían el precio, la fecha o el ZIP, las filas entrarán incompletas.</div>
        </div>
      )}

      {/* Reconciliation view */}
      {manifest.length>0&&status==='idle'&&(
        <div style={{marginBottom:12}}>
          <div style={{fontSize:10,color:S.muted,display:'flex',gap:16,flexWrap:'wrap',padding:'8px 14px',background:S.bg,border:`1px solid ${S.border}`,borderRadius:4,marginBottom:10}}>
            <span>Manifest: <b style={{color:S.text}}>{manifest.length}</b></span>
            <span>✅ Ready: <b style={{color:S.accent}}>{recon.ready.length}</b></span>
            <span>⚠ Need ZIP: <b style={{color:'#ff8800'}}>{recon.needZip.length}</b></span>
            <span>⚠ Orphan ZIP: <b style={{color:'#ff8800'}}>{recon.orphanZip.length}</b></span>
            {liveHandles===null
              ? <span style={{color:S.muted}}>⊘ Already live: <b>checking…</b></span>
              : (()=>{const n=[...recon.ready,...recon.needZip].filter(r=>r._alreadyLive).length; return <span>⊘ Ya en tienda: <b style={{color:n>0?'#ff8800':S.muted}}>{n}</b>{n>0?' (fuera del CSV)':''}</span>;})()
            }
          </div>

          {/* Same rule as the invoice importer: a record that already exists is
              a stock arrival, not an import. It never travels in the CSV — a
              matching row would overwrite the live product (Qty is set, not
              added; blank columns wipe cover and body) or duplicate it when the
              handles disagree — and it is never dropped quietly either. */}
          {(()=>{const live=[...recon.ready,...recon.needZip].filter(r=>r._alreadyLive); return live.length>0&&(
            <div style={{marginBottom:10,padding:'10px 14px',background:'#1a1000',border:'1px solid #ff880044',borderRadius:4}}>
              <div style={{fontSize:10,color:'#ff8800',fontWeight:700,marginBottom:4}}>
                {live.length} ya en tienda — llegada de stock: súmale inventario a mano
              </div>
              <div style={{fontSize:9,color:S.muted,lineHeight:1.6,marginBottom:6}}>
                Se quedan <b style={{color:S.text}}>fuera del CSV</b>. Añádeles el inventario en Shopify; la graduación del worker les quita <code style={{fontFamily:'monospace'}}>forthcoming</code> sola cuando toca.
              </div>
              <div style={{display:'flex',flexWrap:'wrap',gap:4}}>
                {live.map((m,i)=>(
                  <span key={i} style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:10,padding:'2px 8px',fontSize:9,fontFamily:'monospace',color:S.text}}>{m.catno}</span>
                ))}
              </div>
            </div>
          );})()}

          {/* Need-ZIP list: tell the operator exactly what to download */}
          {(()=>{const toGet = recon.needZip.filter(m => !m._alreadyLive && !excluded[m._catno || m.catno]); return toGet.length>0&&(
            <div style={{padding:'8px 14px',background:'#1a1200',border:`1px solid #ff880044`,borderRadius:4,marginBottom:10}}>
              <div style={{fontSize:9,color:'#ff8800',fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:6}}>Download these ZIPs ({toGet.length})</div>
              <div style={{display:'flex',flexDirection:'column',gap:4}}>
                {toGet.map((m,i)=>(
                  <div key={i} style={{fontSize:10,color:S.text,display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
                    <span style={{fontFamily:'monospace',color:'#ff8800'}}>{m.catno}</span>
                    <span style={{color:S.muted}}>{m.artist} — {m.title}</span>
                    {m.zipUrl&&<a href={m.zipUrl} target="_blank" rel="noreferrer" style={{fontSize:9,color:S.accent,textDecoration:'none',border:`1px solid ${S.border}`,borderRadius:2,padding:'2px 8px'}}>↓ ZIP link</a>}
                  </div>
                ))}
              </div>
            </div>
          );})()}

          {/* Orphan-ZIP list: ZIPs with no manifest entry */}
          {recon.orphanZip.length>0&&(
            <div style={{padding:'8px 14px',background:'#1a1200',border:`1px solid #ff880044`,borderRadius:4,marginBottom:10}}>
              <div style={{fontSize:9,color:'#ff8800',fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:6}}>ZIPs with no manifest entry ({recon.orphanZip.length})</div>
              <div style={{fontSize:10,color:S.muted}}>{recon.orphanZip.map(z=>z.catno).join(' · ')}</div>
              <div style={{fontSize:9,color:S.muted,marginTop:4}}>These need a manifest row (release date + price) before they can be listed.</div>
            </div>
          )}

          {/* Ready list: editable artist/title for messy feed values */}
          {recon.ready.length>0&&(
            <div style={{border:`1px solid ${S.border}`,borderRadius:4,overflow:'hidden',marginBottom:10}}>
              <div style={{fontSize:9,color:S.accent,fontWeight:700,letterSpacing:1,textTransform:'uppercase',padding:'8px 12px',background:S.bg}}>Ready to list ({recon.ready.length}) — edit artist/title if needed</div>
              <div style={{maxHeight:280,overflowY:'auto'}}>
                {recon.ready.map((m,i)=>{
                  const ov = edits[m.catno]||{};
                  const artistVal = ov.artist!=null?ov.artist:deriveArtist(m);
                  const titleVal  = ov.title!=null?ov.title:deriveTitle(m);
                  const previewPrice = (()=>{const dp=m.dealerPrice!=null?m.dealerPrice:0;let p=Math.ceil(dp*(1+margin/100))-0.01;if(p<9.99)p=9.99;return p.toFixed(2);})();
                  return (
                    <div key={i} style={{display:'flex',gap:8,alignItems:'center',padding:'7px 12px',borderTop:`1px solid ${S.border}`,flexWrap:'wrap'}}>
                      <span style={{fontFamily:'monospace',fontSize:10,color:S.accent,minWidth:90}}>{m.catno}</span>
                      <input value={artistVal} onChange={e=>setEdit(m.catno,'artist',e.target.value)} placeholder="Artist" style={{flex:1,minWidth:90,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                      <input value={titleVal} onChange={e=>setEdit(m.catno,'title',e.target.value)} placeholder="Title" style={{flex:1,minWidth:90,background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                      <span style={{fontSize:9,color:S.muted,minWidth:120}}>{formatExpected(addDays(m.release,14))}</span>
                      <span style={{fontSize:10,color:S.accent,fontWeight:700,minWidth:48,textAlign:'right'}}>€{previewPrice}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Margin + process */}
      {recon.ready.length>0&&status==='idle'&&(
        <div style={{display:'flex',gap:12,alignItems:'center',marginBottom:12,flexWrap:'wrap'}}>
          <div style={{display:'flex',alignItems:'center',gap:6}}>
            <span style={{fontSize:10,color:S.muted}}>Margin %</span>
            <input type="number" value={margin} onChange={e=>setMargin(parseFloat(e.target.value)||60)} style={{width:70,padding:'5px 8px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,color:S.text,fontFamily:'monospace',fontSize:12,textAlign:'center',outline:'none'}} />
          </div>
          <span style={{fontSize:9,color:S.muted}}>dealer €8.00 × {(1+margin/100).toFixed(2)} = €{(8*(1+margin/100)).toFixed(2)} → €{(Math.ceil(8*(1+margin/100))-0.01).toFixed(2)} (floor €9.99)</span>
          <div style={{flex:1}}/>
          <Btn ch={`📅 List ${recon.ready.length} pre-orders`} onClick={process} full />
        </div>
      )}

      {/* Progress */}
      {status==='processing'&&(
        <div style={{padding:14,background:S.bg,borderRadius:2,border:`1px solid ${S.border}`,marginBottom:12}}>
          <div style={{display:'flex',justifyContent:'space-between',marginBottom:6}}>
            <span style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1}}>LISTING PRE-ORDERS…</span>
            <span style={{fontSize:10,color:S.muted}}>{progress.done} / {progress.total} · {pct}%</span>
          </div>
          <div style={{height:3,background:S.border,borderRadius:2,overflow:'hidden',marginBottom:8}}>
            <div style={{height:'100%',background:S.accent,width:`${pct}%`,transition:'width 0.3s'}} />
          </div>
          {progress.current&&<div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>→ {progress.current}</div>}
        </div>
      )}

      {error&&<div style={{marginBottom:12,padding:10,background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:2,fontSize:10,color:S.danger}}>{error}</div>}

      {/* Results */}
      {status==='review'&&results.length>0&&(
        <div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,flexWrap:'wrap',gap:8}}>
            <div>
              <span style={{fontSize:11,color:S.accent,fontWeight:700}}>✓ {results.filter(r=>!excluded[r._catno]&&!r._alreadyLive).length} pre-orders</span>
              <span style={{fontSize:9,color:S.muted,marginLeft:10}}>
                {covered} covers · {withAudio} audio
                {errors>0?` · ${errors} errors`:''}
                {Object.values(excluded).filter(Boolean).length>0?` · ${Object.values(excluded).filter(Boolean).length} removed`:''}
              </span>
            </div>
            <Btn ch="⬇ Download Shopify CSV" onClick={downloadCSV} />
          </div>

          {esCsvDePruebas(results)&&(
            <div style={{padding:'8px 12px',background:'#1a1000',border:'1px solid #ff880077',borderRadius:4,marginBottom:12,fontSize:11,color:'#ff8800',fontWeight:700}}>
              CSV de pruebas: apunta a staging-audio/, no lo importes en Shopify.
            </div>
          )}
          {filasSinGenero(results, excluded, generoValido).length>0&&(
            <div style={{padding:'8px 12px',background:'#1a1000',border:'1px solid #ff880077',borderRadius:4,marginBottom:12,fontSize:10,color:'#ff8800',lineHeight:1.5}}>
              Falta el género de {filasSinGenero(results, excluded, generoValido).map(r=>r._catno).join(', ')} (el correo no lo trae, o el del distribuidor no es de la tienda). Elígelo en su tarjeta antes de generar el CSV.
            </div>
          )}
          {filasBloqueadas(results, excluded).length>0&&(
            <div style={{padding:'8px 12px',background:'#1a0000',border:`1px solid ${S.danger}66`,borderRadius:4,marginBottom:12,fontSize:10,color:S.danger,lineHeight:1.5}}>
              {filasBloqueadas(results, excluded).length} disco(s) de la bandeja sin su audio copiado: el CSV no se genera hasta excluirlos (✕) o volver a pulsar "List pre-orders".
            </div>
          )}

          <div style={{padding:'8px 12px',background:'#0a1200',border:`1px solid ${S.accent}33`,borderRadius:4,marginBottom:12,fontSize:9,color:S.muted,lineHeight:1.6}}>
            After uploading to Shopify admin (bulk product import, handle-matched), these appear in the <b style={{color:S.accent}}>Forthcoming</b> section automatically — stock 0, oversell on, "Expected" date = release + 14 days.
          </div>

          <datalist id="preorder-generos">{GENEROS_CANONICOS.map(g=><option key={g.id} value={g.label} />)}</datalist>
          <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(160px,1fr))',gap:8,maxHeight:500,overflowY:'auto',padding:4}}>
            {results.map((r,i)=>{
              const isOut = !!excluded[r._catno] || r._alreadyLive;
              return (
              <div key={i} style={{background:S.surf,border:`1px solid ${r._alreadyLive?'#ff8800':isOut?S.danger:r._error?S.danger:r._coverUrl?S.border:'#ff8800'}`,borderRadius:3,overflow:'hidden',opacity:isOut?0.4:1,transition:'opacity 0.15s'}}>
                <div style={{position:'relative',paddingBottom:'100%',background:'#1a1a2e'}}>
                  {r._coverUrl
                    ?<img src={r._coverUrl} alt="" style={{position:'absolute',inset:0,width:'100%',height:'100%',objectFit:'cover'}} onError={e=>e.target.style.display='none'} />
                    :<div style={{position:'absolute',inset:0,display:'flex',alignItems:'center',justifyContent:'center',fontSize:24}}>🎵</div>
                  }
                  {r._tracks?.length>0&&<div style={{position:'absolute',bottom:4,left:4,background:'rgba(0,0,0,0.75)',borderRadius:2,fontSize:8,color:S.accent,padding:'2px 6px'}}>▶ {r._tracks.length}</div>}
                  <div style={{position:'absolute',top:4,left:4,background:S.accent,borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>PRE-ORDER</div>
                  {r._alreadyLive
                    ? <div title="Already a live product — excluded from export" style={{position:'absolute',top:4,right:4,background:'#ff8800',border:'none',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700,lineHeight:1}}>ALREADY LIVE</div>
                    : <button title={isOut?'Restore':'Remove from CSV'} onClick={()=>setExcluded(p=>({...p,[r._catno]:!p[r._catno]}))} style={{position:'absolute',top:4,right:4,background:isOut?S.accent:'rgba(220,40,40,0.9)',border:'none',borderRadius:2,fontSize:9,color:'#fff',padding:'2px 6px',fontWeight:700,cursor:'pointer',fontFamily:'inherit',lineHeight:1}}>{isOut?'↺':'✕'}</button>
                  }
                  {r._error&&<div style={{position:'absolute',top:4,right:30,background:S.danger,borderRadius:2,fontSize:7,color:'#fff',padding:'2px 5px',fontWeight:700}}>{r._bloqueo&&!isOut?'BLOQUEA CSV':'ERR'}</div>}
                  {!r._coverUrl&&!r._error&&!r._alreadyLive&&<div style={{position:'absolute',top:4,right:30,background:'#ff8800',borderRadius:2,fontSize:7,color:'#080808',padding:'2px 5px',fontWeight:700}}>{r._zipFound?'NO IMG':'NO ZIP'}</div>}
                </div>
                <div style={{padding:'8px 8px 6px'}}>
                  <div style={{fontSize:9,color:S.muted,fontFamily:'monospace',marginBottom:2}}>{r._catno}</div>
                  <div style={{fontSize:10,fontWeight:700,color:S.text,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._title||r._catno}</div>
                  <div style={{fontSize:9,color:S.muted,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r._artist}</div>
                  <input value={r._genre||''} list="preorder-generos" placeholder={r._listen&&!isOut?'FALTA GÉNERO':'(no genre)'} onChange={e=>{const v=e.target.value;setResults(rs=>rs.map(x=>x._catno===r._catno?{...x,_genre:v}:x));}} style={{width:'100%',boxSizing:'border-box',marginTop:4,background:r._genre?'#0d0d0d':'#1a0d0d',border:`1px solid ${r._listen&&!isOut&&!generoValido(r._genre, r)?'#ff8800':r._genre?S.border:'#ff8800'}`,borderRadius:2,color:r._genre?S.accent:'#ff8800',fontSize:9,fontFamily:'inherit',padding:'3px 5px',outline:'none'}} />
                  {r._listen&&!isOut&&!generoValido(r._genre, r)&&<div style={{fontSize:8,color:'#ff8800',marginTop:2}}>{r._genre?'no es un género de la tienda':'falta el género'}: bloquea el CSV</div>}
                  <div style={{fontSize:8,color:S.muted,marginTop:3}}>{formatExpected(addDays(r._release,14))}</div>
                  <div style={{fontSize:10,color:S.accent,marginTop:2,fontWeight:700}}>€{r['Variant Price']}</div>
                  {r._error&&<div style={{fontSize:8,color:S.danger,marginTop:4,lineHeight:1.4}}>{r._error}</div>}
                </div>
              </div>
              );
            })}
          </div>

          <div style={{marginTop:14,display:'flex',justifyContent:'flex-end'}}>
            <Btn ch="⬇ Download Shopify CSV" onClick={downloadCSV} />
          </div>
        </div>
      )}
    </div>
  );
}

// ── ENTIDADES: ARTISTAS Y SELLOS (fase 2) ──────────────────────
// docs/entities.md. Tres vistas porque son tres problemas distintos y
// mezclarlos es lo que convierte 1348 filas en una tarde perdida:
//   Bulk   — un nombre suelto, nada que decidir. Llegan marcadas y se aprueban
//            en bloque. Son ~76 % de la cola.
//   Troceo — un campo con varios artistas dentro. Hay que partirlo.
//   Merge  — hay otra fila o entidad que se le parece. Puede ser la misma cosa
//            escrita de dos maneras, un sub-sello, o nada (AXIS / Axis Of
//            People son sellos distintos). Por eso lo mira una persona.
//
// Las entidades ya estan en produccion, asi que esto va al worker del entorno:
// VITE_WORKER_URL apunta al de staging en el preview de Pages y al de prod en
// produccion. Antes habia aqui una constante clavada al de staging, que era lo
// que permitia usar la cola desde un preview mientras la fase 1 no estaba
// desplegada.

// El recompute automatico al terminar un importer necesita el Bearer, y los
// importers no lo piden a nadie. Se guarda aqui cuando alguien conecta la
// pestaña Entidades y se borra al recargar. Si nadie la ha conectado en esta
// sesion, el recompute NO corre — y la pestaña lo dice, para que no sea una
// sorpresa silenciosa.
let entitiesSecret = '';

/**
 * Los tags de genero de un producto. LOS OCHO IMPORTERS PASAN POR AQUI, y es lo
 * unico que puede escribir un genero en un tag.
 *
 * El valor del distribuidor se trocea igual que siempre —"House / Techno" son
 * dos cosas— y cada parte pasa por resolveGenre(). Gana la primera por
 * prioridad del modulo, y sale UN tag canonico. Los subgeneros que decidimos
 * conservar (Detroit House, Techno - Dub…) se escriben ademas como tag plano,
 * porque nombran algo mas concreto y son dato real.
 *
 * Lo que no resuelve NO se escribe: se devuelve en `desconocidos` para que el
 * importer lo mande a la cola una sola vez por producto. Esa es la puerta que
 * impide que la proxima importacion vuelva a llenar el catalogo de "Dark D".
 *
 * Excepcion, ctx.libre (DBH, 2026-11-03): si no resuelve, el valor entero va
 * tal cual —genre:<pegado> (tagGeneroLibre) y el valor como tag plano, que es
 * su nombre legible— y no pasa por la cola.
 */
let pendientesDeCola = [];

function tagsDeGenero(valorCrudo, ctx = {}) {
  const partes = String(valorCrudo || '').split(/[\/,;|]/).map(x => x.trim()).filter(Boolean);
  const g = resolveGenre(partes);
  const libre = String(valorCrudo || '').trim();
  if (ctx.libre && !g && libre) return { tags: [tagGeneroLibre(libre), libre], desconocidos: [], resuelto: true };
  const subgeneros = partes.filter(x => clasificaValor(x) === 'conservar');
  const desconocidos = [...new Set(partes.filter(x => clasificaValor(x) === 'desconocido'))];
  const tags = g ? [g.tag, ...subgeneros] : [];
  // Una entrada por valor y producto, no una por trozo repetido.
  if (!ctx.libre) for (const v of desconocidos) {
    pendientesDeCola.push({ value: v, sku: String(ctx.sku || ''), title: String(ctx.title || '') });
  }

  return { tags: [...new Set(tags)], desconocidos, resuelto: !!g };
}

// ── COLUMNA DE GENERO POR DISCO ────────────────────────────────
// Un desplegable por fila, antes de procesar, en lugar de un campo "Genre" que
// se aplicaba a toda la tanda: eso era inventar el genero de todo lo que el
// distribuidor no traia. Pensado para cualquier importer:
//
//   const genero = useGeneroPorDisco();
//   genero.anotarCrudo(clave, valorDelDistribuidor)   // al leer SALESPAPER, API…
//   <SelectorGenero clave={clave} genero={genero} />   // en la fila
//   ...genero.tags(clave, valorDelDistribuidor, { sku, title })   // en process()
//
// Las opciones son los canonicos del modulo (genres.mjs) mas "sin genero". Si
// el valor del distribuidor resuelve, sale preseleccionado; si no, vacio. Lo
// elegido pasa por tagsDeGenero() como cualquier otro valor.
const GENERO_SIN = 'sin';
const GENEROS_CANONICOS = [...new Set(GENRES.map(g => g.seccion))].flatMap(generosDeSeccion);

// ¿Da un genero canonico de la tienda? (lo que tagsDeGenero convierte en tag).
function generoResuelve(valor) {
  return !!resolveGenre(String(valor || '').split(/[/,;|]/).map(x => x.trim()).filter(Boolean));
}

// ¿Puede ir al CSV? DBH va tal cual (tagGeneroLibre): le basta con traer uno.
// Subwax no trae genero y no se bloquea (2026-11-04): si se elige uno, mejor.
function generoValido(valor, fila) {
  if (fila?._source === 'subwax') return true;
  return fila?._source === 'dbh' ? !!String(valor || '').trim() : generoResuelve(valor);
}

function generoSugerido(crudo) {
  const partes = String(crudo || '').split(/[\/,;|]/).map(x => x.trim()).filter(Boolean);
  return resolveGenre(partes)?.id || '';
}

// eleccion: undefined = nadie ha tocado la fila; '' = vacio; GENERO_SIN; o un id.
function tagsGeneroElegido(eleccion, crudo, ctx = {}) {
  const sugerido = generoSugerido(crudo);
  // Sin tocar, o dejando lo sugerido: manda el valor del distribuidor, como
  // siempre — con sus subgeneros, y lo que no resuelva a la cola.
  if (eleccion === undefined || eleccion === sugerido) return tagsDeGenero(crudo, ctx).tags;
  // Se eligio otra cosa. Lo que el distribuidor trae y no resuelve va IGUAL a la
  // cola: es informacion sobre ese valor, no sobre la decision de este disco.
  if (crudo) tagsDeGenero(crudo, ctx);
  if (!eleccion || eleccion === GENERO_SIN) return [];
  const g = GENRES.find(x => x.id === eleccion);
  return g ? tagsDeGenero(g.label, ctx).tags : [];
}

function useGeneroPorDisco() {
  const [elegido, setElegido] = useState({});   // clave -> '' | GENERO_SIN | id
  const [crudos, setCrudos]   = useState({});   // clave -> valor del distribuidor ('' = leido, sin genero)
  const elegir = useCallback((k, v) => setElegido(p => ({ ...p, [k]: v })), []);
  const anotarCrudo = useCallback((k, crudo) =>
    setCrudos(p => (k in p && p[k] === crudo) ? p : { ...p, [k]: crudo || '' }), []);
  const reset = useCallback(() => { setElegido({}); setCrudos({}); }, []);
  return {
    elegir, anotarCrudo, reset,
    leido: (k) => k in crudos,
    crudo: (k) => crudos[k] || '',
    sugerido: (k) => generoSugerido(crudos[k]),
    valor: (k) => (k in elegido ? elegido[k] : generoSugerido(crudos[k])),
    tags: (k, crudo, ctx) => tagsGeneroElegido(elegido[k], crudo, ctx),
  };
}

function SelectorGenero({ clave, genero, disabled }) {
  const sugerido = genero.sugerido(clave);
  const crudo = genero.crudo(clave);
  const valor = genero.valor(clave);
  return (
    <span style={{display:'inline-flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
      <select value={valor} disabled={disabled} onChange={e => genero.elegir(clave, e.target.value)}
        style={{background:S.bg,border:`1px solid ${valor ? S.border : '#ff880066'}`,color:valor && valor !== GENERO_SIN ? S.text : S.muted,borderRadius:2,padding:'3px 6px',fontSize:10,fontFamily:'inherit',outline:'none'}}>
        <option value="">—</option>
        {GENEROS_CANONICOS.map(g => <option key={g.id} value={g.id}>{g.label}{g.id === sugerido ? ' ·' : ''}</option>)}
        <option value={GENERO_SIN}>sin género</option>
      </select>
      {crudo && !sugerido && <span title="No resuelve: va a la cola de géneros" style={{fontSize:9,color:'#ff8800'}}>“{crudo}” → cola</span>}
    </span>
  );
}

/**
 * La cola tiene que estar autenticada ANTES de empezar. Sin el secreto de admin
 * el importer generaria su CSV igual y los generos que no resuelvan se
 * perderian sin que nadie se entere. Mejor parar que dejar pasar tirando datos.
 */
function exigirColaAutenticada() {
  if (entitiesSecret) return;
  const aviso = 'La cola de generos no esta autenticada.\n\n' +
    'Abre la pestaña Entities y entra con el secreto de admin antes de importar.\n' +
    'Sin ella, los generos que no resuelvan se perderian sin aviso, y el CSV saldria sin ellos.';
  alert(aviso);
  throw new Error(aviso);
}

/**
 * Descarga el CSV de un importer — pero SOLO despues de que la cola confirme.
 *
 * El volcado va aqui, sincrono y antes del fichero, no en un temporizador: un
 * setTimeout vive en la pestaña, y cerrar el admin antes de que salte se
 * llevaba por delante los valores desconocidos sin decir nada. Si la cola
 * falla, no hay CSV: el error se ve y la importacion se repite.
 */
// ── COMPLETAR MEDIA (comun a los importers) ───────────────────
// Discos que ya estan en la tienda pero sin portada o sin audio: con lo que el
// importer ya subio a R2 (portada, MP3, prosa), el worker (?action=product-media)
// les pone SOLO lo que falta — imagen y/o <script id="tracks"> — sin tocar
// precio, inventario, tags ni estado. Un disco con portada y audio no se toca
// salvo "Forzar" confirmado. Uso:
//   <CompletarMediaPanel filas={[{sku, titulo, imageUrl, tracks, notasHtml}]} />
const MEDIA_ESTADOS = {
  'haria':      { label: 'le falta',       color: '#ff8800' },
  'completado': { label: 'completado',     color: '#c8ff00' },
  'completo':   { label: 'ya completo',    color: '#585858' },
  'sin-media':  { label: 'sin con qué',    color: '#ff8800' },
  'error':      { label: 'error',          color: '#ff4040' },
};

function CompletarMediaPanel({ filas }) {
  const [secreto] = useMailSecret();
  const [estados, setEstados] = useState({});    // sku -> resultado del worker
  const [permisos, setPermisos] = useState(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const clave = filas.map(f => `${f.sku}|${f.imageUrl}|${(f.tracks || []).length}`).join(',');

  const llamar = async (dry, items) => {
    const r = await fetchAdmin(`${WORKER_URL}?action=product-media`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dry, items: items.map(f => ({ sku: f.sku, imageUrl: f.imageUrl || '', tracks: f.tracks || [], notasHtml: f.notasHtml || '', forzar: !!f.forzar })) }),
    });
    const d = await r.json().catch(() => ({}));
    if (d.permisos) setPermisos(d.permisos);
    if (!r.ok) throw new Error(d.error || `El worker respondió ${r.status}`);
    setEstados(prev => ({ ...prev, ...Object.fromEntries((d.resultados || []).map(x => [x.sku, x])) }));
  };

  // Al aparecer: que tiene cada producto en Shopify (dry-run, no escribe).
  useEffect(() => {
    if (!secreto || !filas.length) return;
    let vivo = true;
    setBusy('leyendo'); setErr('');
    llamar(true, filas).catch(e => vivo && setErr(e.message)).finally(() => vivo && setBusy(''));
    return () => { vivo = false; };
  }, [clave, secreto]);   // eslint-disable-line react-hooks/exhaustive-deps

  const completar = async (items, forzar) => {
    if (busy || !items.length) return;
    const texto = items.map(f => `${f.sku}: ${(estados[f.sku]?.hara || []).join(', ') || (forzar ? 'sustituir portada y audio' : '')}`).join('\n');
    if (!window.confirm(`${forzar ? 'FORZAR — sustituir portada y audio de un disco que YA los tiene' : 'Completar media'} en Shopify (tienda real):\n\n${texto}\n\nSolo imagen y descripción; no toca precio, inventario, tags ni estado.`)) return;
    setBusy('real'); setErr('');
    try { await llamar(false, items.map(f => ({ ...f, forzar }))); }
    catch (e) { setErr(e.message); }
    setBusy('');
  };

  const pendientes = filas.filter(f => estados[f.sku]?.estado === 'haria');
  if (!filas.length) return null;
  return (
    <div style={{marginBottom:12,padding:'10px 14px',background:S.surf,border:`1px solid ${S.border}`,borderRadius:4}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:6}}>
        <div style={{fontSize:10,color:S.text,fontWeight:700}}>Media de los discos en tienda {busy==='leyendo'&&<span style={{color:S.muted,fontWeight:400}}>· comprobando en Shopify…</span>}</div>
        <Btn ch={busy==='real'?'Completando…':`Completar (${pendientes.length})`} onClick={()=>completar(pendientes, false)} disabled={!secreto||!!busy||!pendientes.length} />
      </div>
      {!secreto&&<div style={{fontSize:9,color:'#ff8800',marginBottom:6}}>Entra en el admin con el secreto para ver y completar la media.</div>}
      {permisos&&!permisos.write_products&&<div style={{fontSize:9,color:S.danger,marginBottom:6}}>La app de Admin del worker no tiene write_products: no se puede completar.</div>}
      {err&&<div style={{fontSize:10,color:S.danger,marginBottom:6}}>{err}</div>}
      <div style={{overflowX:'auto'}}>
        <table style={{width:'100%',borderCollapse:'collapse',fontSize:9}}>
          <tbody>
            {filas.map(f => {
              const x = estados[f.sku];
              const e = x ? (MEDIA_ESTADOS[x.estado] || MEDIA_ESTADOS.error) : null;
              const tieneMedia = !!f.imageUrl || (f.tracks || []).length > 0;
              const marca = (ok) => ok ? '✓' : '✗';
              return (
                <tr key={f.sku} style={{borderTop:`1px solid ${S.border}`}}>
                  <td style={{padding:'4px 8px 4px 0',fontFamily:'monospace',color:S.text,whiteSpace:'nowrap'}}>{f.sku}</td>
                  <td style={{padding:'4px 8px',color:S.muted,maxWidth:200,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={f.titulo}>{f.titulo}</td>
                  <td style={{padding:'4px 8px',color:S.muted,whiteSpace:'nowrap'}} title="En Shopify / en el ZIP del importer">
                    {x&&x.tieneImagen!==undefined?`Shopify: portada ${marca(x.tieneImagen)} audio ${marca(x.tieneAudio)}`:''}
                    <span> · ZIP: portada {marca(!!f.imageUrl)} · {(f.tracks||[]).length} pistas</span>
                  </td>
                  <td style={{padding:'4px 8px'}}>
                    {e&&<span style={{color:e.color,fontWeight:700,whiteSpace:'nowrap'}}>{e.label}</span>}
                    {x&&<span style={{color:S.muted}}>{x.hara?` ${x.hara.join(', ')}`:''}{x.hizo?` ${x.hizo.join(', ')}`:''}{x.motivo?` · ${x.motivo}`:''}</span>}
                  </td>
                  <td style={{padding:'4px 0 4px 8px',textAlign:'right',whiteSpace:'nowrap'}}>
                    {x?.estado==='haria'&&<button onClick={()=>completar([f], false)} disabled={!!busy} style={{background:'none',border:`1px solid ${S.accent}`,color:S.accent,cursor:busy?'default':'pointer',fontSize:8,padding:'2px 8px',borderRadius:2,fontFamily:'inherit'}}>Completar</button>}
                    {x?.estado==='completo'&&tieneMedia&&<button onClick={()=>completar([f], true)} disabled={!!busy} title="Sustituir portada y audio aunque ya los tenga" style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:busy?'default':'pointer',fontSize:8,padding:'2px 8px',borderRadius:2,fontFamily:'inherit'}}>Forzar…</button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── CSV DE UNA FACTURA → LIBRO DE STOCK (comun) ───────────────
// Antes de descargar el CSV de una FACTURA, se anota en el libro de stock
// (?action=stock-csv) que esa factura ya dio cantidad a esos SKUs. Asi, si luego
// un disco aparece "en tienda" y se pulsa Add stock con la misma factura, sale
// "ya aplicado" en vez de sumar otra vez (MEOW01, 16-09). Devuelve true si se
// puede descargar: anotado, o el usuario acepta seguir sin anotar.
// Presupuestos y documentos sin numero no se anotan: no son la llegada.
async function anotarCsvEnLibroDeStock({ documento, source, filas }) {
  if (!documento || documento.tipo === 'presupuesto' || !documento.numero || !filas.length) return true;
  const items = filas.map(r => ({ sku: String(r['Variant SKU'] || '').trim(), delta: parseInt(r['Variant Inventory Qty'], 10) || 0 }))
    .filter(i => i.sku);
  try {
    const r = await fetchAdmin(`${WORKER_URL}?action=stock-csv`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invoice: documento.numero, source, items }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `el worker respondió ${r.status}`);
    return true;
  } catch (e) {
    return window.confirm(`No se pudo anotar el documento ${documento.numero} en el libro de stock (${e.message}).\n\n` +
      `Si descargas igualmente y luego estos discos aparecen "en tienda", Add stock podría volver a sumar su cantidad.\n\n¿Descargar el CSV de todas formas?`);
  }
}

// ── ADD STOCK (comun a los importers) ─────────────────────────
// Llegada de una factura a discos que YA son productos en la tienda: se suma el
// inventario por el worker (?action=stock-add) en vez de mandarlos en el CSV,
// que FIJA la cantidad y borraria el saldo de oversell. El worker registra que
// factura sumo que SKU, asi que pulsar dos veces con la misma factura no suma
// dos veces — lo dice. Uso:
//   <AddStockPanel filas={[{sku, delta, titulo}]} documento={{tipo, numero}} source="rd" />
// `sku` tiene que ser el SKU exacto de Shopify (fetchLiveHandles().skuReal).
const STOCK_ESTADOS = {
  'sumaria':     { label: 'sumaría',       color: S.text },
  'sumado':      { label: 'sumado',        color: '#c8ff00' },
  'ya-aplicado': { label: 'ya aplicado',   color: '#585858' },
  'en-curso':    { label: 'intento sin cerrar', color: '#ff8800' },
  'error':       { label: 'error',         color: '#ff4040' },
};

// Lo que el worker dice del barcode de cada linea (stock-add.ts).
const BARCODE_ESTADOS = { pondria: 'se pondría', puesto: 'puesto', 'ya-tiene': 'ya tenía (no se toca)', error: 'error' };

function AddStockPanel({ filas, documento, source }) {
  const [secreto] = useMailSecret();
  const [numero, setNumero] = useState(documento?.numero || '');
  useEffect(() => { setNumero(documento?.numero || ''); }, [documento?.numero]);
  const [busy, setBusy] = useState('');
  const [resp, setResp] = useState(null);     // respuesta del worker
  const [err, setErr] = useState('');
  const esFactura = documento?.tipo !== 'presupuesto';
  const ref = numero.trim().toUpperCase();
  const listo = !!filas.length && !!ref && esFactura && !!secreto;

  const lanzar = async (dry, items) => {
    if (!listo || busy) return;
    if (!dry && !window.confirm(`Sumar inventario en Shopify (tienda real) para ${items.length} disco(s) con el documento ${ref}?\n\n` +
        items.map(i => `${i.sku}: +${i.delta}`).join('\n'))) return;
    setBusy(dry ? 'dry' : 'real'); setErr('');
    try {
      const r = await fetchAdmin(`${WORKER_URL}?action=stock-add`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        // barcode: el EAN de la factura, si lo trae. El worker solo lo pone si la
        // variante no tiene ninguno y la suma de stock ha ido bien.
        body: JSON.stringify({ invoice: ref, source, dry, items: items.map(({ sku, delta, barcode }) => (barcode ? { sku, delta, barcode } : { sku, delta })) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setErr(d.error || `El worker respondió ${r.status}`); if (d.permisos) setResp({ permisos: d.permisos, resultados: [] }); }
      else setResp(d);
    } catch (e) { setErr(e.message); }
    setBusy('');
  };

  const porSku = new Map((resp?.resultados || []).map(x => [x.sku, x]));
  const fmt = (x) => (x.antes != null && x.despues != null) ? `${x.antes} → ${x.despues}` : '';
  return (
    <div style={{marginBottom:12,padding:'10px 14px',background:'#1a1000',border:'1px solid #ff880044',borderRadius:4}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:6}}>
        <div style={{fontSize:10,color:'#ff8800',fontWeight:700}}>{filas.length} ya en tienda — llegada de stock</div>
        <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
          <span style={{fontSize:9,color:S.muted}}>{documento?.etiqueta || 'factura'}</span>
          <input value={numero} onChange={e=>setNumero(e.target.value)} placeholder={documento?.placeholder || 'nº de factura'} style={{width:110,background:S.bg,border:`1px solid ${ref?S.border:'#ff880066'}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'monospace',outline:'none'}} />
          <Btn ch={busy==='dry'?'Simulando…':'Simular (dry-run)'} variant="ghost" onClick={()=>lanzar(true, filas)} disabled={!listo||!!busy} />
          <Btn ch={busy==='real'?'Sumando…':`Add stock (${filas.length})`} onClick={()=>lanzar(false, filas)} disabled={!listo||!!busy} />
        </div>
      </div>
      <div style={{fontSize:9,color:S.muted,lineHeight:1.6,marginBottom:6}}>
        Fuera del CSV (fijaría la cantidad y borraría el saldo de oversell). Se <b style={{color:S.text}}>suma</b> el inventario en Shopify; la misma factura no suma dos veces.
        {!esFactura&&<b style={{color:'#ff8800'}}> Esto es un presupuesto: el stock se suma con la factura.</b>}
        {!secreto&&<b style={{color:'#ff8800'}}> Entra en el admin con el secreto para poder sumar.</b>}
      </div>
      {resp?.permisos&&(
        <div style={{fontSize:9,color:resp.permisos.write_inventory?S.muted:S.danger,marginBottom:6}}>
          App de Admin del worker: write_inventory {resp.permisos.write_inventory?'✓':'✗ FALTA'} · read_inventory {resp.permisos.read_inventory?'✓':'✗'} · read_locations {resp.permisos.read_locations?'✓':'✗'}
          {resp.ubicacion?.name?` · ubicación: ${resp.ubicacion.name}`:''}{resp.dry?' · simulación, no se ha tocado nada':''}
        </div>
      )}
      {err&&<div style={{fontSize:10,color:S.danger,marginBottom:6}}>{err}</div>}
      <div style={{overflowX:'auto'}}>
        <table style={{width:'100%',borderCollapse:'collapse',fontSize:9}}>
          <tbody>
            {filas.map(f => {
              const x = porSku.get(f.sku);
              const e = x ? (STOCK_ESTADOS[x.estado] || STOCK_ESTADOS.error) : null;
              return (
                <tr key={f.sku} style={{borderTop:`1px solid ${S.border}`}}>
                  <td style={{padding:'4px 8px 4px 0',fontFamily:'monospace',color:S.text,whiteSpace:'nowrap'}}>{f.sku}</td>
                  <td style={{padding:'4px 8px',color:S.muted,maxWidth:220,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={f.titulo}>{f.titulo}</td>
                  <td style={{padding:'4px 8px',color:S.text,whiteSpace:'nowrap'}}>+{f.delta}</td>
                  <td style={{padding:'4px 8px'}}>
                    {e&&<span style={{color:e.color,fontWeight:700,whiteSpace:'nowrap'}}>{e.label}</span>}
                    {x&&<span style={{color:S.muted}}>{fmt(x)?` ${fmt(x)}`:''}{x.aplicadoEn&&x.estado==='ya-aplicado'?` · ${x.aplicadoEn.slice(0,16).replace('T',' ')}`:''}{x.motivo?` · ${x.motivo}`:''}{x.barcode?` · barcode ${BARCODE_ESTADOS[x.barcode] || x.barcode}${x.barcodeMotivo?` (${x.barcodeMotivo})`:''}`:''}</span>}
                  </td>
                  <td style={{padding:'4px 0 4px 8px',textAlign:'right'}}>
                    <button onClick={()=>lanzar(false, [f])} disabled={!listo||!!busy} title="Sumar solo este disco" style={{background:'none',border:`1px solid ${S.border}`,color:listo?S.text:S.muted,cursor:listo&&!busy?'pointer':'default',fontSize:8,padding:'2px 8px',borderRadius:2,fontFamily:'inherit',whiteSpace:'nowrap'}}>solo este</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ── DISCOS YA EN TIENDA (comun a los importers) ──────────────
// Cada importer marca `_alreadyLive` en sus filas con el catalogo vivo. Esas
// filas NO viajan en el CSV (fijaria la cantidad y pisaria el producto): se
// suman con Add stock y se completan con Completar media. Filas con las claves
// de siempre: _catno, _title, _artist, _coverUrl, _tracks, 'Variant Inventory
// Qty', 'Body (HTML)'.
//
// Si la consulta del catalogo falla no se bloquea el import, pero se dice: sin
// ella el CSV puede llevar discos que ya existen.
// Lo pedido desde la bandeja (decision pedir / pedido) para los catnos de una
// factura: rdKey(catno) → disco. Sin secreto de admin no se consulta (el importer
// sigue igual, con sus ZIP). Nunca lanza.
async function pedidosDeBandeja(catnos) {
  const out = { mapa: new Map(), aviso: '' };
  const lista = [...new Set(catnos.filter(Boolean))];
  if (!lista.length) return out;
  if (!(entitiesSecret || mailSecretStore.v)) { out.aviso = 'sin secreto de admin: no se miró la bandeja de escucha'; return out; }
  try {
    for (let i = 0; i < lista.length; i += 100) {
      const r = await fetchAdmin(`${WORKER_URL}?action=listen-list&claves=${encodeURIComponent(lista.slice(i, i + 100).join(','))}`);
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      for (const it of d.items || []) if (it.decision === 'pedir' || it.decision === 'pedido') out.mapa.set(rdKey(it.catno), it);
    }
  } catch (e) { out.aviso = `no se pudo leer la bandeja de escucha (${e.message})`; }
  return out;
}

async function cargarEnTienda() {
  try { return await fetchLiveHandles(); }
  catch (e) { const s = new Set(); s.skuReal = new Map(); s.error = e?.message || 'error'; return s; }
}
const estaEnTienda = (live, catno) => !!live && live.has(rdKey(catno));

// Tag del sello. Shopify separa los tags por comas: "Dance, Shake, Swing!"
// entraba como tres tags (label:Dance, Shake, Swing!). La coma pasa a espacio.
const tagSello = (label) => `label:${String(label || '').replace(/\s*,\s*/g, ' ').replace(/\s+/g, ' ').trim()}`;

// El numero de un documento como clave del libro de stock ("962/2026" no vale).
const claveDocumento = (prefijo, numero) =>
  numero ? `${prefijo}-${String(numero).toUpperCase().replace(/[^A-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')}` : '';

function EnTiendaBloque({ results, live, documento, source }) {
  const liveRows = results.filter(r => r._alreadyLive);
  // El SKU tal cual esta en Shopify: el worker no adivina.
  const skuDe = (r) => live?.skuReal?.get(rdKey(r._catno)) || r._catno;
  const titulo = (r) => `${r._artist ? r._artist + ' — ' : ''}${r._title || ''}`;
  return (<>
    {live?.error&&(
      <div style={{marginBottom:10,padding:'8px 12px',background:'#1a0000',border:`1px solid ${S.danger}44`,borderRadius:4,fontSize:10,color:S.danger}}>
        No se pudo comprobar qué discos ya están en la tienda ({live.error}). El CSV puede llevar discos que ya existen: vuelve a procesar antes de importarlo.
      </div>
    )}
    {liveRows.length>0&&(<>
      <AddStockPanel source={source} documento={documento}
        filas={liveRows.map(r => ({ sku: skuDe(r), delta: parseInt(r['Variant Inventory Qty'], 10) || 0, titulo: titulo(r), barcode: r._ean || '' })).filter(f => f.delta > 0)} />
      <CompletarMediaPanel
        filas={liveRows.map(r => ({ sku: skuDe(r), titulo: titulo(r), imageUrl: r._coverUrl || '', tracks: r._tracks || [],
          notasHtml: String(r['Body (HTML)'] || '').replace(/<script[^>]*id="tracks"[^>]*>[\s\S]*?<\/script>/gi, '') }))} />
    </>)}
  </>);
}

function BotonCsvImporter({ results, onClick }) {
  const n = results.filter(r => !r._alreadyLive).length;
  if (n > 0) return <Btn ch={`⬇ Download Shopify CSV (${n})`} onClick={onClick} />;
  return <span style={{fontSize:9,color:S.muted,maxWidth:360,lineHeight:1.5}} title="El CSV solo crea productos nuevos">Sin CSV: los {results.length} discos ya están en la tienda. Para ellos, Add stock y Completar media.</span>;
}

async function descargarCsvDeImporter(contenido, nombreFichero, source, opciones = {}) {
  const r = await volcarColaDeGeneros(source);
  if (!r.ok) {
    const msg = `La cola de generos no confirmo (${r.motivo}). NO se ha generado el CSV: ` +
      `${r.productos} valor(es) desconocidos se habrian perdido. Autentica la pestaña Entities y repite.`;
    alert(msg);
    throw new Error(msg);
  }
  const blob = new Blob([(opciones.bom ? '\ufeff' : '') + contenido], { type: opciones.tipo || 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nombreFichero;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
  if (r.valores) console.log(`[generos] ${r.valores} valor(es) a la cola: ${(r.lista || []).join(', ')}`);
  return r;
}

/**
 * Vuelca a la cola lo acumulado y devuelve el resumen.
 */
async function volcarColaDeGeneros(source) {
  const lote = pendientesDeCola;
  pendientesDeCola = [];
  if (!lote.length) return { valores: 0, productos: 0, ok: true };
  const valores = [...new Set(lote.map(x => x.value))];
  const r = await mandarGenerosALaCola(lote, source);
  // Si no salio, el lote vuelve al buffer: reintentar la descarga tiene que
  // poder mandarlo, y vaciarlo aqui seria perder lo mismo que se quiere salvar.
  if (!r.ok) pendientesDeCola = [...lote, ...pendientesDeCola];
  return { valores: valores.length, productos: lote.length, lista: valores, ...r };
}

/**
 * Manda a la cola lo que no resolvio. Sin secreto de admin no hay cola: se
 * avisa y se sigue —el producto entra sin genero, que es correcto— pero el
 * valor se pierde, asi que el importer debe decirlo en pantalla.
 */
async function mandarGenerosALaCola(valores, source) {
  if (!valores.length) return { ok: true, enviados: 0 };
  if (!entitiesSecret) return { ok: false, motivo: 'sin secreto de admin', enviados: 0 };
  try {
    const r = await fetch(`${WORKER_URL}?action=genre-review-add`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${entitiesSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, values: valores }),
    });
    if (!r.ok) return { ok: false, motivo: `HTTP ${r.status}`, enviados: 0 };
    const d = await r.json();
    return { ok: true, enviados: d.anadidos || 0 };
  } catch (e) {
    return { ok: false, motivo: 'red', enviados: 0 };
  }
}

async function recomputeEntitiesQueue(secretOverride) {
  const sec = secretOverride || entitiesSecret;
  if (!sec) return { ran: false, reason: 'no secret: connect the Entities tab' };
  const out = { ran: true, artist: 0, label: 0, candidates: 0 };
  for (const kind of ['artist', 'label']) {
    let cursor = null;
    for (let i = 0; i < 60; i++) {
      const r = await fetch(`${WORKER_URL}?action=entity-review-recompute`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${sec}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, limit: 150, cursor }),
      });
      if (!r.ok) return { ran: true, error: `${kind}: HTTP ${r.status}` };
      const d = await r.json();
      out[kind] += d.updated || 0;
      out.candidates += d.withCandidates || 0;
      if (!d.hasMore) break;
      cursor = d.cursor;
    }
  }
  return out;
}

// ── EL SLUG DE ENTIDAD EN EL CSV (fase 4) ──────────────────────
// Las cabeceras y el formato del valor NO se escriben aqui: salen del mismo
// modulo que usan el script de definiciones y el backfill. Antes esto habria
// sido un "MUST mirror" con dos literales copiados; Vite resuelve el .ts del
// worker, asi que no hay espejo que se pueda desincronizar. Y si se
// desincronizara, Shopify no daria ningun error: importaria el metafield a
// ningun sitio.

/** Una llamada por cada 100 valores, no una por fila. */
async function resolveEntityRaws(kind, items, secret) {
  const out = new Map();
  for (let i = 0; i < items.length; i += 100) {
    const r = await fetch(`${WORKER_URL}?action=entity-resolve`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, source: 'importer', items: items.slice(i, i + 100) }),
    });
    if (!r.ok) throw new Error(`${kind}: HTTP ${r.status}`);
    const d = await r.json();
    // Lo que no resuelve —'review' o 'ignored'— vuelve con slugs vacios y se
    // queda como celda vacia. El producto sube igual: una importacion NO espera
    // a la cola de revision.
    for (const res of d.results || []) out.set(res.raw, res.slugs || []);
  }
  return out;
}

/**
 * Añade a cada fila del CSV las dos columnas de metafield con el slug canonico.
 *
 * `opts.labelOf` existe porque no todos los importers guardan el sello en el
 * mismo sitio: el de pre-orders lo lleva en `_label` y monta los tags al
 * escribir el fichero.
 *
 * NUNCA lanza. Si no hay Bearer o el worker falla, devuelve las filas tal cual
 * y el motivo: un importador que deja de funcionar porque falta el token de una
 * funcion accesoria es peor que un CSV sin metafield.
 */
async function withEntityColumns(rows, opts = {}) {
  const out = { rows, reason: '', resolved: 0, pending: 0 };
  if (!rows || !rows.length) return out;
  if (!entitiesSecret) {
    out.reason = 'the Entities tab is not connected in this session (no Bearer)';
    return out;
  }

  const vendorOf = opts.vendorOf || (r => r['Vendor']);
  const labelOf  = opts.labelOf  || (r => labelFromTags(r['Tags']));

  try {
    const artists = [], labels = [];
    const seenA = new Set(), seenL = new Set();
    for (const r of rows) {
      const ctx = { handle: r['Handle'] || '', title: r['Title'] || '' };
      const v = String(vendorOf(r) || '').trim();
      if (v && !seenA.has(v)) { seenA.add(v); artists.push({ raw: v, context: ctx }); }
      const l = String(labelOf(r) || '').trim();
      if (l && !seenL.has(l)) { seenL.add(l); labels.push({ raw: l, context: ctx }); }
    }

    const aMap = await resolveEntityRaws('artist', artists, entitiesSecret);
    const lMap = await resolveEntityRaws('label', labels, entitiesSecret);

    out.rows = rows.map(r => {
      const a = aMap.get(String(vendorOf(r) || '').trim()) || [];
      const l = lMap.get(String(labelOf(r) || '').trim()) || [];
      if (a.length) out.resolved++; else out.pending++;
      return { ...r, ...entityCsvColumns(a, l) };
    });
    console.log(`[entidades] CSV: ${out.resolved} filas con slug de artista, ${out.pending} pendientes de la cola`);
  } catch (e) {
    out.rows = rows;
    out.reason = e?.message || String(e);
  }
  return out;
}

/**
 * Variante para el importer que construye el CSV como array de arrays en vez de
 * como objetos por fila. Mismo contrato: si algo falla, devuelve lo que habia.
 */
async function withEntityColumnsArray(cols, rows) {
  const vi = cols.indexOf('Vendor'), ti = cols.indexOf('Tags');
  const asObjects = rows.map(row => ({
    Handle: row[0], Title: row[1],
    Vendor: vi >= 0 ? row[vi] : '',
    Tags:   ti >= 0 ? row[ti] : '',
  }));
  const ent = await withEntityColumns(asObjects);
  const A = csvHeader('artist'), L = csvHeader('label');
  if (ent.reason || !ent.rows.length || !(A in ent.rows[0])) {
    return { cols, rows, reason: ent.reason };
  }
  return {
    cols: [...cols, A, L],
    rows: rows.map((row, i) => [...row, ent.rows[i][A] || '', ent.rows[i][L] || '']),
    reason: '',
  };
}

/** Lo llaman los importers al terminar. Silencioso si no hay secreto. */
function autoRecomputeEntities(tag) {
  if (!entitiesSecret) return;
  recomputeEntitiesQueue()
    .then(r => console.log(`[entidades] recompute tras ${tag}:`, r))
    .catch(e => console.log(`[entidades] recompute tras ${tag} fallo:`, e?.message || e));
}

const WHY_EN = {
  candidates: 'has candidate',
  multi: 'multi-artist',
  truncated: 'truncated',
  parens: 'parentheses',
  va: 'various / unknown',
};

function EntitiesPanel() {
  const [secret, setSecret]   = useState(() => mailSecretStore.v);   // el del login del admin
  const [authed, setAuthed]   = useState(false);
  const [view, setView]       = useState('bulk');
  const [kindTab, setKindTab] = useState('artist');
  const [rows, setRows]       = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy]       = useState(false);
  const [error, setError]     = useState('');
  const [msg, setMsg]         = useState('');
  const [sel, setSel]         = useState({});
  const [disp, setDisp]       = useState({});
  const [parts, setParts]     = useState({});
  const [choice, setChoice]   = useState({});
  const [progress, setProgress] = useState(null);   // {done,total} mientras se aprueba
  // Entidades ya aprobadas, para renombrarlas. Se cargan al abrir la vista.
  const [gen, setGen]         = useState([]);    // la cola de generos
  const [ents, setEnts]       = useState(null);
  const [entsBusy, setEntsBusy] = useState(false);
  const [entQ, setEntQ]       = useState('');
  const [entEdit, setEntEdit] = useState(null);   // {slug, value}
  const [linkCounts, setLinkCounts] = useState(null);   // {total, artist, label} de la vista Links

  // Las entidades se cargan al abrir su vista. El hook va aqui arriba, antes
  // del gate del secreto: detras del return temprano cambiaria el numero de
  // hooks al autenticarse.
  useEffect(() => { if (view === 'ents' && authed && !ents && !entsBusy) loadEntities(); }, [view, authed]);   // eslint-disable-line

  const rk = r => `${r.kind}:${r.norm}`;
  const hdrs = sec => ({ 'Authorization': `Bearer ${sec || secret}`, 'Content-Type': 'application/json' });

  async function loadAll(sec) {
    const useSecret = sec ?? secret;
    setLoading(true); setError(''); setMsg('');
    try {
      const all = [];
      for (const kind of ['artist', 'label']) {
        let cursor = null;
        for (let i = 0; i < 60; i++) {
          const qs = `&kind=${kind}&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
          const r = await fetch(`${WORKER_URL}?action=entity-review-list${qs}`, {
            headers: { 'Authorization': `Bearer ${useSecret}` },
          });
          if (r.status === 401) { setError('Unauthorized — check the secret.'); setAuthed(false); setLoading(false); return; }
          if (!r.ok) { setError(`List failed (HTTP ${r.status})`); setLoading(false); return; }
          const d = await r.json();
          for (const rec of (d.records || [])) all.push({ ...rec, kind });
          if (!d.hasMore || !d.cursor) break;
          cursor = d.cursor;
        }
      }
      all.sort((a, b) => (b.count || 0) - (a.count || 0));
      setRows(all);
      // La cola de generos va aparte: se revisa igual pero no son entidades.
      try {
        const rg = await fetch(`${WORKER_URL}?action=entity-review-list&kind=genre&limit=500`, { headers: { 'Authorization': `Bearer ${useSecret}` } });
        if (rg.ok) { const dg = await rg.json(); setGen((dg.records || []).sort((x, y) => (y.count || 0) - (x.count || 0))); }
      } catch { /* la cola de generos no puede tumbar la de entidades */ }
      setAuthed(true);
      entitiesSecret = useSecret;   // arma el recompute automatico de los importers
      // Precarga: display propuesto y partes propuestas, editables por fila.
      const d0 = {}, p0 = {}, s0 = {};
      for (const r of all) {
        const k = `${r.kind}:${r.norm}`;
        d0[k] = r.proposal?.parts?.[0]?.display || r.raw;
        p0[k] = (r.proposal?.parts || []).map(x => x.display);
        // Las bulk llegan marcadas, PERO no las de display automatico: ese
        // nombre no sale de ninguna grafia real sino de aplicar Title Case, y
        // eso destroza los acronimos — 'CV313' se convierte en 'Cv313'. Son
        // ~193 de 1060, demasiadas para colarlas en el monton de un clic.
        if (r.bucket === 'bulk' && !r.proposal?.displayAuto) s0[k] = true;
      }
      setDisp(d0); setParts(p0); setSel(s0);
    } catch (e) {
      setError(`Network error: ${e.message}`);
    }
    setLoading(false);
  }

  // Cada vista se parte ademas por rol. Artistas y sellos son trabajos
  // distintos —un sello no se trocea nunca, un artista si— y verlos juntos
  // obliga a cambiar de cabeza en cada fila. Las listas sin sufijo son el
  // total, que es lo que cuentan las pestañas; las *K son la sub-pestaña
  // activa, que es sobre lo que actuan los botones.
  const ofKind = list => list.filter(r => r.kind === kindTab);

  const bulkAll = rows.filter(r => r.bucket === 'bulk');
  // Dentro de Bulk hay dos cosas distintas y conviene no mezclarlas: nombres
  // que vienen tal cual del catalogo, y nombres que nos hemos inventado
  // aplicando Title Case porque no habia ninguna grafia decente.
  const bulk   = bulkAll.filter(r => !r.proposal?.displayAuto);
  const bulkAuto = bulkAll.filter(r => r.proposal?.displayAuto);
  const split  = rows.filter(r => r.bucketWhy === 'multi');
  const merge  = rows.filter(r => r.bucketWhy === 'candidates');
  const otras  = rows.filter(r => r.bucket === 'decide' && !['multi', 'candidates'].includes(r.bucketWhy));

  const bulkAllK = ofKind(bulkAll);
  const bulkK    = ofKind(bulk);
  const bulkAutoK= ofKind(bulkAuto);
  const splitK   = ofKind(split);
  const mergeK   = ofKind(merge);
  const otrasK   = ofKind(otras);

  const viewRows = { bulk: bulkAll, split, merge, otras }[view] || [];

  const samples = r => (r.samples || [])
    .map(x => (typeof x === 'string' ? x : (x.t || x.h)))
    .filter(Boolean).slice(0, 3);

  // 50 por peticion. Cada fila hace del orden de 7-8 operaciones de KV, asi
  // que un lote de 518 se acercaba al limite de subrequests de una peticion
  // del Worker y ademas dejaba la pantalla muerta durante minutos.
  const APPROVE_CHUNK = 50;

  async function approveBulk() {
    // Solo lo seleccionado en la sub-pestaña visible: aprobar artistas no debe
    // arrastrar sellos que quedaron marcados al otro lado.
    const chosen = bulkAllK.filter(r => sel[rk(r)]);
    if (!chosen.length) return;

    setBusy(true); setError(''); setMsg('');
    setProgress({ done: 0, total: chosen.length });

    let ok = 0, already = 0, ko = 0;
    const failures = [];

    for (let i = 0; i < chosen.length; i += APPROVE_CHUNK) {
      const chunk = chosen.slice(i, i + APPROVE_CHUNK);
      try {
        const r = await fetch(`${WORKER_URL}?action=entity-review-approve-bulk`, {
          method: 'POST', headers: hdrs(),
          body: JSON.stringify({ kind: kindTab, items: chunk.map(x => ({ norm: x.norm, display: disp[rk(x)] })) }),
        });
        if (!r.ok) {
          // Un lote caido no para el resto: se anota y se sigue con el
          // siguiente. Aprobar es idempotente, asi que reintentar luego los
          // que fallaron no duplica nada.
          ko += chunk.length;
          failures.push(`HTTP ${r.status} × ${chunk.length}`);
        } else {
          const d = await r.json();
          ok += d.approved || 0;
          already += d.alreadyDone || 0;
          ko += d.failed || 0;
          for (const res of (d.results || [])) if (!res.ok) failures.push(`${res.norm}: ${res.error}`);
        }
      } catch (e) {
        ko += chunk.length;
        failures.push(`${e.message} × ${chunk.length}`);
      }
      setProgress({ done: Math.min(i + APPROVE_CHUNK, chosen.length), total: chosen.length });
    }

    setProgress(null);
    const parts = [`${ok} approved`];
    if (already) parts.push(`${already} already done`);
    if (ko) parts.push(`${ko} failed`);
    setMsg(parts.join(' · ') + '.');
    if (failures.length) setError(`Failures: ${failures.slice(0, 5).join(' · ')}${failures.length > 5 ? ` · and ${failures.length - 5} more` : ''}`);
    await loadAll();
    setBusy(false);
  }

  async function approveOne(r, body) {
    setBusy(true); setError('');
    try {
      const res = await fetch(`${WORKER_URL}?action=entity-review-approve`, {
        method: 'POST', headers: hdrs(),
        body: JSON.stringify({ kind: r.kind, norm: r.norm, ...body }),
      });
      const d = await res.json();
      if (!res.ok) setError(d.error || `HTTP ${res.status}`);
      else { setRows(rows.filter(x => rk(x) !== rk(r) && !(body.mergeNorms || []).includes(x.norm))); setMsg(`✓ ${r.raw}`); }
    } catch (e) { setError(`Error: ${e.message}`); }
    setBusy(false);
  }

  async function rejectOne(r) {
    setBusy(true);
    try {
      await fetch(`${WORKER_URL}?action=entity-review-reject`, {
        method: 'POST', headers: hdrs(), body: JSON.stringify({ kind: r.kind, norm: r.norm }),
      });
      setRows(rows.filter(x => rk(x) !== rk(r)));
    } catch (e) { setError(`Error: ${e.message}`); }
    setBusy(false);
  }

  async function manualRecompute() {
    setBusy(true); setMsg('Recomputing candidates…');
    const res = await recomputeEntitiesQueue(secret);
    setMsg(res.error ? `Recompute failed: ${res.error}` : `Recomputed ${res.artist + res.label} rows.`);
    await loadAll();
    setBusy(false);
  }

  if (!authed) {
    return (
      <div style={{maxWidth:420}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:12}}>Entities · Admin Secret</div>
        <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
          Worker BOOTSTRAP_AUTH_SECRET for <strong>staging</strong>. Held in memory only — gone on refresh.
        </div>
        {/* El mismo secreto arma la cola de generos. Un importer no puede
            generar su CSV sin ella, asi que conviene decirlo aqui y no
            descubrirlo al soltar un ZIP. */}
        <div style={{fontSize:10,color:'#ff8800',marginBottom:12,lineHeight:1.5,border:`1px solid ${S.border}`,borderLeft:'2px solid #ff8800',borderRadius:2,padding:'8px 10px'}}>
          <strong>Genre queue: not connected.</strong> The importers need it: a record whose genre
          doesn&apos;t resolve sends the value here instead of writing a junk tag. Until you connect,
          no importer will generate a CSV.
        </div>
        <input type="password" value={secret} onChange={e=>setSecret(e.target.value)}
          onKeyDown={e=>e.key==='Enter'&&loadAll()} placeholder="BOOTSTRAP_AUTH_SECRET"
          style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12}} />
        <Btn ch={loading?'Connecting…':'Connect'} onClick={()=>loadAll()} disabled={!secret||loading} full />
        {error && <div style={{fontSize:10,color:S.danger,marginTop:10}}>{error}</div>}
      </div>
    );
  }

  // La lista de entidades aprobadas es el mismo indice que lee el portal, asi
  // que lo que se renombre aqui es exactamente lo que se ve en la tienda.
  async function loadEntities() {
    setEntsBusy(true); setError('');
    try {
      const r = await fetch(`${WORKER_URL}?action=entity-index`);
      if (!r.ok) { setError(`Entities failed (HTTP ${r.status})`); return; }
      const d = await r.json();
      setEnts(d.entities || []);
    } catch { setError('Entities failed — network.'); }
    finally { setEntsBusy(false); }
  }

  // Renombrar cambia el nombre, nunca el slug: la ficha, los metafields y los
  // follows cuelgan de el.
  // Ignorar un valor de genero: no vuelve a la cola por mucho que el
  // distribuidor lo repita. "Aprobar" no existe aqui a proposito: dar de alta
  // un genero es editar genres.mjs, y eso se revisa como codigo.
  async function ignorarGenero(norm) {
    setBusy(true); setError(''); setMsg('');
    try {
      const r = await fetch(`${WORKER_URL}?action=entity-review-reject`, {
        method: 'POST', headers: hdrs(), body: JSON.stringify({ kind: 'genre', norm }),
      });
      if (!r.ok) { setError(`Ignore failed (HTTP ${r.status})`); return; }
      setGen(g => g.filter(x => x.norm !== norm));
      setMsg(`"${norm}" ignored — it won't come back.`);
    } catch { setError('Ignore failed — network.'); }
    finally { setBusy(false); }
  }

  async function renameEntity(slug, display) {
    setBusy(true); setError(''); setMsg('');
    try {
      const r = await fetch(`${WORKER_URL}?action=entity-edit-display`, {
        method: 'POST', headers: hdrs(), body: JSON.stringify({ slug, display }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || `Rename failed (HTTP ${r.status})`); return; }
      setEnts(list => (list || []).map(e => e.slug === slug ? { ...e, display } : e));
      setEntEdit(null);
      setMsg(d.changed ? `Renamed to "${display}". The record pages pick it up on the next build.` : 'Same name — nothing to change.');
    } catch { setError('Rename failed — network.'); }
    finally { setBusy(false); }
  }

  const viewBtn = (k, label, n) => (
    <button onClick={()=>setView(k)} style={{background:view===k?S.accent:S.border,color:view===k?'#080808':S.muted,border:'none',borderRadius:2,cursor:'pointer',fontSize:9,fontWeight:view===k?700:400,letterSpacing:1.2,textTransform:'uppercase',padding:'6px 12px'}}>{label} · {n}</button>
  );

  const kindBtn = (k, label) => {
    const n = view === 'links' ? (linkCounts ? linkCounts[k] : '…') : viewRows.filter(r => r.kind === k).length;
    return (
      <button onClick={()=>setKindTab(k)} style={{background:'none',border:'none',borderBottom:`2px solid ${kindTab===k?S.accent:'transparent'}`,color:kindTab===k?S.text:S.muted,cursor:'pointer',fontSize:10,fontWeight:kindTab===k?700:400,letterSpacing:1,textTransform:'uppercase',padding:'5px 2px',marginRight:18}}>{label} · {n}</button>
    );
  };

  // Una sub-pestaña puede estar vacia de forma perfectamente normal: los
  // sellos NUNCA se trocean, asi que Split/Labels siempre sale a cero. Sin
  // este aviso parece que algo no ha cargado.
  const emptyNote = (list, what) => list.length === 0 && (
    <div style={{fontSize:11,color:S.muted,padding:'20px 0',textAlign:'center'}}>
      No {kindTab === 'artist' ? 'artists' : 'labels'} in {what}.
      {view === 'split' && kindTab === 'label' && ' Labels are never split — "Vibes & Pepper Records" is one label.'}
    </div>
  );

  const meta = r => (
    <div style={{fontSize:10,color:S.muted,marginTop:3}}>
      {r.kind === 'artist' ? 'artist' : 'label'} · {r.count} product{r.count===1?'':'s'}
      {samples(r).length ? ` · ${samples(r).join(' · ')}` : ''}
    </div>
  );

  return (
    <div>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:14,flexWrap:'wrap',gap:8}}>
        <div style={{fontSize:10,color:S.muted}}>
          {rows.length} rows in queue · {(WORKER_URL.match(/\/\/([^/]+)/) || [])[1]}
          {' · '}
          <span style={{color:entitiesSecret?S.accent:'#ff8800',fontWeight:700}}>
            {entitiesSecret ? 'genre queue connected — importers can run' : 'genre queue NOT connected — importers will refuse to export'}
          </span>
        </div>
        <div style={{display:'flex',gap:6}}>
          <Btn ch={busy?'…':'↻ Recompute candidates'} variant="ghost" onClick={manualRecompute} disabled={busy||loading} />
          <Btn ch={loading?'…':'↻ Reload'} variant="ghost" onClick={()=>loadAll()} disabled={busy||loading} />
        </div>
      </div>
      <div style={{display:'flex',gap:6,marginBottom:16,flexWrap:'wrap'}}>
        {viewBtn('bulk','Bulk',bulkAll.length)}
        {viewBtn('split','Split',split.length)}
        {viewBtn('merge','Merge',merge.length)}
        {/* Other se pinta SIEMPRE, aunque este a cero. Escondiendolo al
            vaciarse desaparecia el boton mientras su vista seguia
            seleccionada: parecia que se habian perdido filas. */}
        {viewBtn('otras','Other',otras.length)}
        {viewBtn('generos','Genres',gen.length)}
        {viewBtn('ents','Entities',ents ? ents.length : '…')}
        {viewBtn('links','Links',linkCounts ? linkCounts.total : '…')}
      </div>
      <div style={{display:'flex',alignItems:'center',marginBottom:14,borderBottom:`1px solid ${S.border}`}}>
        {kindBtn('artist','Artists')}
        {kindBtn('label','Labels')}
      </div>
      {error && <div style={{fontSize:10,color:S.danger,marginBottom:10}}>{error}</div>}
      {msg && <div style={{fontSize:10,color:S.accent,marginBottom:10}}>{msg}</div>}
      {progress && (
        <div style={{marginBottom:12}}>
          <div style={{fontSize:10,color:S.muted,marginBottom:4}}>
            Approving {progress.done} of {progress.total}…
          </div>
          <div style={{height:4,background:S.border,borderRadius:2,overflow:'hidden'}}>
            <div style={{height:'100%',width:`${Math.round(100*progress.done/(progress.total||1))}%`,background:S.accent,transition:'width .2s'}} />
          </div>
        </div>
      )}

      {view==='bulk' && (
        <div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:12,gap:8,flexWrap:'wrap'}}>
            <label style={{fontSize:10,color:S.muted,display:'flex',alignItems:'center',gap:6,cursor:'pointer'}}>
              <input type="checkbox" checked={bulkK.length>0&&bulkK.every(r=>sel[rk(r)])}
                onChange={e=>{const n={...sel};bulkK.forEach(r=>{n[rk(r)]=e.target.checked;});setSel(n);}} />
              Select all verbatim
            </label>
            <Btn ch={busy?'Approving…':`Approve selected (${bulkAllK.filter(r=>sel[rk(r)]).length})`}
              onClick={approveBulk} disabled={busy||!bulkAllK.some(r=>sel[rk(r)])} />
          </div>
          <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
            A single name, no candidates, no separators — the display comes straight from the
            catalogue. Pre-selected.
          </div>
          <div style={{display:'flex',flexDirection:'column',gap:1,maxHeight:520,overflowY:'auto'}}>
            {emptyNote(bulkK, 'Bulk')}
            {bulkK.map(r=>{const k=rk(r);return(
              <div key={k} style={{display:'flex',alignItems:'center',gap:10,background:S.bg,padding:'8px 12px',borderRadius:2}}>
                <input type="checkbox" checked={!!sel[k]} onChange={e=>setSel({...sel,[k]:e.target.checked})} />
                <div style={{flex:1,minWidth:0}}>
                  <div style={{display:'flex',alignItems:'center',gap:6}}>
                    <input value={disp[k]??r.raw} onChange={e=>setDisp({...disp,[k]:e.target.value})}
                      style={{flex:1,background:'none',border:'none',borderBottom:`1px solid ${S.border}`,color:S.text,fontSize:12,fontFamily:'inherit',outline:'none',padding:'2px 0'}} />
                    {r.proposal?.displayAuto &&
                      <span title={`Auto Title Case from "${r.raw}" — check acronyms`}
                        style={{fontSize:8,fontWeight:700,letterSpacing:1,textTransform:'uppercase',color:'#080808',background:'#ffd24a',padding:'2px 5px',borderRadius:2,whiteSpace:'nowrap'}}>auto</span>}
                  </div>
                  {meta(r)}
                </div>
              </div>
            );})}
          </div>

          {bulkAutoK.length>0 && (
            <div style={{marginTop:22,paddingTop:18,borderTop:`1px solid ${S.border}`}}>
              <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:8}}>
                <div style={{fontSize:10,color:'#ffd24a',fontWeight:700,letterSpacing:1,textTransform:'uppercase'}}>
                  Auto-proposed name · {bulkAutoK.length}
                </div>
                <label style={{fontSize:10,color:S.muted,display:'flex',alignItems:'center',gap:6,cursor:'pointer'}}>
                  <input type="checkbox" checked={bulkAutoK.length>0&&bulkAutoK.every(r=>sel[rk(r)])}
                    onChange={e=>{const n={...sel};bulkAutoK.forEach(r=>{n[rk(r)]=e.target.checked;});setSel(n);}} />
                  Select all auto
                </label>
              </div>
              <div style={{fontSize:10,color:S.muted,marginBottom:10,lineHeight:1.5}}>
                No usable spelling existed in the catalogue, so the name below was produced by
                Title Case — <code>deep-jungle</code> → <code>Deep Jungle</code>. Read them before
                approving. Not pre-selected on purpose.
              </div>
              <div style={{display:'flex',flexDirection:'column',gap:1,maxHeight:380,overflowY:'auto'}}>
                {bulkAutoK.map(r=>{const k=rk(r);return(
                  <div key={k} style={{display:'flex',alignItems:'center',gap:10,background:S.bg,padding:'8px 12px',borderRadius:2,borderLeft:'2px solid #ffd24a'}}>
                    <input type="checkbox" checked={!!sel[k]} onChange={e=>setSel({...sel,[k]:e.target.checked})} />
                    <div style={{flex:1,minWidth:0}}>
                      <input value={disp[k]??r.raw} onChange={e=>setDisp({...disp,[k]:e.target.value})}
                        style={{width:'100%',background:'none',border:'none',borderBottom:`1px solid ${S.border}`,color:S.text,fontSize:12,fontFamily:'inherit',outline:'none',padding:'2px 0'}} />
                      <div style={{fontSize:10,color:S.muted,marginTop:3}}>
                        {r.kind === 'artist' ? 'artist' : 'label'} · from <span style={{fontFamily:'monospace'}}>{r.raw}</span> · {r.count} product{r.count===1?'':'s'}
                      </div>
                    </div>
                  </div>
                );})}
              </div>
            </div>
          )}
        </div>
      )}

      {view==='split' && (
        <div>
          <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
            Several artists in one field. The split is a <strong>proposal</strong> — check it before approving.
            A name that shouldn't be split is fixed with "keep as one".
          </div>
          <div style={{display:'flex',flexDirection:'column',gap:10,maxHeight:560,overflowY:'auto'}}>
            {emptyNote(splitK, 'Split')}
            {splitK.map(r=>{const k=rk(r);const ps=parts[k]||[];return(
              <div key={k} style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:3,padding:12}}>
                <div style={{fontSize:12,fontWeight:700}}>{r.raw}</div>
                {meta(r)}
                <div style={{display:'flex',flexDirection:'column',gap:5,margin:'10px 0'}}>
                  {ps.map((p,i)=>(
                    <div key={i} style={{display:'flex',alignItems:'center',gap:6}}>
                      <span style={{fontSize:10,color:S.muted,width:14}}>{i+1}</span>
                      <input value={p} onChange={e=>{const n=[...ps];n[i]=e.target.value;setParts({...parts,[k]:n});}}
                        style={{flex:1,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                      {r.proposal?.parts?.[i]?.existingSlug &&
                        <span style={{fontSize:9,color:S.accent,whiteSpace:'nowrap'}}>already exists</span>}
                      <button onClick={()=>setParts({...parts,[k]:ps.filter((_,j)=>j!==i)})}
                        style={{background:'none',border:'none',color:S.muted,cursor:'pointer',fontSize:12}}>×</button>
                    </div>
                  ))}
                </div>
                <div style={{display:'flex',gap:6,flexWrap:'wrap'}}>
                  <Btn ch="Split" onClick={()=>approveOne(r,{action:'split',parts:ps.filter(Boolean).map(d=>({display:d}))})} disabled={busy||ps.filter(Boolean).length<2} />
                  <Btn ch="Keep as one" variant="ghost" onClick={()=>approveOne(r,{action:'create',parts:[{display:r.raw}]})} disabled={busy} />
                  <Btn ch="Ignore" variant="ghost" onClick={()=>rejectOne(r)} disabled={busy} />
                </div>
              </div>
            );})}
          </div>
        </div>
      )}

      {view==='merge' && (
        <div>
          <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
            Something looks similar. It may be the same thing spelled two ways, a sub-label, or
            <strong> nothing</strong>: AXIS and Axis Of People are different labels. Nothing is merged by default.
          </div>
          <div style={{display:'flex',flexDirection:'column',gap:10,maxHeight:560,overflowY:'auto'}}>
            {emptyNote(mergeK, 'Merge')}
            {mergeK.map(r=>{const k=rk(r);const ch=choice[k]||'';return(
              <div key={k} style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:3,padding:12}}>
                <div style={{fontSize:12,fontWeight:700}}>{r.raw}</div>
                {meta(r)}
                <div style={{margin:'10px 0',display:'flex',flexDirection:'column',gap:4}}>
                  {(r.candidates||[]).map(c=>{
                    const isRow = String(c.slug).startsWith('review:');
                    const val = `${isRow?'row':'ent'}:${c.slug}`;
                    return (
                      <label key={c.slug} style={{fontSize:11,color:S.text,display:'flex',alignItems:'center',gap:7,cursor:'pointer'}}>
                        <input type="radio" name={`m-${k}`} checked={ch===val} onChange={()=>setChoice({...choice,[k]:val})} />
                        <span>{c.display}</span>
                        <span style={{fontSize:9,color:S.muted}}>{isRow?'· another queue row':'· existing entity'}</span>
                      </label>
                    );
                  })}
                  <label style={{fontSize:11,color:S.muted,display:'flex',alignItems:'center',gap:7,cursor:'pointer'}}>
                    <input type="radio" name={`m-${k}`} checked={ch===''} onChange={()=>setChoice({...choice,[k]:''})} />
                    None — create as its own entity
                  </label>
                </div>
                <div style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
                  <input value={disp[k]??r.raw} onChange={e=>setDisp({...disp,[k]:e.target.value})}
                    style={{flex:1,minWidth:160,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                  <Btn ch={ch.startsWith('row:')?'Merge rows':ch.startsWith('ent:')?'Merge into entity':'Create separately'}
                    disabled={busy}
                    onClick={()=>{
                      if (ch.startsWith('row:')) {
                        const otherNorm = ch.slice('row:review:'.length);
                        approveOne(r,{action:'merge-rows',mergeNorms:[otherNorm],display:disp[k]??r.raw});
                      } else if (ch.startsWith('ent:')) {
                        approveOne(r,{action:'merge',targetSlug:ch.slice('ent:'.length)});
                      } else {
                        approveOne(r,{action:'create',parts:[{display:disp[k]??r.raw}]});
                      }
                    }} />
                  <Btn ch="Sub-label of…" variant="ghost" disabled={busy||!ch.startsWith('ent:')}
                    onClick={()=>approveOne(r,{action:'child',parentSlug:ch.slice('ent:'.length),parts:[{display:disp[k]??r.raw}]})} />
                </div>
              </div>
            );})}
          </div>
        </div>
      )}

      {view==='otras' && (
        <div>
          <div style={{fontSize:10,color:S.muted,marginBottom:12}}>Truncated and parenthesised: the proposed display is already cleaned up, but worth a look.</div>
          <div style={{display:'flex',flexDirection:'column',gap:8,maxHeight:520,overflowY:'auto'}}>
            {emptyNote(otrasK, 'Other')}
            {otrasK.map(r=>{const k=rk(r);return(
              <div key={k} style={{background:S.bg,border:`1px solid ${S.border}`,borderRadius:3,padding:12}}>
                <div style={{fontSize:11,color:S.muted}}>{WHY_EN[r.bucketWhy]||r.bucketWhy} · raw: <span style={{color:S.text}}>{r.raw}</span></div>
                {meta(r)}
                <div style={{display:'flex',gap:6,marginTop:8,flexWrap:'wrap'}}>
                  <input value={disp[k]??r.raw} onChange={e=>setDisp({...disp,[k]:e.target.value})}
                    style={{flex:1,minWidth:160,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 8px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
                  <Btn ch="Create" onClick={()=>approveOne(r,{action:'create',parts:[{display:disp[k]??r.raw}]})} disabled={busy} />
                  <Btn ch="Ignore" variant="ghost" onClick={()=>rejectOne(r)} disabled={busy} />
                </div>
              </div>
            );})}
          </div>
        </div>
      )}

      {view==='generos' && (
        <div>
          <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
            Genre values the importers could not resolve. They were never written as a tag:
            the record came in without a genre. Either add the value to <code>genres.mjs</code>
            —as a canonical genre or as an alias— or ignore it here, and it won't come back.
          </div>
          {gen.length===0 && <div style={{fontSize:10,color:S.muted}}>Nothing waiting.</div>}
          <div style={{display:'flex',flexDirection:'column',gap:1,maxHeight:520,overflowY:'auto'}}>
            {gen.map(r=>(
              <div key={r.norm} style={{display:'flex',alignItems:'center',gap:10,background:S.bg,padding:'8px 12px',borderRadius:2}}>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:12,color:S.text}}>{(r.variants||[]).join(' · ') || r.raw}</div>
                  <div style={{fontSize:10,color:S.muted,marginTop:3}}>
                    {r.count} disco{r.count===1?'':'s'}
                    {(r.sources||[]).length ? ` · ${r.sources.join(', ')}` : ''}
                    {(r.samples||[]).length ? ` · ${r.samples.slice(0,3).map(x=>x.sku).join(', ')}` : ''}
                  </div>
                </div>
                <Btn ch="Ignore" variant="ghost" onClick={()=>ignorarGenero(r.norm)} disabled={busy} />
              </div>
            ))}
          </div>
        </div>
      )}

      {view==='links' && <ExternalLinksView kindTab={kindTab} onCounts={setLinkCounts} />}
      {view==='ents' && (() => {
        const q = entQ.trim().toLowerCase();
        const todas = (ents || []).filter(e => (e.roles || []).includes(kindTab));
        const hallados = q ? todas.filter(e => e.display.toLowerCase().includes(q) || e.slug.includes(q)) : todas;
        const TOPE = 60;
        return (
          <div>
            <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
              Already approved. Renaming changes the name shown on the record page, the entity
              page and the alerts — never the slug, which is the address of the page and what the
              metafields and follows hang from. The old name stays as an alias.
            </div>
            <div style={{display:'flex',gap:6,marginBottom:12,alignItems:'center',flexWrap:'wrap'}}>
              <input value={entQ} onChange={e=>setEntQ(e.target.value)} placeholder="Search name or slug…"
                style={{flex:1,minWidth:180,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'7px 10px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
              <Btn ch={entsBusy?'…':'↻ Reload'} variant="ghost" onClick={loadEntities} disabled={entsBusy} />
            </div>
            {!ents && <div style={{fontSize:10,color:S.muted}}>Loading entities…</div>}
            {ents && hallados.length===0 && <div style={{fontSize:10,color:S.muted}}>Nothing matches.</div>}
            <div style={{display:'flex',flexDirection:'column',gap:1,maxHeight:520,overflowY:'auto'}}>
              {hallados.slice(0,TOPE).map(e=>{
                const editando = entEdit?.slug === e.slug;
                return (
                  <div key={e.slug} style={{display:'flex',alignItems:'center',gap:10,background:S.bg,padding:'8px 12px',borderRadius:2}}>
                    <div style={{flex:1,minWidth:0}}>
                      {editando ? (
                        <input autoFocus value={entEdit.value}
                          onChange={ev=>setEntEdit({slug:e.slug,value:ev.target.value})}
                          onKeyDown={ev=>{
                            if (ev.key==='Enter' && entEdit.value.trim()) renameEntity(e.slug, entEdit.value.trim());
                            if (ev.key==='Escape') setEntEdit(null);
                          }}
                          style={{width:'100%',background:'none',border:'none',borderBottom:`1px solid ${S.accent}`,color:S.text,fontSize:12,fontFamily:'inherit',outline:'none',padding:'2px 0'}} />
                      ) : (
                        <div style={{fontSize:12,color:S.text}}>{e.display}</div>
                      )}
                      <div style={{fontSize:10,color:S.muted,marginTop:3}}>
                        <span style={{fontFamily:'monospace'}}>{e.slug}</span> · {(e.roles||[]).join(' + ')} · {e.total} record{e.total===1?'':'s'}
                      </div>
                    </div>
                    {editando ? (
                      <div style={{display:'flex',gap:6}}>
                        <Btn ch={busy?'…':'Save'} onClick={()=>entEdit.value.trim() && renameEntity(e.slug, entEdit.value.trim())} disabled={busy||!entEdit.value.trim()} />
                        <Btn ch="Cancel" variant="ghost" onClick={()=>setEntEdit(null)} disabled={busy} />
                      </div>
                    ) : (
                      <Btn ch="Rename" variant="ghost" onClick={()=>setEntEdit({slug:e.slug,value:e.display})} disabled={busy} />
                    )}
                  </div>
                );
              })}
            </div>
            {hallados.length>TOPE && (
              <div style={{fontSize:10,color:S.muted,marginTop:10}}>
                Showing {TOPE} of {hallados.length} — narrow the search to find the rest.
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}

// ── ENTITIES → LINKS (fase 7, docs/entities.md) ────────────────────
// A que cuenta de RA, Songkick, SoundCloud… corresponde cada entidad. Los
// candidatos los deja scripts/entities-external-sweep.mjs; aqui solo se
// decide. Dos bloques, en este orden:
//   - Confirmed: el Discogs ID de un disco nuestro lleva a una sola entidad de
//     MusicBrainz y ningun campo tiene dos valores. Llegan marcadas y se
//     aprueban en bloque. El worker lo vuelve a comprobar.
//   - Review: por nombre, varios candidatos o algun conflicto. Fila a fila.
// Siempre contra el worker de PRODUCCION (REVIEW_WORKER_URL), se abra el admin
// desde donde se abra: las entidades de verdad viven alli desde el 2026-09-11,
// y lo que se apruebe aqui es lo que lee el cron de sets.
const LINK_FIELD_LABEL = {
  mixcloud:'Mixcloud', soundcloud:'SoundCloud', youtube:'YouTube', ra:'RA',
  songkick:'Songkick', bandsintown:'Bandsintown', nts:'NTS',
};
// Seguidores y fechas, legibles de un vistazo: 12.194 y "hace 9 meses" dicen
// mas que 12194 y una fecha ISO cuando hay que elegir entre dos cuentas.
const fmtNum = n => (typeof n === 'number' ? n.toLocaleString('en-US') : null);
const fmtAgo = iso => {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const meses = Math.round((Date.now() - d.getTime()) / (30.44 * 864e5));
  const cuando = meses < 1 ? 'this month' : meses < 24 ? `${meses} months ago` : `${Math.round(meses / 12)} years ago`;
  return `${d.toISOString().slice(0, 10)} · ${cuando}`;
};

const LINK_WHY = {
  'no-discogs':'name match only — no record of ours proves it',
  'multi-mb':'several MusicBrainz entities',
  'conflict':'a field has two values',
};

// El secreto de PRODUCCION, aparte del de la pestaña. En el preview el admin
// se valida contra el worker de staging, y Links habla con el de produccion:
// con un solo campo no habia forma de despachar la cola desde ningun sitio.
// Vive en memoria mientras dure la sesion, como el otro: se pierde al recargar.
let linksProdSecret = '';

function ExternalLinksView({ kindTab, onCounts }) {
  const [secret, setSecret]     = useState(linksProdSecret);
  const [authed, setAuthed]     = useState(!!linksProdSecret);
  const [rows, setRows]         = useState(null);
  const [loading, setLoading]   = useState(false);
  const [busy, setBusy]         = useState(false);
  const [error, setError]       = useState('');
  const [msg, setMsg]           = useState('');
  const [sel, setSel]           = useState({});      // confirmed: slug → bool
  const [pick, setPick]         = useState({});      // review: slug → mbid
  const [fields, setFields]     = useState({});      // review: slug → {field: value|''}
  const [progress, setProgress] = useState(null);
  // Sets destacados: la entidad que se esta tocando, sus sets y la cola de
  // candidatos que ha dejado la busqueda de YouTube.
  const [ents, setEnts]         = useState(null);
  const [setQ, setSetQ]         = useState('');
  const [setSlug, setSetSlug]   = useState('');
  const [sets, setSets]         = useState(null);
  const [setUrl, setSetUrl]     = useState('');
  const [cands, setCands]       = useState(null);
  const [candSel, setCandSel]   = useState({});
  // Entidades que alguien sigue y no tienen ni un enlace aprobado: es el unico
  // agujero que se nota de cara al cliente.
  const [gaps, setGaps]         = useState(null);

  const hdrs = { 'Authorization': `Bearer ${secret}`, 'Content-Type': 'application/json' };
  const prodHost = (REVIEW_WORKER_URL.match(/\/\/([^/]+)/) || [])[1];

  // Valores por defecto de una fila de revision: el primer candidato, y en cada
  // campo el valor si es unico. Con dos valores no se elige por nadie.
  // Por campo, la lista de valores elegidos: el primero es el principal. Con un
  // solo valor viene elegido; con dos, vacio: eso hay que mirarlo.
  const defaultsFor = (r, mbid) => {
    const c = r.candidates.find(x => x.mbid === mbid) || r.candidates[0];
    const f = {};
    for (const [k, vals] of Object.entries(c?.links || {})) f[k] = vals.length === 1 ? [vals[0].value] : [];
    return f;
  };

  async function load(sec) {
    const useSecret = sec ?? secret;
    setLoading(true); setError('');
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=external-review-list`, { headers: { 'Authorization': `Bearer ${useSecret}` } });
      if (r.status === 401) {
        // El de la pestaña es el de staging y aqui no vale: se vuelve a pedir.
        linksProdSecret = ''; setAuthed(false); onCounts?.(null);
        setError('Unauthorized — this is the PRODUCTION worker and it wants the production secret.');
        return;
      }
      if (!r.ok) { setError(`Links failed (HTTP ${r.status})`); return; }
      const d = await r.json();
      const list = d.records || [];
      setRows(list);
      const s0 = {}, p0 = {}, f0 = {};
      for (const row of list) {
        if (row.bucket === 'confirmed') s0[row.slug] = true;
        else { p0[row.slug] = row.candidates[0]?.mbid; f0[row.slug] = defaultsFor(row, p0[row.slug]); }
      }
      setSel(s0); setPick(p0); setFields(f0);
      linksProdSecret = useSecret; setAuthed(true);
      loadSetsSide(useSecret);
    } catch (e) { setError(`Links failed — ${e.message}`); }
    finally { setLoading(false); }
  }

  // Los sets van contra la MISMA entidad aprobada, asi que la lista de
  // entidades sale del indice publico del worker de produccion.
  async function loadSetsSide(sec) {
    const useSecret = sec ?? secret;
    try {
      const [ri, rc, rg] = await Promise.all([
        fetch(`${REVIEW_WORKER_URL}?action=entity-index`),
        fetch(`${REVIEW_WORKER_URL}?action=sets-review-list`, { headers: { 'Authorization': `Bearer ${useSecret}` } }),
        fetch(`${REVIEW_WORKER_URL}?action=external-gaps`, { headers: { 'Authorization': `Bearer ${useSecret}` } }),
      ]);
      if (ri.ok) setEnts((await ri.json()).entities || []);
      if (rc.ok) setCands((await rc.json()).records || []);
      if (rg.ok) setGaps(await rg.json());
    } catch { /* la cola de enlaces no depende de esto */ }
  }

  async function loadSets(slug) {
    setSetSlug(slug); setSets(null); setSetUrl('');
    if (!slug) return;
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=sets-list&slug=${encodeURIComponent(slug)}`, { headers: { 'Authorization': `Bearer ${secret}` } });
      if (r.ok) setSets((await r.json()).sets);
      else setError(`Sets failed (HTTP ${r.status})`);
    } catch (e) { setError(`Sets failed — ${e.message}`); }
  }

  async function setsCall(action, body) {
    setBusy(true); setError('');
    try {
      const r = await fetch(`${REVIEW_WORKER_URL}?action=${action}`, { method: 'POST', headers: hdrs, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || `HTTP ${r.status}`); return null; }
      if (d.sets) setSets(d.sets);
      return d;
    } catch (e) { setError(`Error: ${e.message}`); return null; }
    finally { setBusy(false); }
  }

  async function addSet() {
    const url = setUrl.trim();
    if (!url || !setSlug) return;
    const d = await setsCall('sets-add', { slug: setSlug, url });
    if (d) { setSetUrl(''); setMsg(d.already ? 'Already in the list.' : '✓ added'); }
  }

  async function approveCands(slug, ids) {
    const d = await setsCall(ids.length ? 'sets-review-approve' : 'sets-review-reject', ids.length ? { slug, ids } : { slug });
    if (d) {
      setCands(cs => (cs || []).filter(c => c.slug !== slug));
      setMsg(ids.length ? `✓ ${d.added} added to ${slug}` : `${slug}: none of these.`);
      if (slug === setSlug) loadSets(slug);
    }
  }

  useEffect(() => { if (authed) { load(); loadSetsSide(); } }, []);   // eslint-disable-line

  const all       = rows || [];
  const ofKind    = all.filter(r => (r.roles || []).includes(kindTab));
  const confirmed = ofKind.filter(r => r.bucket === 'confirmed');
  const review    = ofKind.filter(r => r.bucket !== 'confirmed');

  useEffect(() => {
    if (!rows) return;
    onCounts?.({
      total: rows.length,
      artist: rows.filter(r => (r.roles || []).includes('artist')).length,
      label: rows.filter(r => (r.roles || []).includes('label')).length,
    });
  }, [rows]);   // eslint-disable-line

  const drop = slugs => setRows(rs => (rs || []).filter(r => !slugs.includes(r.slug)));

  async function approveBulk() {
    const chosen = confirmed.filter(r => sel[r.slug]).map(r => r.slug);
    if (!chosen.length) return;
    setBusy(true); setError(''); setMsg('');
    setProgress({ done: 0, total: chosen.length });
    let ok = 0, ko = 0; const failures = [], done = [];
    for (let i = 0; i < chosen.length; i += 50) {
      const chunk = chosen.slice(i, i + 50);
      try {
        const r = await fetch(`${REVIEW_WORKER_URL}?action=external-review-approve-bulk`, {
          method: 'POST', headers: hdrs, body: JSON.stringify({ slugs: chunk }),
        });
        if (!r.ok) { ko += chunk.length; failures.push(`HTTP ${r.status} × ${chunk.length}`); }
        else {
          const d = await r.json();
          for (const res of d.results || []) {
            if (res.ok) { ok++; done.push(res.slug); } else { ko++; failures.push(`${res.slug}: ${res.error}`); }
          }
        }
      } catch (e) { ko += chunk.length; failures.push(`${e.message} × ${chunk.length}`); }
      setProgress({ done: Math.min(i + 50, chosen.length), total: chosen.length });
    }
    setProgress(null);
    drop(done);
    setMsg(`${ok} approved${ko ? ` · ${ko} failed` : ''}.`);
    if (failures.length) setError(`Failures: ${failures.slice(0, 5).join(' · ')}`);
    setBusy(false);
  }

  async function approveRow(r) {
    const mbid = pick[r.slug];
    const f = Object.fromEntries(Object.entries(fields[r.slug] || {}).filter(([, v]) => v.length));
    setBusy(true); setError(''); setMsg('');
    try {
      const res = await fetch(`${REVIEW_WORKER_URL}?action=external-review-approve`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ slug: r.slug, mbid, fields: f }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) setError(`${r.display}: ${d.error || `HTTP ${res.status}`}`);
      else {
        const n = Object.values(f).reduce((a, v) => a + v.length, 0);
        drop([r.slug]); setMsg(`✓ ${r.display} — ${n} link${n === 1 ? '' : 's'}`);
      }
    } catch (e) { setError(`${r.display}: ${e.message}`); }
    setBusy(false);
  }

  async function rejectRow(r) {
    setBusy(true); setError(''); setMsg('');
    try {
      const res = await fetch(`${REVIEW_WORKER_URL}?action=external-review-reject`, {
        method: 'POST', headers: hdrs, body: JSON.stringify({ slug: r.slug }),
      });
      if (!res.ok) setError(`${r.display}: HTTP ${res.status}`);
      else { drop([r.slug]); setMsg(`${r.display}: none of these — they won't come back.`); }
    } catch (e) { setError(`${r.display}: ${e.message}`); }
    setBusy(false);
  }

  // Quien es esa cuenta. Sin datos resueltos se dice por que, en vez de dejar
  // el ID crudo solo.
  const perfil = v => {
    const p = v.preview || {};
    const datos = [fmtNum(p.followers) && `${fmtNum(p.followers)} followers`,
      fmtNum(p.items) && `${fmtNum(p.items)} uploads`,
      fmtAgo(p.last) && `last ${fmtAgo(p.last)}`].filter(Boolean);
    return (
      <span style={{display:'inline-flex',alignItems:'center',gap:6,flexWrap:'wrap'}}>
        {p.avatar && <img src={p.avatar} alt="" width="22" height="22" style={{borderRadius:2,objectFit:'cover',background:S.border}} />}
        <span style={{color:S.text}}>{p.name || p.title || v.value}</span>
        {p.name && p.name !== v.value && <span style={{fontFamily:'monospace',fontSize:9}}>{v.value}</span>}
        {datos.length > 0 && <span>· {datos.join(' · ')}</span>}
        {p.note && <span style={{color:'#ffd24a'}}>· {p.note}</span>}
        <a href={v.url} target="_blank" rel="noreferrer"
          style={{color:S.accent,textDecoration:'none',border:`1px solid ${S.border}`,borderRadius:2,padding:'1px 6px',fontSize:9,letterSpacing:1,textTransform:'uppercase'}}>open ↗</a>
      </span>
    );
  };

  const a = (href, text) => (
    <a href={href} target="_blank" rel="noreferrer" style={{color:S.text,textDecoration:'none',borderBottom:`1px dotted ${S.muted}`}}>{text}</a>
  );

  const head = r => (
    <div style={{display:'flex',alignItems:'baseline',gap:8,flexWrap:'wrap'}}>
      <span style={{fontSize:12,color:S.text}}>{r.display}</span>
      {r.followed && <span style={{fontSize:8,fontWeight:700,letterSpacing:1,textTransform:'uppercase',color:'#080808',background:S.accent,padding:'2px 5px',borderRadius:2}}>followed</span>}
      <span style={{fontSize:10,color:S.muted}}>{(r.roles || []).join(' + ')} · {r.total} record{r.total === 1 ? '' : 's'}</span>
    </div>
  );

  const mbLine = c => (
    <span>
      {a(`https://musicbrainz.org/${c.mbKind}/${c.mbid}`, c.name)}
      {c.country ? ` · ${c.country}` : ''}
      {c.disambiguation ? ` · ${c.disambiguation}` : ''}
      {c.discogs?.length ? <> · Discogs {c.discogs.map((id, i) => <span key={id}>{i ? ', ' : ''}{a(`https://www.discogs.com/${c.mbKind}/${id}`, id)}</span>)}</> : ''}
    </span>
  );

  // De que entidad hablamos, con todas las letras, y por que discos la conocemos.
  const quienEs = (r, c) => (
    <>
      {(c?.disambiguation || c?.wikidataDescription || c?.annotation) && (
        <div style={{fontSize:10,color:S.muted,marginTop:3,lineHeight:1.5}}>
          {c.disambiguation && <div>MusicBrainz: {c.disambiguation}</div>}
          {c.annotation && <div style={{whiteSpace:'pre-wrap'}}>{c.annotation}</div>}
          {c.wikidataDescription && <div>Wikidata: {c.wikidataDescription}</div>}
        </div>
      )}
      {(r.records || []).length > 0 && (
        <div style={{fontSize:10,color:S.muted,marginTop:3}}>
          ours: {r.records.map((x, i) => <span key={x.handle}>{i ? ' · ' : ''}{a(`https://houseonly.store/products/${x.handle}`, x.title)}</span>)}
        </div>
      )}
    </>
  );

  const evidence = r => (r.evidence || []).length > 0 && (
    <div style={{fontSize:10,color:S.muted,marginTop:3}}>
      proved by {r.evidence.map((e, i) => (
        <span key={i}>{i ? ' · ' : ''}<span style={{fontFamily:'monospace'}}>{e.sku}</span> → {a(`https://www.discogs.com/release/${e.releaseId}`, `release ${e.releaseId}`)} credits {e.kind} {e.discogsId}</span>
      ))}
    </div>
  );

  if (!authed) {
    return (
      <div style={{textAlign:'left',maxWidth:460}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:10}}>
          Links · talking to production worker
        </div>
        <div style={{fontSize:10,color:S.muted,marginBottom:12,lineHeight:1.5}}>
          This queue lives in <strong>production</strong> (<span style={{fontFamily:'monospace'}}>{prodHost}</span>),
          because that&apos;s where the real entities are. The rest of this tab talks to the worker of
          whatever environment you opened the admin from, so paste the <strong>production</strong>{' '}
          <span style={{fontFamily:'monospace'}}>BOOTSTRAP_AUTH_SECRET</span> here. Held in memory only — gone on refresh.
        </div>
        <input type="password" value={secret} onChange={e=>setSecret(e.target.value)}
          onKeyDown={e=>e.key==='Enter'&&secret&&load()} placeholder="Production secret"
          style={{width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12}} />
        <Btn ch={loading?'Connecting…':'Connect'} onClick={()=>load()} disabled={!secret||loading} full />
        {error && <div style={{fontSize:10,color:S.danger,marginTop:10}}>{error}</div>}
      </div>
    );
  }

  if (loading && !rows) return <div style={{fontSize:10,color:S.muted}}>Loading links…</div>;

  return (
    // textAlign: el contenedor del admin centra el texto y aqui se leen filas.
    <div style={{textAlign:'left'}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:12}}>
        <div style={{fontSize:10,color:S.muted,lineHeight:1.5,maxWidth:560}}>
          <strong style={{color:S.accent}}>Talking to production worker</strong>{' '}
          (<span style={{fontFamily:'monospace'}}>{prodHost}</span>).{' '}
          Which RA, Songkick, SoundCloud… account belongs to each entity. Candidates come from
          MusicBrainz and Wikidata via <span style={{fontFamily:'monospace'}}>entities-external-sweep.mjs</span>. Nothing reaches the
          shop until it&apos;s approved here; whatever you leave out is remembered as rejected.
        </div>
        <div style={{display:'flex',gap:6}}>
          <Btn ch={loading ? '…' : '↻ Reload'} variant="ghost" onClick={() => load()} disabled={busy || loading} />
          <Btn ch="Change secret" variant="ghost" onClick={() => { linksProdSecret = ''; setAuthed(false); setRows(null); onCounts?.(null); }} disabled={busy || loading} />
        </div>
      </div>
      {gaps && (
        <div style={{fontSize:10,marginBottom:12,lineHeight:1.5,border:`1px solid ${S.border}`,borderLeft:`2px solid ${gaps.without ? '#ff8800' : S.accent}`,borderRadius:2,padding:'8px 10px'}}>
          <strong style={{color:gaps.without ? '#ff8800' : S.accent}}>
            {gaps.without} of {gaps.followed} followed entities have no approved link.
          </strong>
          {gaps.without > 0 && (
            <span style={{color:S.muted}}>
              {' '}Someone follows them, opens their page and finds nothing to listen to:{' '}
              {gaps.entities.slice(0, 8).map((e, i) => (
                <span key={e.slug}>{i ? ' · ' : ''}{e.display}{e.pending ? ' (in the queue)' : ''}</span>
              ))}
              {gaps.entities.length > 8 ? ` · and ${gaps.entities.length - 8} more` : ''}
            </span>
          )}
        </div>
      )}
      {error && <div style={{fontSize:10,color:S.danger,marginBottom:10}}>{error}</div>}
      {msg && <div style={{fontSize:10,color:S.accent,marginBottom:10}}>{msg}</div>}
      {progress && (
        <div style={{marginBottom:12}}>
          <div style={{fontSize:10,color:S.muted,marginBottom:4}}>Approving {progress.done} of {progress.total}…</div>
          <div style={{height:4,background:S.border,borderRadius:2,overflow:'hidden'}}>
            <div style={{height:'100%',width:`${Math.round(100 * progress.done / (progress.total || 1))}%`,background:S.accent,transition:'width .2s'}} />
          </div>
        </div>
      )}

      {/* ── Confirmed ── */}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,flexWrap:'wrap',marginBottom:8}}>
        <div style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1,textTransform:'uppercase'}}>
          Confirmed by Discogs ID · {confirmed.length}
        </div>
        {confirmed.length > 0 && (
          <div style={{display:'flex',alignItems:'center',gap:10}}>
            <label style={{fontSize:10,color:S.muted,display:'flex',alignItems:'center',gap:6,cursor:'pointer'}}>
              <input type="checkbox" checked={confirmed.every(r => sel[r.slug])}
                onChange={e => { const n = { ...sel }; confirmed.forEach(r => { n[r.slug] = e.target.checked; }); setSel(n); }} />
              Select all
            </label>
            <Btn ch={busy ? 'Approving…' : `Approve selected (${confirmed.filter(r => sel[r.slug]).length})`}
              onClick={approveBulk} disabled={busy || !confirmed.some(r => sel[r.slug])} />
          </div>
        )}
      </div>
      <div style={{fontSize:10,color:S.muted,marginBottom:10,lineHeight:1.5}}>
        A record of ours, already matched on Discogs, credits a Discogs ID that MusicBrainz links to
        exactly one entity — and no field has two values. Pre-selected. Open anything that looks off.
      </div>
      <div style={{display:'flex',flexDirection:'column',gap:1,maxHeight:420,overflowY:'auto',marginBottom:24}}>
        {confirmed.length === 0 && <div style={{fontSize:11,color:S.muted,padding:'14px 0',textAlign:'center'}}>Nothing confirmed for {kindTab === 'artist' ? 'artists' : 'labels'}.</div>}
        {confirmed.map(r => {
          const c = r.candidates[0];
          return (
            <div key={r.slug} style={{display:'flex',alignItems:'flex-start',gap:10,background:S.bg,padding:'8px 12px',borderRadius:2}}>
              <input type="checkbox" checked={!!sel[r.slug]} onChange={e => setSel({ ...sel, [r.slug]: e.target.checked })} style={{marginTop:3}} />
              <div style={{flex:1,minWidth:0}}>
                {head(r)}
                <div style={{fontSize:10,color:S.muted,marginTop:3}}>MusicBrainz: {mbLine(c)}</div>
                {quienEs(r, c)}
                {evidence(r)}
                <div style={{fontSize:10,marginTop:5,display:'flex',flexDirection:'column',gap:3}}>
                  {Object.entries(c.links || {}).map(([f, vals]) => (
                    <div key={f} style={{color:S.muted,display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
                      <span style={{minWidth:80}}>{LINK_FIELD_LABEL[f] || f}</span>{perfil(vals[0])}
                    </div>
                  ))}
                  {Object.keys(c.links || {}).length === 0 && <span style={{color:S.muted}}>no links — approves the MusicBrainz ID only</span>}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Review ── */}
      <div style={{fontSize:10,color:'#ffd24a',fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:8}}>
        Review one by one · {review.length}
      </div>
      <div style={{fontSize:10,color:S.muted,marginBottom:10,lineHeight:1.5}}>
        Pick the MusicBrainz entity that is really this one, then the links to keep. A field with two
        values starts empty on purpose. <strong>None of these</strong> rejects every candidate in the row.
      </div>
      <div style={{display:'flex',flexDirection:'column',gap:8}}>
        {review.length === 0 && <div style={{fontSize:11,color:S.muted,padding:'14px 0',textAlign:'center'}}>Nothing to review for {kindTab === 'artist' ? 'artists' : 'labels'}.</div>}
        {review.map(r => {
          const cur = r.candidates.find(c => c.mbid === pick[r.slug]) || r.candidates[0];
          const f = fields[r.slug] || {};
          return (
            <div key={r.slug} style={{background:S.bg,padding:'10px 12px',borderRadius:2,borderLeft:'2px solid #ffd24a'}}>
              {head(r)}
              <div style={{fontSize:10,color:'#ffd24a',marginTop:3}}>{LINK_WHY[r.bucketWhy] || r.bucketWhy}</div>
              {quienEs(r, cur)}
              {evidence(r)}
              <div style={{marginTop:8,display:'flex',flexDirection:'column',gap:4}}>
                {r.candidates.map(c => (
                  <label key={c.mbid} style={{fontSize:10,color:S.muted,display:'flex',gap:6,alignItems:'baseline',cursor:'pointer'}}>
                    <input type="radio" name={`mb-${r.slug}`} checked={cur?.mbid === c.mbid}
                      onChange={() => { setPick({ ...pick, [r.slug]: c.mbid }); setFields({ ...fields, [r.slug]: defaultsFor(r, c.mbid) }); }} />
                    <span>{mbLine(c)} · {c.why === 'discogs-id' ? 'via Discogs ID' : `name match${c.score ? ` (${c.score})` : ''}`}</span>
                  </label>
                ))}
              </div>
              {cur && Object.keys(cur.links || {}).length > 0 && (
                <div style={{marginTop:8,paddingLeft:18,display:'flex',flexDirection:'column',gap:8}}>
                  {Object.entries(cur.links).map(([field, vals]) => {
                    const sel = f[field] || [];
                    // Dos cuentas pueden ser las dos buenas —la personal y la del
                    // sello—: se marcan las que valgan y la primera manda.
                    const toggle = (value) => {
                      const next = sel.includes(value) ? sel.filter(x => x !== value) : [...sel, value];
                      setFields({ ...fields, [r.slug]: { ...f, [field]: next } });
                    };
                    const primero = (value) => setFields({ ...fields, [r.slug]: { ...f, [field]: [value, ...sel.filter(x => x !== value)] } });
                    return (
                      <div key={field} style={{fontSize:10,color:S.muted,display:'flex',gap:8,flexWrap:'wrap',alignItems:'flex-start'}}>
                        <span style={{minWidth:80,paddingTop:2}}>{LINK_FIELD_LABEL[field] || field}</span>
                        <div style={{display:'flex',flexDirection:'column',gap:4,flex:1,minWidth:260}}>
                          {vals.map(v => (
                            <div key={v.value} style={{display:'flex',gap:6,alignItems:'center',flexWrap:'wrap'}}>
                              <label style={{display:'flex',gap:4,alignItems:'center',cursor:'pointer'}}>
                                <input type="checkbox" checked={sel.includes(v.value)} onChange={() => toggle(v.value)} />
                              </label>
                              {perfil(v)}
                              <span style={{fontSize:9}}>({v.from.join('+')})</span>
                              {/* "main" solo dice algo cuando hay mas de una cuenta elegida. */}
                              {vals.length > 1 && sel.includes(v.value) && (sel[0] === v.value
                                ? <span style={{fontSize:8,fontWeight:700,letterSpacing:1,textTransform:'uppercase',color:'#080808',background:S.accent,padding:'2px 5px',borderRadius:2}}>main</span>
                                : <button onClick={() => primero(v.value)} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,borderRadius:2,cursor:'pointer',fontSize:8,letterSpacing:1,textTransform:'uppercase',padding:'2px 5px'}}>make main</button>)}
                            </div>
                          ))}
                          {sel.length === 0 && <span style={{fontSize:9}}>none — nothing kept for this field</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              <div style={{display:'flex',gap:6,marginTop:10}}>
                <Btn ch={busy ? '…' : 'Approve'} onClick={() => approveRow(r)} disabled={busy || !cur} />
                <Btn ch="None of these" variant="ghost" onClick={() => rejectRow(r)} disabled={busy} />
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Sets destacados ── */}
      <div style={{marginTop:28,paddingTop:20,borderTop:`1px solid ${S.border}`}}>
        <div style={{fontSize:10,color:S.accent,fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:8}}>
          Featured sets
        </div>
        <div style={{fontSize:10,color:S.muted,marginBottom:10,lineHeight:1.5}}>
          Paste a <strong>YouTube video, SoundCloud track or Mixcloud show</strong> and it&apos;s resolved by
          oEmbed — no API key. An account URL is not a set and gets refused. The order here is the order
          the shop shows; drag isn&apos;t needed, just move them up.
        </div>
        <div style={{display:'flex',gap:6,marginBottom:10,flexWrap:'wrap'}}>
          <input value={setQ} onChange={e=>setSetQ(e.target.value)} placeholder="Find an entity…"
            style={{flex:1,minWidth:180,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'7px 10px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
          <select value={setSlug} onChange={e=>loadSets(e.target.value)}
            style={{flex:1,minWidth:200,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'7px 10px',fontSize:11,fontFamily:'inherit',outline:'none'}}>
            <option value="">— pick an entity —</option>
            {(ents || []).filter(e => {
              const q = setQ.trim().toLowerCase();
              return (e.roles || []).includes(kindTab) && (!q || e.display.toLowerCase().includes(q) || e.slug.includes(q));
            }).slice(0, 80).map(e => <option key={e.slug} value={e.slug}>{e.display} · {e.total}</option>)}
          </select>
        </div>
        {setSlug && (
          <div style={{background:S.bg,padding:'10px 12px',borderRadius:2}}>
            <div style={{display:'flex',gap:6,marginBottom:10,flexWrap:'wrap'}}>
              <input value={setUrl} onChange={e=>setSetUrl(e.target.value)} onKeyDown={e=>e.key==='Enter'&&addSet()}
                placeholder="https://www.youtube.com/watch?v=… · https://soundcloud.com/user/track · https://www.mixcloud.com/user/show/"
                style={{flex:1,minWidth:260,background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'7px 10px',fontSize:11,fontFamily:'inherit',outline:'none'}} />
              <Btn ch={busy?'…':'Add set'} onClick={addSet} disabled={busy||!setUrl.trim()} />
            </div>
            {sets === null && <div style={{fontSize:10,color:S.muted}}>Loading…</div>}
            {sets && sets.items.length === 0 && <div style={{fontSize:10,color:S.muted}}>No sets yet — the Listen block won&apos;t show anything for this entity.</div>}
            {(sets?.items || []).map((it, i) => (
              <div key={it.id} style={{display:'flex',alignItems:'center',gap:10,padding:'6px 0',borderTop:i?`1px solid ${S.border}`:'none'}}>
                <span style={{fontSize:10,color:S.muted,width:16}}>{i + 1}</span>
                {it.thumbnail && <img src={it.thumbnail} alt="" width="56" height="32" style={{objectFit:'cover',borderRadius:2,background:S.border}} />}
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:11,color:S.text}}>{it.title || it.url}</div>
                  <div style={{fontSize:10,color:S.muted}}>
                    {it.source}{it.author ? ` · ${it.author}` : ''}{it.publishedAt ? ` · ${it.publishedAt.slice(0,10)}` : ''}
                    {it.via === 'search' ? ' · from search' : ''}
                  </div>
                </div>
                <a href={it.url} target="_blank" rel="noreferrer" style={{color:S.accent,textDecoration:'none',border:`1px solid ${S.border}`,borderRadius:2,padding:'1px 6px',fontSize:9,letterSpacing:1,textTransform:'uppercase'}}>open ↗</a>
                <button disabled={busy||i===0} onClick={()=>setsCall('sets-order',{slug:setSlug,ids:[it.id,...sets.items.filter(x=>x.id!==it.id).map(x=>x.id)]})}
                  style={{background:'none',border:`1px solid ${S.border}`,color:i===0?S.border:S.muted,borderRadius:2,cursor:i===0?'default':'pointer',fontSize:9,padding:'2px 6px'}}>↑ first</button>
                <button disabled={busy} onClick={()=>setsCall('sets-remove',{slug:setSlug,id:it.id})}
                  style={{background:'none',border:`1px solid ${S.border}`,color:S.danger,borderRadius:2,cursor:'pointer',fontSize:9,padding:'2px 6px'}}>remove</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── Candidatos de la busqueda de YouTube ── */}
      <div style={{marginTop:24,paddingTop:18,borderTop:`1px solid ${S.border}`}}>
        <div style={{fontSize:10,color:'#ffd24a',fontWeight:700,letterSpacing:1,textTransform:'uppercase',marginBottom:8}}>
          Set candidates from YouTube search · {(cands || []).reduce((n, c) => n + c.candidates.length, 0)}
        </div>
        <div style={{fontSize:10,color:S.muted,marginBottom:10,lineHeight:1.5}}>
          Proposed by <span style={{fontFamily:'monospace'}}>entities-youtube-candidates.mjs</span>. Search is a
          generator, not a source: nothing here is shown in the shop until you add it, and anything you
          leave rots away on its own after 30 days. Checking a video and pressing Add keeps it; the rest
          of that row is discarded.
        </div>
        {(cands || []).length === 0 && <div style={{fontSize:11,color:S.muted,padding:'10px 0'}}>Nothing waiting.</div>}
        {(cands || []).map(row => (
          <div key={row.slug} style={{background:S.bg,padding:'10px 12px',borderRadius:2,borderLeft:'2px solid #ffd24a',marginBottom:8}}>
            <div style={{fontSize:12,color:S.text,marginBottom:6}}>{row.slug}</div>
            {row.candidates.map(c => (
              <label key={c.id} style={{display:'flex',alignItems:'center',gap:10,padding:'4px 0',cursor:'pointer'}}>
                <input type="checkbox" checked={!!candSel[c.id]} onChange={e=>setCandSel({...candSel,[c.id]:e.target.checked})} />
                {c.thumbnail && <img src={c.thumbnail} alt="" width="56" height="32" style={{objectFit:'cover',borderRadius:2,background:S.border}} />}
                <span style={{flex:1,minWidth:0}}>
                  <span style={{fontSize:11,color:S.text,display:'block'}}>{c.title}</span>
                  <span style={{fontSize:10,color:S.muted}}>{c.author}{c.publishedAt ? ` · ${c.publishedAt.slice(0,10)}` : ''} · found with “{c.query}”</span>
                </span>
                <a href={c.url} target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()}
                  style={{color:S.accent,textDecoration:'none',border:`1px solid ${S.border}`,borderRadius:2,padding:'1px 6px',fontSize:9,letterSpacing:1,textTransform:'uppercase'}}>open ↗</a>
              </label>
            ))}
            <div style={{display:'flex',gap:6,marginTop:8}}>
              <Btn ch={busy?'…':`Add selected (${row.candidates.filter(c=>candSel[c.id]).length})`}
                onClick={()=>approveCands(row.slug, row.candidates.filter(c=>candSel[c.id]).map(c=>c.id))}
                disabled={busy||!row.candidates.some(c=>candSel[c.id])} />
              <Btn ch="None of these" variant="ghost" onClick={()=>approveCands(row.slug, [])} disabled={busy} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function AdminPanel({ records, onUpdate, onAdd, onDelete, onLogout, onLoadMore, hasMore, loadingMore }) {
  const [tab,setTab]=useState('zip');
  const [editing,setEditing]=useState(null);
  const [invPage,setInvPage]=useState(1);
  const [invSearch,setInvSearch]=useState('');
  const PAGE_SIZE = 20;
  const adj=(id,d)=>{const r=records.find(r=>r.id===id);onUpdate(id,{stock:Math.max(0,(r?.stock||0)+d)});};
  const tabBtn=(key,label)=><button onClick={()=>setTab(key)} style={{background:tab===key?S.accent:S.border,color:tab===key?'#080808':S.muted,border:'none',borderRadius:2,cursor:'pointer',fontSize:9,fontWeight:tab===key?700:400,letterSpacing:1.5,textTransform:'uppercase',padding:'7px 16px'}}>{label}</button>;
  const filtered = records.filter(r => !invSearch || `${r.title} ${r.artist} ${r.label} ${r.catalog}`.toLowerCase().includes(invSearch.toLowerCase()));
  const totalPages = Math.ceil(filtered.length / PAGE_SIZE);
  const pageRecords = filtered.slice((invPage-1)*PAGE_SIZE, invPage*PAGE_SIZE);
  return (
    <div style={{maxWidth:860,margin:'0 auto',padding:'36px 20px'}}>
      {editing&&<EditModal record={editing} onSave={updated=>onUpdate(updated.id,updated)} onClose={()=>setEditing(null)} />}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:28}}>
        <div><h1 style={{margin:0,fontSize:18,fontWeight:800}}>Admin Panel</h1><div style={{fontSize:10,color:S.muted,marginTop:4}}>{records.length} records · {records.reduce((s,r)=>s+r.stock,0)} units in stock{hasMore?' · more in Shopify':''}</div></div>
        <Btn ch="Logout" variant="ghost" onClick={onLogout} />
      </div>
      <div style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:3,padding:22,marginBottom:28}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:14}}>Add New Record</div>
        <div style={{display:'flex',gap:6,marginBottom:18,flexWrap:'wrap'}}>
          {tabBtn('zip','📦 W&S Import')}
          {tabBtn('kudos','🎵 Kudos Import')}
          {tabBtn('dbh','🏠 DBH Import')}
          {tabBtn('mt','🇮🇹 MT Import')}
          {tabBtn('rh','💎 Rush Hour Import')}
          {tabBtn('tv','🥁 Triple Vision')}
          {tabBtn('rd','💿 Rubadub Import')}
          {tabBtn('preorder','📅 Pre-order')}
          {tabBtn('subwax','🎧 Subwax')}
          {tabBtn('review','💿 Discogs Review')}
          {tabBtn('ebay','🛒 eBay')}
          {tabBtn('entities','🏷️ Entities')}
          {tabBtn('newsletter','✉️ Newsletter')}
        </div>
        {tab==='zip'   && <ZipImporter />}
        {tab==='kudos' && <KudosImporter />}
        {tab==='dbh'   && <DBHImporter />}
        {tab==='mt'    && <MotherTongueImporter />}
        {tab==='rh'    && <RushHourImporter />}
        {tab==='tv'    && <TripleVisionImporter />}
        {tab==='rd'    && <RubadubImporter />}
        {tab==='preorder' && <PreorderImporter />}
        {tab==='subwax' && <SubwaxPanel />}
        {tab==='review'&& <DiscogsReviewPanel />}
        {tab==='ebay'&& <EbayPanel />}
        {tab==='entities'&& <EntitiesPanel />}
        {tab==='newsletter'&& <NewsletterPanel />}
      </div>
      <div style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:3,padding:22,marginBottom:28}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase',marginBottom:14}}>📸 Content · Instagram Stories</div>
        <StoriesGenerator />
      </div>
      <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:10,flexWrap:'wrap'}}>
        <div style={{fontSize:9,color:S.muted,letterSpacing:2,textTransform:'uppercase'}}>Inventory</div>
        <input value={invSearch} onChange={e=>{setInvSearch(e.target.value);setInvPage(1);}} placeholder="Search inventory…" style={{background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'4px 10px',fontSize:11,fontFamily:'inherit',outline:'none',flex:1,minWidth:120,maxWidth:220}} />
        <span style={{fontSize:9,color:S.muted}}>{filtered.length} records</span>
        {hasMore&&<button onClick={onLoadMore} disabled={loadingMore} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1,textTransform:'uppercase',padding:'4px 10px',borderRadius:2}}>{loadingMore?'Loading…':'Load All from Shopify'}</button>}
      </div>
      <div style={{display:'flex',flexDirection:'column',gap:1}}>
        {pageRecords.map(r=>(
          <div key={r.id} style={{display:'flex',alignItems:'center',gap:12,background:S.surf,padding:'10px 14px',borderRadius:2,flexWrap:'wrap'}}>
            <div style={{width:40,height:40,borderRadius:2,background:`linear-gradient(${r.g})`,backgroundImage:coverSrc(r.coverUrl)?`url(${coverSrc(r.coverUrl)})`:'none',backgroundSize:'cover',flexShrink:0}} />
            <div style={{flex:1,minWidth:120}}><div style={{fontSize:12,fontWeight:700,color:S.text,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{r.title}</div><div style={{fontSize:9,color:S.muted}}>{r.artist} · {r.label}</div></div>
            <div style={{fontSize:12,color:S.accent,fontWeight:800}}>{precioDe(r)}</div>
            <div style={{display:'flex',alignItems:'center',gap:6}}>
              <button onClick={()=>adj(r.id,-1)} style={{width:22,height:22,borderRadius:2,background:S.border,border:'none',cursor:'pointer',color:S.text,fontSize:14}}>-</button>
              <span style={{fontSize:13,fontWeight:700,color:r.stock===0?S.danger:r.stock<=3?'#ff8800':S.text,width:24,textAlign:'center'}}>{r.stock}</span>
              <button onClick={()=>adj(r.id,1)} style={{width:22,height:22,borderRadius:2,background:S.border,border:'none',cursor:'pointer',color:S.text,fontSize:14}}>+</button>
            </div>
            <button onClick={()=>setEditing(r)} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1,textTransform:'uppercase',padding:'4px 10px',borderRadius:2}}>Edit</button>
            <button onClick={()=>onDelete(r.id)} style={{background:'none',border:'none',color:S.muted,cursor:'pointer',fontSize:13,padding:4}}>🗑</button>
          </div>
        ))}
      </div>
      {totalPages > 1 && (
        <div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:8,marginTop:16}}>
          <button onClick={()=>setInvPage(p=>Math.max(1,p-1))} disabled={invPage===1} style={{background:S.border,border:'none',color:invPage===1?S.muted:S.text,cursor:invPage===1?'not-allowed':'pointer',borderRadius:2,padding:'5px 12px',fontSize:10}}>← Prev</button>
          <span style={{fontSize:10,color:S.muted}}>{invPage} / {totalPages} · {filtered.length} records</span>
          <button onClick={()=>setInvPage(p=>Math.min(totalPages,p+1))} disabled={invPage===totalPages} style={{background:S.border,border:'none',color:invPage===totalPages?S.muted:S.text,cursor:invPage===totalPages?'not-allowed':'pointer',borderRadius:2,padding:'5px 12px',fontSize:10}}>Next →</button>
        </div>
      )}
    </div>
  );
}

// ── SUBWAX PLAYER ─────────────────────────────────────────────
// El player de la stocklist de Subwax vive en /subwax/ (public/subwax/index.html,
// pagina aparte servida por Pages): escuchar la stocklist, armar el Order Form
// y el Pre-order Form y llevar el libro de pedidos. Datos del worker
// (?action=subwax-stock / subwax-refresh / subwax-order, src/lib/subwax.ts),
// con el mismo secreto de admin. Aqui solo el acceso y el resumen.
function SubwaxPanel() {
  const [secret] = useMailSecret();   // [valor, setter]: solo el valor
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!secret) return;
    let vivo = true;
    fetch(`${WORKER_URL}?action=subwax-stock`, { headers: { 'Authorization': `Bearer ${secret}` } })
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then(j => { if (vivo) setInfo({ ...j, leido_at: Date.now() }); })
      .catch(e => { if (vivo) setErr(e.message); });
    return () => { vivo = false; };
  }, [secret]);
  const rows = info?.stock?.rows || [];
  const orders = info?.orders || [];
  const pre = rows.filter(r => r.section === 'PRE ORDERS').length;
  const elegidos = Object.values(info?.bandeja || {}).filter(b => b.decision === 'preorder').length;
  const linea = { fontSize: 11, color: S.muted, lineHeight: 1.7 };
  return (
    <div>
      <div style={{ fontSize: 11, color: S.muted, lineHeight: 1.6, marginBottom: 14, maxWidth: 620 }}>
        Stocklist de <b style={{ color: S.text }}>Subwax Distribution</b> para escuchar y pedir: Order Form (novedades y catálogo) y Pre-order Form, con el libro de lo ya pedido y el cruce con la tienda. Los pre-orders que exportes quedan como <b style={{ color: S.text }}>elegidos</b> en la bandeja del tab Pre-order, que es la que los sube a la tienda.
      </div>
      <a href="/subwax/" target="_blank" rel="noopener" style={{ display: 'inline-block', background: S.accent, color: '#080808', fontWeight: 700, fontSize: 10, letterSpacing: 1.5, textTransform: 'uppercase', padding: '10px 16px', borderRadius: 2, textDecoration: 'none' }}>Abrir el Subwax Player ↗</a>
      <div style={{ marginTop: 14 }}>
        {err && <div style={{ ...linea, color: S.danger }}>No se pudo leer el estado: {err}</div>}
        {!err && !info && <div style={linea}>Leyendo estado…</div>}
        {info && !info.stock && <div style={linea}>Aún no hay stocklist guardada: el player la baja al abrirlo (y luego cada día a las 06:00 UTC).</div>}
        {info?.stock && (
          <div style={linea}>
            Stocklist de hace {(() => { const h = Math.round((info.leido_at - Date.parse(info.stock.updated_at)) / 36e5); return !(h >= 0) ? '?' : h < 48 ? `${h} h` : `${Math.round(h / 24)} días`; })()} · {rows.length} discos ({pre} en pre-order) · {rows.filter(r => r.shop).length} ya en la tienda · {rows.filter(r => r.embed).length} con audio
            <br />Pedidos anotados: {orders.length} ({orders.filter(o => o.status === 'draft').length} borradores, {orders.filter(o => o.status === 'sent').length} enviados) · elegidos de Subwax en la bandeja: {elegidos}
            {info.last_refresh && info.last_refresh.ok === false && <><br /><span style={{ color: S.danger }}>La última actualización falló: {info.last_refresh.error}</span></>}
          </div>
        )}
      </div>
    </div>
  );
}

// ── LOGIN ──────────────────────────────────────────────────────
function LoginScreen({ onLogin }) {
  // Antes: una contraseña escrita aqui, o sea en el bundle, que es publico. Ahora
  // se pide el secreto de admin y lo valida el worker (?action=admin-check,
  // comparacion en tiempo constante). Si vale, queda en memoria para toda la
  // sesion del admin (establecerSecretoAdmin).
  //
  // Formulario de verdad para el llavero de Safari y Chrome: <form>, usuario fijo
  // "admin" (autocomplete=username) y el secreto como current-password. Lo
  // recuerda el NAVEGADOR; la pagina no lo guarda en ningun sitio. Al acertar se
  // quita el formulario y se hace replaceState, que es la señal de envio que
  // Chromium usa para ofrecer guardarlo (Create Amazing Password Forms).
  const [secreto, setSecreto] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const entorno = WORKER_URL.includes('staging') ? 'staging' : 'producción';
  const attempt = async (e) => {
    if (e) e.preventDefault();
    const s = secreto.trim();
    if (!s || busy) return;
    setBusy(true); setErr('');
    try {
      const r = await fetch(`${WORKER_URL}?action=admin-check`, { headers: { 'Authorization': `Bearer ${s}` } });
      if (r.ok) {
        establecerSecretoAdmin(s);
        try { window.history.replaceState(window.history.state, '', window.location.href); } catch { /* da igual */ }
        onLogin();
        return;
      }
      setErr(r.status === 401 ? 'Secreto incorrecto' : `El worker respondió ${r.status}`);
    } catch (e2) {
      setErr(`Sin conexión con el worker: ${e2.message}`);
    }
    setBusy(false);
  };
  const campo = {width:'100%',background:S.bg,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'9px 12px',fontSize:12,fontFamily:'inherit',outline:'none',boxSizing:'border-box',marginBottom:12};
  return (
    <div style={{minHeight:'100vh',display:'flex',alignItems:'center',justifyContent:'center'}}>
      <form onSubmit={attempt} method="post" action="#" autoComplete="on" style={{width:300,background:S.surf,border:`1px solid ${S.border}`,borderRadius:3,padding:32}}>
        <div style={{fontSize:9,letterSpacing:3,color:S.muted,textTransform:'uppercase',marginBottom:12}}>Admin Access</div>
        <div style={{fontSize:10,color:S.muted,lineHeight:1.5,marginBottom:16}}>
          Secreto de admin de <b style={{color:S.text}}>{entorno}</b> (BOOTSTRAP_AUTH_SECRET). La página lo tiene en memoria hasta recargar; si quieres, que lo recuerde el llavero del navegador.
        </div>
        <label htmlFor="admin-usuario" style={{display:'block',fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:4}}>Usuario</label>
        <input id="admin-usuario" type="text" name="username" autoComplete="username" value="admin" readOnly style={{...campo, color:S.muted}} />
        <label htmlFor="admin-secreto" style={{display:'block',fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',marginBottom:4}}>Secreto</label>
        <input id="admin-secreto" type="password" name="password" autoComplete="current-password" value={secreto} onChange={e=>setSecreto(e.target.value)} placeholder="BOOTSTRAP_AUTH_SECRET" style={{...campo, border:`1px solid ${err?S.danger:S.border}`}} />
        <button type="submit" disabled={busy||!secreto.trim()} style={{width:'100%',background:busy||!secreto.trim()?S.border:S.accent,border:'none',color:busy||!secreto.trim()?S.muted:'#080808',cursor:busy?'wait':'pointer',fontSize:10,padding:'10px 14px',borderRadius:2,letterSpacing:1.5,textTransform:'uppercase',fontFamily:'inherit',fontWeight:700}}>
          {busy?'Comprobando…':'Enter'}
        </button>
        {err&&<div style={{fontSize:10,color:S.danger,marginTop:8,textAlign:'center'}}>{err}</div>}
      </form>
    </div>
  );
}

// ── PAGINAS DE POLITICAS ───────────────────────────────────────
// /shipping, /returns, /contact, /privacy, /terms y /legal (src/policies.mjs).
// El texto es el de Shopify, ya limpio por el worker (?action=shop-policies);
// aqui no hay ni una frase escrita a mano. En carga directa el texto ya viene
// en el HTML prerenderizado (scripts/prerender.mjs) y se lee de ahi antes de
// que React lo sustituya, sin pedir nada; navegando desde el pie se pide al
// worker.
const POLICY_CSS = `
.ho-policy{color:#efefef;font-size:15px;line-height:1.7;max-width:65ch}
.ho-policy p{margin:0 0 14px}
.ho-policy h2{color:#c8ff00;font-size:12px;font-weight:800;letter-spacing:2px;text-transform:uppercase;margin:30px 0 10px}
.ho-policy a{color:#c8ff00;text-decoration:underline;text-underline-offset:3px;overflow-wrap:anywhere}
.ho-policy ul{margin:0 0 14px;padding-left:20px}
.ho-policy li{margin:0 0 6px}
.ho-policy strong{color:#fff}
`;
let policiesCache = null;   // la respuesta del worker, una vez por sesion
function fetchShopPolicies() {
  if (!policiesCache) {
    policiesCache = fetch(`${WORKER_URL}?action=shop-policies`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .catch(e => { policiesCache = null; throw e; });
  }
  return policiesCache;
}
function PolicyPage({ page, onNavigate }) {
  const isMobile = useIsMobile(720);
  // Lo prerenderizado, si es esta misma pagina (se lee en el primer render,
  // antes de que React sustituya el contenido de #root).
  const [policy, setPolicy] = useState(() => {
    if (page.local) return ABOUT_PAGE;   // /about: el texto vive en policies.mjs
    const el = typeof document !== 'undefined' && document.querySelector(`[data-policy-type="${page.type}"]`);
    return el ? { title: el.getAttribute('data-policy-title') || page.title, lastUpdated: el.getAttribute('data-policy-updated') || '', html: el.innerHTML } : null;
  });
  const [err, setErr] = useState('');

  useEffect(() => {
    const antes = document.title;
    document.title = `${page.title} — House Only`;
    return () => { document.title = antes; };
  }, [page.title]);

  useEffect(() => {
    if (policy) return;
    let vivo = true;
    fetchShopPolicies()
      .then(d => {
        const p = (d.policies || []).find(x => x.type === page.type);
        if (!vivo) return;
        if (p) setPolicy({ title: p.title || page.title, lastUpdated: p.lastUpdated || '', html: p.html });
        else setErr('missing');
      })
      .catch(() => { if (vivo) setErr('error'); });
    return () => { vivo = false; };
  }, [page.type]); // eslint-disable-line react-hooks/exhaustive-deps

  const esContacto = page.type === 'CONTACT_INFORMATION';
  return (
    <div style={{ maxWidth:1100, margin:'0 auto', padding:isMobile?'24px 16px 8px':'34px 20px 8px', textAlign:'left' }}>
      <style>{POLICY_CSS}</style>
      {/* Sin logo grande: ya esta en la cabecera. Orden: titulo, "Last updated",
          texto, pie (y en /contact, el correo y los enlaces bajo el titulo). */}
      <h1 style={{ fontSize:isMobile?26:34, fontWeight:800, letterSpacing:'-0.6px', margin:'4px 0 0', color:S.text }}>{policy?.title || page.title}</h1>
      {policy?.lastUpdated && <div style={{ fontSize:12, color:S.muted, marginTop:8 }}>{policy.lastUpdated}</div>}
      <div style={{ height:22 }} />

      {esContacto && (
        <div style={{ marginBottom:28 }}>
          <a href={`mailto:${CONTACT_LINKS.email}`} style={{ display:'inline-block', color:S.accent, fontSize:isMobile?22:30, fontWeight:800, letterSpacing:'-0.4px', textDecoration:'none', overflowWrap:'anywhere' }}>{CONTACT_LINKS.email}</a>
          <div style={{ display:'flex', gap:18, flexWrap:'wrap', marginTop:12, fontSize:12, letterSpacing:1.5, textTransform:'uppercase' }}>
            <a href={CONTACT_LINKS.instagram.url} target="_blank" rel="noopener noreferrer" style={{ color:S.accent, textDecoration:'none' }}>Instagram {CONTACT_LINKS.instagram.label} ↗</a>
            <a href={CONTACT_LINKS.discogs.url} target="_blank" rel="noopener noreferrer" style={{ color:S.accent, textDecoration:'none' }}>{CONTACT_LINKS.discogs.label} ↗</a>
          </div>
        </div>
      )}

      {policy ? (
        <div className="ho-policy" dangerouslySetInnerHTML={{ __html: policy.html }} />
      ) : err ? (
        <p style={{ color:S.muted, fontSize:13 }}>{"We couldn't load this page right now. Please try again in a moment."}</p>
      ) : (
        <div style={{ color:S.muted, fontSize:12 }}>Loading…</div>
      )}

      <div style={{ margin:'34px 0 8px' }}>
        <ILink to="/" onNavigate={onNavigate} style={{ display:'inline-block', fontSize:10, fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', color:'#080808', background:S.accent, borderRadius:2, padding:'10px 18px' }}>Back to the shop</ILink>
      </div>
    </div>
  );
}

function Nav({ onLogo, children }) {
  const isMobile = useIsMobile(720);
  return (
    <nav style={{position:'sticky',top:0,zIndex:200,background:'rgba(8,8,8,0.96)',backdropFilter:'blur(8px)',borderBottom:`1px solid ${S.border}`,padding:isMobile?'8px 14px':'0 16px',minHeight:52,height:isMobile?'auto':52,display:'flex',flexWrap:isMobile?'wrap':'nowrap',alignItems:'center',justifyContent:'space-between',gap:isMobile?8:8}}>
      <Logo scale={0.65} onClick={onLogo} />
      {children}
    </nav>
  );
}

// ── PORTAL DE CLIENTE: FOLLOWS Y FICHAS DE ENTIDAD (fase 5b) ────
// docs/entities.md. Tres pantallas nuevas y un enlace: /account con una
// estanteria por entidad seguida, /artist/{slug} y /label/{slug} publicas, y el
// artista y el sello de cada ficha de producto apuntando a ellas.
//
// El portal habla con el worker del entorno, como todo lo demas.
const PORTAL_WORKER_URL = WORKER_URL;

async function portalGet(action, params = {}) {
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  const r = await fetch(`${PORTAL_WORKER_URL}?action=${action}${qs ? '&' + qs : ''}`);
  if (!r.ok) throw new Error(`${action}: HTTP ${r.status}`);
  return r.json();
}

async function portalSend(action, method, body) {
  const r = await fetch(`${PORTAL_WORKER_URL}?action=${action}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d?.error || `${action}: HTTP ${r.status}`);
  return d;
}

const fetchAccountHome  = session        => portalGet('account-home', { session });
const fetchEntityPublic = (slug, limit)  => portalGet('entity-public', { slug, limit });
const lookupEntity      = (kind, raw)    => portalGet('entity-lookup', { kind, raw });
const followAdd         = (session, slug) => portalSend('follows', 'POST', { session, slug });
const followRemove      = (session, slug) => portalSend('follows', 'DELETE', { session, slug });

// La ficha de producto pregunta por el mismo artista muchas veces en una sesion.
const lookupCache = new Map();

// Seguir desde la ficha sin sesion manda a entrar. El slug se guarda aqui para
// aplicarlo al volver: el cliente pulso Follow, y volver con el boton todavia
// en Follow es no haberle hecho caso.
const PENDING_FOLLOW_KEY = 'ho_pending_follow';
function savePendingFollow(slug) {
  try { localStorage.setItem(PENDING_FOLLOW_KEY, slug); } catch { /* modo privado */ }
}
function takePendingFollow() {
  try {
    const v = localStorage.getItem(PENDING_FOLLOW_KEY);
    if (v) localStorage.removeItem(PENDING_FOLLOW_KEY);
    return v || '';
  } catch { return ''; }
}
async function lookupEntityCached(kind, raw) {
  const key = `${kind}:${raw}`;
  if (lookupCache.has(key)) return lookupCache.get(key);
  const p = lookupEntity(kind, raw).then(d => d.entities || []).catch(() => []);
  lookupCache.set(key, p);
  return p;
}

const entityPath = e => `/${(e.roles || []).includes('label') && !(e.roles || []).includes('artist') ? 'label' : 'artist'}/${e.slug}/`;
const roleLabel  = e => ((e.roles || []).includes('artist') && (e.roles || []).includes('label'))
  ? 'Artist & Label' : ((e.roles || []).includes('label') ? 'Label' : 'Artist');

/** Enlace interno que no recarga la pagina. */
function ILink({ to, onNavigate, children, style }) {
  return (
    <a href={to} style={{ color:'inherit', textDecoration:'none', ...style }}
       onClick={e => { if (e.metaKey||e.ctrlKey||e.shiftKey||e.button) return; e.preventDefault(); onNavigate(to); }}>
      {children}
    </a>
  );
}

/** Boton de seguir. Sin sesion manda a entrar y vuelve a esta misma pagina. */
/**
 * `tone`: 'primary' solo en la ficha de entidad, donde seguir ES la accion de la
 * pagina. En la ficha de producto y en el portal va en secundario: el unico
 * bloque amarillo de una ficha tiene que ser Add to Cart, o compiten dos
 * llamadas a la accion y gana la que no vende.
 */
function FollowButton({ slug, following, auth, onSignIn, onChange, size = 'md', tone = 'secondary' }) {
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState(following);
  useEffect(() => { setState(following); }, [following]);

  const click = async () => {
    if (!auth?.session) { savePendingFollow(slug); onSignIn(); return; }
    setBusy(true);
    try {
      const next = !state;
      // Optimista: el boton responde al dedo, no a la red. Si falla, vuelve.
      setState(next);
      if (next) await followAdd(auth.session, slug); else await followRemove(auth.session, slug);
      onChange?.(slug, next);
      // Primer follow: preguntar por los avisos. El gancho decide si toca.
      if (next) askAlertsHook?.(slug);
    } catch {
      setState(s => !s);
    } finally { setBusy(false); }
  };

  const pad = size === 'sm' ? '4px 9px' : '9px 16px';
  const solido = tone === 'primary' && !state;
  return (
    <button onClick={click} disabled={busy} style={{
      background: solido ? S.accent : 'transparent',
      color: solido ? S.bg : (state ? S.accent : S.text),
      border: `1px solid ${solido ? S.accent : (state ? S.accent : S.border)}`,
      borderRadius:2, cursor: busy ? 'wait' : 'pointer',
      fontFamily:'inherit', fontWeight:700, fontSize: size === 'sm' ? 9 : 10, letterSpacing:1.5,
      textTransform:'uppercase', padding:pad, whiteSpace:'nowrap', opacity: busy ? 0.6 : 1,
      verticalAlign:'middle', lineHeight:1.6,
    }}>{state ? '✓ Following' : '+ Follow'}</button>
  );
}

/** Marca de "ya lo tienes" sobre la portada. */
function OwnedBadge() {
  return (
    <div style={{ position:'absolute', left:6, top:6, background:S.accent, color:S.bg, fontSize:8,
      fontWeight:700, letterSpacing:1.2, textTransform:'uppercase', padding:'3px 6px', borderRadius:2 }}>
      You have it
    </div>
  );
}

/** Una tarjeta de disco. El enlace es de verdad: navegar recarga la ficha. */
function ReleaseCard({ p, precio, width = 150 }) {
  return (
    <a href={`/products/${p.slug}/`} style={{ display:'block', width, flex:`0 0 ${width}px`, scrollSnapAlign:'start', color:'inherit', textDecoration:'none' }}>
      <div style={{ position:'relative', width, height:width, background:S.surf, borderRadius:2, overflow:'hidden' }}>
        {p.imageUrl
          ? <img src={`${p.imageUrl.split('?')[0]}?width=${width * 2}`} alt="" loading="lazy" style={{ width:'100%', height:'100%', objectFit:'cover', opacity: p.owned ? 0.55 : 1 }} />
          : null}
        {p.owned && <OwnedBadge />}
      </div>
      <div style={{ fontSize:12, fontWeight:600, marginTop:8, lineHeight:1.35, minHeight:'2.7em', display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical', overflow:'hidden' }}>{p.title}</div>
      <div style={{ fontSize:11, color:S.muted, marginTop:3, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{p.vendor}</div>
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:6, marginTop:6 }}>
        <span style={{ fontSize:12, fontWeight:600 }}>{precioDe(precio)}</span>
        {p.forthcoming
          ? <span style={{ fontSize:8, letterSpacing:1.2, textTransform:'uppercase', color:S.bg, background:S.accent, fontWeight:700, padding:'2px 5px', borderRadius:2 }}>Pre-order</span>
          : p.stock > 0
            ? <span style={{ fontSize:8, letterSpacing:1.2, textTransform:'uppercase', color:S.muted }}>{p.stock} left</span>
            : <span style={{ fontSize:8, letterSpacing:1.2, textTransform:'uppercase', color:S.muted }}>Sold out</span>}
      </div>
    </a>
  );
}

/**
 * Una estanteria por entidad. Se desliza con el pulgar: `overflow-x:auto` con
 * scroll-snap y sin barra visible en movil, que es donde se usa esto.
 */
/**
 * Lo que se puede escuchar de una entidad (fase 7D, docs/entities.md).
 *
 * Orden fijo, el mismo en la estanteria y en la ficha: sets destacados primero
 * —que son los que ha elegido una persona—, luego los perfiles, y el tour
 * aparte. **Enlaces, nunca reproductores incrustados**: se abre la fuente, que
 * es donde el artista cobra y donde estan sus datos.
 *
 * El worker devuelve `listen: null` cuando no hay nada aprobado, y entonces
 * este bloque no existe: un "Listen" vacio es peor que no tenerlo.
 */
/**
 * El reproductor de cada fuente, para sonar DENTRO de la ficha. Se decidio el
 * 2026-09-18: mandar al cliente a YouTube para escuchar un set es mandarlo
 * fuera de la tienda, y aqui es donde compra discos.
 *
 * Son los reproductores OFICIALES de cada sitio —lo que sus terminos piden— y
 * no se cargan hasta que alguien pulsa play. YouTube va por youtube-nocookie.
 * `embeddable: false` (lo marca la busqueda con la Data API) cae a enlace: mas
 * vale un enlace que un recuadro que dice "video no disponible".
 */
function embedSrc(st) {
  if (st.embeddable === false) return null;
  if (st.source === 'youtube') {
    const id = (st.id || '').split(':')[1];
    return id ? `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0&modestbranding=1` : null;
  }
  if (st.source === 'soundcloud') {
    return `https://w.soundcloud.com/player/?url=${encodeURIComponent(st.url)}&auto_play=true&hide_related=true&show_comments=false&show_teaser=false&color=%23c8ff00`;
  }
  if (st.source === 'mixcloud') {
    const feed = st.url.replace(/^https?:\/\/(www\.)?mixcloud\.com/, '');
    return `https://player-widget.mixcloud.com/widget/iframe/?feed=${encodeURIComponent(feed)}&autoplay=1&hide_cover=1&light=0`;
  }
  return null;
}

/**
 * El perfil de una entidad, sonando aqui dentro. Lo mismo que con los sets: si
 * hay que salir de la tienda para escuchar, se pierde al cliente.
 *   - SoundCloud y Mixcloud: su widget acepta la URL del perfil y suena lo
 *     ultimo que han subido.
 *   - YouTube: no hay embed de canal, pero si de su lista de subidas: el id del
 *     canal empieza por UC y su lista de subidas es el mismo id con UU.
 *   - NTS no tiene widget: se queda como enlace.
 * Comprobado el 2026-09-18 con Pampa, Fokuz y Defected.
 */
function profileEmbedSrc(l) {
  if (l.kind === 'soundcloud') {
    return `https://w.soundcloud.com/player/?url=${encodeURIComponent(l.url)}&auto_play=true&hide_related=true&show_comments=false&show_teaser=false&color=%23c8ff00`;
  }
  if (l.kind === 'mixcloud') {
    return `https://player-widget.mixcloud.com/widget/iframe/?feed=${encodeURIComponent(`/${l.value}/`)}&autoplay=1&hide_cover=1&light=0`;
  }
  if (l.kind === 'youtube' && /^UC[\w-]{22}$/.test(l.value)) {
    return `https://www.youtube-nocookie.com/embed/videoseries?list=UU${l.value.slice(2)}&autoplay=1&rel=0`;
  }
  return null;
}

const LISTEN_ICON = { youtube:'▶', soundcloud:'~', mixcloud:'◴', nts:'◉', ra:'◆', songkick:'◇' };

function ListenBlock({ listen, compact }) {
  const isMobile = useIsMobile(720);
  // Que set esta sonando. Uno cada vez: dos reproductores a la vez es ruido.
  const [playing, setPlaying] = useState(null);
  if (!listen) return null;
  const { sets = [], links = [], events = [] } = listen;
  if (!sets.length && !links.length && !events.length) return null;

  const visibles = compact ? sets.slice(0, isMobile ? 1 : 2) : sets;

  // Un perfil: boton mientras no se toca, reproductor en cuanto se toca. Lo que
  // no tiene reproductor no llega hasta aqui — el worker no lo manda.
  const perfil = l => {
    const src = profileEmbedSrc(l);
    if (!src) return null;
    const clave = `perfil:${l.kind}`;
    if (playing !== clave) {
      return (
        <button key={clave} onClick={() => setPlaying(clave)}
          style={{ display:'inline-flex', alignItems:'center', gap:6, border:`1px solid ${S.border}`, borderRadius:2,
            padding:'6px 10px', background:'none', color:S.text, fontFamily:'inherit', fontSize:11, cursor:'pointer', whiteSpace:'nowrap' }}>
          <span style={{ color:S.accent }}>{LISTEN_ICON[l.kind] || '•'}</span>
          {l.label}
          {l.meta && <span style={{ color:S.muted, fontSize:10 }}>· {l.meta}</span>}
          <span style={{ color:S.accent, fontSize:10 }}>▶</span>
        </button>
      );
    }
    return (
      <div key={clave} style={{ width:'100%' }}>
        <div style={{ position:'relative', width:'100%', ...(l.kind === 'youtube' ? { aspectRatio:'16 / 9' } : { height: l.kind === 'mixcloud' ? 120 : 166 }), background:'#000' }}>
          <iframe src={src} title={l.label} loading="lazy" allowFullScreen
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture"
            style={{ position:'absolute', inset:0, width:'100%', height:'100%', border:0 }} />
        </div>
        <div style={{ fontSize:10, color:S.muted, marginTop:4 }}>
          {l.label}{l.meta ? ` · ${l.meta}` : ''}
        </div>
      </div>
    );
  };

  const ficha = st => (
    <div style={{ minWidth:0 }}>
      <div style={{ fontSize:12, lineHeight:1.35, overflow:'hidden', display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical' }}>
        {st.title || st.url}
      </div>
      {/* Sin enlace a la fuente: el credito lo lleva dentro el propio
          reproductor (nombre del canal, logo y su enlace), que es lo que piden
          sus terminos, y asi la pagina no saca a nadie fuera. */}
      <div style={{ fontSize:10, color:S.muted, marginTop:3 }}>
        {st.source}{st.author ? ` · ${st.author}` : ''}{st.publishedAt ? ` · ${st.publishedAt.slice(0,4)}` : ''}
      </div>
    </div>
  );

  return (
    <section style={{ marginTop: compact ? 12 : 30, textAlign:'left' }}>
      {/* El rotulo solo si hay algo que escuchar: con solo fechas, "Listen"
          encabezaba un hueco. */}
      {(visibles.length > 0 || links.length > 0) && (
        <div style={{ fontSize:9, letterSpacing:2.4, textTransform:'uppercase', color:S.muted, marginBottom:10 }}>Listen</div>
      )}

      {visibles.length > 0 && (
        <div style={{ display:'grid', gridTemplateColumns:`repeat(auto-fill,minmax(${isMobile?260:300}px,1fr))`, gap:12, marginBottom:links.length||events.length?14:0 }}>
          {visibles.map(st => {
            const src = embedSrc(st);
            const sonando = playing === st.id && src;
            return (
              <div key={st.id} style={{ border:`1px solid ${S.border}`, borderRadius:2, padding:8, minWidth:0 }}>
                {sonando ? (
                  <div style={{ position:'relative', width:'100%', ...(st.source === 'youtube'
                    ? { aspectRatio:'16 / 9' } : { height: st.source === 'mixcloud' ? 120 : 166 }), marginBottom:8, background:'#000' }}>
                    <iframe
                      src={src}
                      title={st.title || st.url}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture"
                      allowFullScreen
                      loading="lazy"
                      style={{ position:'absolute', inset:0, width:'100%', height:'100%', border:0 }}
                    />
                  </div>
                ) : (
                  // Caratula con boton: el reproductor de terceros no se carga
                  // hasta que alguien decide escuchar. Sin esto, cada ficha
                  // arrastra cinco iframes y sus cookies.
                  <button onClick={() => src && setPlaying(st.id)} disabled={!src}
                    style={{ position:'relative', display:'block', width:'100%', ...(st.source === 'youtube' ? { aspectRatio:'16 / 9' } : { height: 120 }),
                      marginBottom:8, padding:0, border:0, borderRadius:2, overflow:'hidden',
                      background:st.thumbnail?`#000 center/cover no-repeat url(${JSON.stringify(st.thumbnail)})`:S.border,
                      cursor:src?'pointer':'default' }}
                    aria-label={src ? `Play ${st.title || 'set'}` : 'Open at the source'}>
                    {src && (
                      <span style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent:'center' }}>
                        <span style={{ width:46, height:46, borderRadius:'50%', background:'rgba(8,8,8,.72)', border:`1px solid ${S.accent}`,
                          color:S.accent, display:'flex', alignItems:'center', justifyContent:'center', fontSize:16, paddingLeft:3 }}>▶</span>
                      </span>
                    )}
                  </button>
                )}
                {ficha(st)}
              </div>
            );
          })}
        </div>
      )}

      {compact && sets.length > visibles.length && (
        <div style={{ fontSize:10, color:S.muted, marginBottom:10 }}>+{sets.length - visibles.length} more on their page</div>
      )}

      {links.length > 0 && <div style={{ display:'flex', gap:8, flexWrap:'wrap', alignItems:'flex-start' }}>{links.map(perfil)}</div>}

      {events.length > 0 && (
        <div style={{ marginTop:16 }}>
          <div style={{ fontSize:9, letterSpacing:2.4, textTransform:'uppercase', color:S.muted, marginBottom:8 }}>Tour dates</div>

          {/* La lista es NUESTRA: sin widgets y sin sacar al cliente de aqui.
              Las fechas llegan ya formateadas del worker. */}
          {events.length > 0 && (
            <div style={{ border:`1px solid ${S.border}`, borderRadius:2 }}>
              {events.map((e, i) => (
                <div key={e.id} style={{ display:'flex', gap:12, alignItems:'baseline', padding:isMobile?'9px 10px':'10px 12px',
                  borderTop:i?`1px solid ${S.border}`:'none', flexWrap:'wrap' }}>
                  <span style={{ fontSize:11, color:S.accent, letterSpacing:1, textTransform:'uppercase', whiteSpace:'nowrap', minWidth:isMobile?0:92 }}>
                    {e.when}
                  </span>
                  <span style={{ flex:1, minWidth:0 }}>
                    <span style={{ display:'block', fontSize:12, color:S.text }}>{e.where}</span>
                    {e.venue && <span style={{ display:'block', fontSize:10, color:S.muted, marginTop:2 }}>{e.venue}{e.festival ? ' · festival' : ''}</span>}
                  </span>
                </div>
              ))}
            </div>
          )}

        </div>
      )}
    </section>
  );
}

function EntityShelf({ shelf, onNavigate }) {
  const isMobile = useIsMobile(720);
  const precios = usePrecios(shelf.items);
  const w = isMobile ? 136 : 156;
  const to = entityPath(shelf);
  return (
    <section style={{ marginTop:34 }}>
      <div style={{ display:'flex', alignItems:'baseline', justifyContent:'space-between', gap:12, marginBottom:12 }}>
        <div style={{ minWidth:0 }}>
          <ILink to={to} onNavigate={onNavigate} style={{ fontSize:isMobile?16:19, fontWeight:800, letterSpacing:'-0.3px' }}>{shelf.display}</ILink>
          <span style={{ fontSize:9, letterSpacing:2, textTransform:'uppercase', color:S.muted, marginLeft:9 }}>
            {roleLabel(shelf)}{shelf.owned > 0 ? ` · you have ${shelf.owned} of ${shelf.total}` : ` · ${shelf.total} records`}
          </span>
        </div>
        <ILink to={to} onNavigate={onNavigate} style={{ fontSize:9, letterSpacing:1.5, textTransform:'uppercase', color:S.accent, border:`1px solid ${S.border}`, borderRadius:2, padding:'5px 10px', whiteSpace:'nowrap' }}>
          All {shelf.total} →
        </ILink>
      </div>
      <div style={{ display:'flex', gap:12, overflowX:'auto', paddingBottom:12, scrollSnapType:'x mandatory', WebkitOverflowScrolling:'touch' }}>
        {shelf.items.map(p => <ReleaseCard key={p.handle} p={p} precio={precios[p.handle]} width={w} />)}
      </div>
      <ListenBlock listen={shelf.listen} compact />
    </section>
  );
}

/** Estado vacio: lo que ya ha mirado o comprado, a un clic de seguirlo. */
function PortalEmpty({ suggestions, auth, onSignIn, onChange }) {
  const wl = suggestions.filter(s => s.from === 'wishlist');
  const or = suggestions.filter(s => s.from === 'orders');

  // Cada sugerencia lleva la portada del disco que la justifica: sin ella la
  // lista es una tabla de nombres y nadie recuerda por que sale Frank Music.
  const tarjeta = s => (
    <div key={s.slug} style={{ display:'flex', alignItems:'center', gap:11, border:`1px solid ${S.border}`, background:S.bg, borderRadius:2, padding:8 }}>
      <div style={{ width:44, height:44, flex:'0 0 44px', background:S.surf, borderRadius:2, overflow:'hidden' }}>
        {s.coverUrl ? <img src={`${s.coverUrl.split('?')[0]}?width=88`} alt={s.coverTitle || ''} loading="lazy" style={{ width:'100%', height:'100%', objectFit:'cover' }} /> : null}
      </div>
      <div style={{ minWidth:0, flex:1, textAlign:'left' }}>
        <div style={{ fontSize:13, fontWeight:600, lineHeight:1.3, display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical', overflow:'hidden' }}>{s.display}</div>
        <div style={{ fontSize:9, letterSpacing:1.2, textTransform:'uppercase', color:S.muted, marginTop:2 }}>{roleLabel(s)} · {s.total}</div>
      </div>
      <FollowButton slug={s.slug} following={false} auth={auth} onSignIn={onSignIn} onChange={onChange} size="sm" />
    </div>
  );

  const grupo = (titulo, lista) => lista.length ? (
    <>
      <div style={{ fontSize:9, letterSpacing:2, textTransform:'uppercase', color:S.muted, margin:'24px 0 12px' }}>{titulo} · {lista.length}</div>
      <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(268px,1fr))', gap:8 }}>{lista.map(tarjeta)}</div>
    </>
  ) : null;

  return (
    <div style={{ border:`1px solid ${S.border}`, background:S.surf, borderRadius:3, padding:'34px 22px', marginTop:20 }}>
      <div style={{ textAlign:'center' }}>
        <div style={{ fontSize:20, fontWeight:800, marginBottom:10, color:S.text }}>Your shelves are empty</div>
        <p style={{ color:S.muted, fontSize:13, lineHeight:1.7, margin:'0 auto', maxWidth:460 }}>
          Your wishlist saves records. Following saves who makes them — every new release lands here.
        </p>
      </div>
      {grupo('From your wishlist', wl)}
      {grupo('From what you have bought', or)}
      {!wl.length && !or.length && (
        <p style={{ color:S.muted, fontSize:12, marginTop:22, textAlign:'center' }}>Open a release and follow its artist or label to start.</p>
      )}
    </div>
  );
}

// ── AVISOS DE NOVEDADES (fase 6) ───────────────────────────────
// Se pregunta UNA vez, en el primer follow. Una pregunta que se repite deja de
// leerse y se contesta que no por reflejo.
//
// El gancho es de modulo porque el boton de seguir vive en cinco sitios —ficha
// de producto, ficha de entidad, sugerencias, portal— y todos tienen que poder
// disparar el mismo prompt sin pasarse props por media aplicacion.
let askAlertsHook = null;
function registerAlertsHook(fn) { askAlertsHook = fn; }

const fetchAlertsState = session => portalGet('follow-alerts', { session });
const setAlertsPref = (session, enabled) => portalSend('follow-alerts', 'POST', { session, enabled });
const snoozeAlertsPrompt = session => portalSend('follow-alerts', 'POST', { session, snooze: true });

/** El doble opt-in que ya existe. Seguir a alguien NO suscribe a nada. */
async function joinNewsletter(email) {
  await fetch(`${WORKER_URL}?action=newsletter-subscribe`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, source: 'follow-alerts' }),
  });
}

/** El prompt de un toque. Sale una sola vez por cliente. */
function AlertsPrompt({ display, email, session, onDone, asked }) {
  const [busy, setBusy] = useState(false);
  const [newsletter, setNewsletter] = useState(false);   // desmarcada a proposito

  const responder = async (enabled) => {
    setBusy(true);
    try {
      await setAlertsPref(session, enabled);
      // El newsletter es una decision aparte y va por su propio doble opt-in:
      // nunca se suscribe a nadie por seguir a un artista.
      if (enabled && newsletter && email) await joinNewsletter(email);
    } catch { /* si falla, se le vuelve a preguntar la proxima vez */ }
    finally { setBusy(false); onDone(enabled); }
  };

  return (
    <div onClick={()=>onDone(null)} style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.7)', zIndex:9999, display:'flex', alignItems:'center', justifyContent:'center', padding:20 }}>
      <div onClick={e=>e.stopPropagation()} style={{ background:S.surf, border:`1px solid ${S.border}`, borderRadius:6, padding:'26px 24px', maxWidth:360, width:'100%', textAlign:'left' }}>
        <div style={{ fontSize:10, color:S.accent, letterSpacing:2, textTransform:'uppercase', fontWeight:700, marginBottom:10 }}>
          Following {display}
        </div>
        <div style={{ fontSize:15, color:S.text, lineHeight:1.5, marginBottom:18 }}>
          {asked
            ? <>Your email alerts are off. Turn them on and we&apos;ll tell you when they release something new.</>
            : <>We&apos;ll tell you when they release something new.</>}
        </div>

        <div style={{ display:'flex', gap:8, marginBottom:16 }}>
          <Btn ch={busy ? '…' : 'Yes, email me'} onClick={()=>responder(true)} disabled={busy} />
          <Btn ch="Not now" variant="ghost" onClick={()=>responder(false)} disabled={busy} />
        </div>

        <label style={{ display:'flex', alignItems:'center', gap:9, cursor:'pointer', fontSize:12, color:S.muted }}>
          <input type="checkbox" checked={newsletter} onChange={e=>setNewsletter(e.target.checked)}
            style={{ accentColor:S.accent, width:14, height:14 }} />
          Also join the newsletter
        </label>
      </div>
    </div>
  );
}

/** El interruptor del portal, para quien dijo "not now" y luego cambia de idea. */
function AlertsToggle({ state, session, onChange }) {
  const [busy, setBusy] = useState(false);
  const on = state?.emailAlerts === true;

  const cambiar = async () => {
    setBusy(true);
    try { await setAlertsPref(session, !on); onChange?.(!on); }
    catch { /* se queda como estaba */ }
    finally { setBusy(false); }
  };

  return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, flexWrap:'wrap',
      border:`1px solid ${S.border}`, background:S.surf, borderRadius:2, padding:'12px 14px', marginTop:14 }}>
      <div style={{ minWidth:0 }}>
        <div style={{ fontSize:13, color:S.text, fontWeight:600 }}>Email alerts</div>
        <div style={{ fontSize:12, color:S.muted, marginTop:3 }}>We&apos;ll tell you when they release something new.</div>
      </div>
      <button onClick={cambiar} disabled={busy} style={{
        background:'transparent', color: on ? S.accent : S.text,
        border:`1px solid ${on ? S.accent : S.border}`, borderRadius:2, cursor: busy ? 'wait' : 'pointer',
        fontFamily:'inherit', fontWeight:700, fontSize:9, letterSpacing:1.5, textTransform:'uppercase',
        padding:'7px 12px', whiteSpace:'nowrap', opacity: busy ? 0.6 : 1 }}>
        {on ? '✓ On' : 'Turn on'}
      </button>
    </div>
  );
}

/** /account — la home del portal. Solo con sesion. */
function AccountPage({ auth, onSignIn, onOpenWishlist, onNavigate, wishSyncedAt, onLogout, alertsState, onAlertsChange }) {
  const isMobile = useIsMobile(720);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  // Los pedidos se ven aqui dentro, no en un cajon lateral. El cajon tiene
  // sentido mientras navegas discos —no te saca de donde estabas—, pero en el
  // propio portal ese razonamiento se da la vuelta: aqui ya estas en tu cuenta.
  // shelves | artists | labels | orders. Separar artistas de sellos es gratis
  // —es la misma lista filtrada por rol— y es como la gente piensa en lo que
  // sigue: "mis artistas" y "mis sellos", no "mis entidades".
  const [view, setView] = useState('shelves');
  const [orders, setOrders] = useState(null);
  const [ordersErr, setOrdersErr] = useState('');
  // `loading` se deduce, no se guarda: un setState al entrar en el efecto
  // dispara un render de mas por cada carga.
  const loading = !data && !err;

  useEffect(() => {
    if (!auth?.session) return;
    let vivo = true;
    fetchAccountHome(auth.session)
      .then(d => { if (vivo) setData(d); })
      .catch(() => { if (vivo) setErr('Could not load your shelves.'); });
    return () => { vivo = false; };
    // `wishSyncedAt` no es decorativo: al entrar, la wishlist de invitado se
    // funde con la de la cuenta DESPUES de que esta pantalla haya pedido sus
    // datos, y sin volver a pedirlos las sugerencias salen de una wishlist
    // vieja — que es justo lo que paso en la primera prueba: 7 discos
    // guardados y solo 2 sugerencias.
  }, [auth?.session, wishSyncedAt]);

  // Al seguir o dejar de seguir se recarga: las estanterias cambian de orden y
  // de contenido, y reconstruirlas a mano aqui seria repetir al worker.
  const recargar = () => {
    if (!auth?.session) return;
    fetchAccountHome(auth.session).then(setData).catch(() => {});
  };

  const verPedidos = () => {
    setView('orders');
    if (orders === null && auth?.session) {
      customerOrders(auth.session)
        .then(setOrders)
        .catch(() => setOrdersErr('Could not load your orders.'));
    }
  };

  if (!auth?.session) {
    return (
      <div style={{ maxWidth:520, margin:'0 auto', padding:'64px 20px', textAlign:'center' }}>
        <div style={{ fontSize:22, fontWeight:800, marginBottom:10 }}>Your records, in one place</div>
        <p style={{ color:S.muted, fontSize:13, lineHeight:1.7, marginBottom:26 }}>
          Sign in to follow artists and labels and see every new release of theirs the day it lands.
        </p>
        <Btn ch="Sign In" onClick={onSignIn} />
      </div>
    );
  }

  const todas = data?.shelves || [];
  const shelves = view === 'artists' ? todas.filter(s => (s.roles||[]).includes('artist'))
    : view === 'labels' ? todas.filter(s => (s.roles||[]).includes('label'))
    : todas;
  return (
    <div style={{ maxWidth:1100, margin:'0 auto', padding:isMobile?'24px 14px 8px':'34px 20px 8px', textAlign:'left' }}>
      {/* color explicito: index.css pinta los h1 con --text-h, que sobre el
          fondo negro de la tienda se lee como azul oscuro sobre negro. */}
      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, flexWrap:'wrap' }}>
        <div style={{ display:'flex', alignItems:'center', gap:12, minWidth:0 }}>
          {/* El logo tambien vuelve, pero sin un camino escrito nadie lo prueba. */}
          <ILink to="/" onNavigate={onNavigate} style={{ fontSize:9, letterSpacing:1.5, textTransform:'uppercase', color:S.muted, border:`1px solid ${S.border}`, borderRadius:2, padding:'6px 11px', whiteSpace:'nowrap' }}>← Shop</ILink>
          <h1 style={{ fontSize:isMobile?21:26, fontWeight:800, letterSpacing:'-0.4px', margin:0, color:S.text }}>
            {view === 'orders' ? 'Your orders' : view === 'artists' ? 'Your artists' : view === 'labels' ? 'Your labels' : 'Your shelves'}
          </h1>
        </div>
        {/* Lo demas de la cuenta vive en el cajon: aqui solo se enlaza, no se
            repite. Van en la fila del titulo, con el mismo peso que el resto de
            controles secundarios de la tienda. */}
        <div style={{ display:'flex', gap:6, flexWrap:'wrap' }}>
          <Btn ch="Wishlist" variant="ghost" onClick={onOpenWishlist} />
          <Btn ch="Sign Out" variant="ghost" onClick={onLogout} />
        </div>
      </div>
      {/* Las secciones del portal. La wishlist sigue en su cajon a proposito:
          ahi se añade al carrito y se quita, y duplicarla aqui seria tener dos
          sitios donde hacer lo mismo. */}
      <div style={{ display:'flex', gap:6, flexWrap:'wrap', margin:'16px 0 2px' }}>
        {[['shelves','Shelves',todas.length],
          ['artists','Artists',todas.filter(x=>(x.roles||[]).includes('artist')).length],
          ['labels','Labels',todas.filter(x=>(x.roles||[]).includes('label')).length],
          ['orders','Orders',null]].map(([k,label,n])=>(
          <button key={k} onClick={()=>{ if (k==='orders') verPedidos(); else setView(k); }}
            style={{ background:view===k?S.accent:'transparent', color:view===k?S.bg:S.muted,
              border:`1px solid ${view===k?S.accent:S.border}`, borderRadius:2, cursor:'pointer',
              fontFamily:'inherit', fontWeight:700, fontSize:9, letterSpacing:1.5, textTransform:'uppercase',
              padding:'7px 12px', whiteSpace:'nowrap' }}>
            {label}{n != null && n > 0 ? ` · ${n}` : ''}
          </button>
        ))}
      </div>

      <p style={{ color:S.muted, fontSize:13, margin:'8px 0 4px' }}>
        {view === 'orders'
          ? 'Everything you have bought, most recent first'
          : loading && !data ? 'Loading…'
          : view === 'artists' ? `${shelves.length} ${shelves.length === 1 ? 'artist' : 'artists'} you follow`
          : view === 'labels' ? `${shelves.length} ${shelves.length === 1 ? 'label' : 'labels'} you follow`
          : `${todas.length} ${todas.length === 1 ? 'artist or label' : 'artists and labels'} you follow`}
      </p>

      {view === 'orders' && (
        <div style={{ marginTop:22 }}>
          {/* El mismo OrdersView del cajon: una sola lista de pedidos en toda la
              tienda, pintada donde toque. */}
          <OrdersView orders={orders} loading={orders === null && !ordersErr} err={ordersErr}
            onRefresh={()=>{ setOrders(null); setOrdersErr(''); verPedidos(); }} />
        </div>
      )}

      {view !== 'orders' && err && <div style={{ color:S.danger, fontSize:12, marginTop:18 }}>{err}</div>}

      {view !== 'orders' && shelves.map(s => <EntityShelf key={s.slug} shelf={s} onNavigate={onNavigate} />)}
      {view !== 'orders' && view !== 'shelves' && data && !shelves.length && (
        <div style={{ color:S.muted, fontSize:13, marginTop:26 }}>
          You don&apos;t follow any {view === 'artists' ? 'artists' : 'labels'} yet.
        </div>
      )}

      {view === 'shelves' && data && !shelves.length && (
        <PortalEmpty suggestions={data.suggestions || []} auth={auth} onSignIn={onSignIn} onChange={recargar} />
      )}

      {view === 'shelves' && data && !!(data.following || []).length && (
        <section style={{ marginTop:44 }}>
          <div style={{ fontSize:9, letterSpacing:2.4, textTransform:'uppercase', color:S.muted, marginBottom:12 }}>Following · {data.following.length}</div>
          {/* Aqui es donde alguien viene a buscarlo despues de haber dicho "not now". */}
          <AlertsToggle state={alertsState || data.alerts} session={auth.session} onChange={onAlertsChange} />
          <div style={{ display:'flex', gap:10, flexWrap:'wrap' }}>
            {data.following.map(f => (
              <div key={f.slug} style={{ display:'flex', alignItems:'center', gap:10, border:`1px solid ${S.border}`, background:S.surf, borderRadius:2, padding:'9px 13px' }}>
                <ILink to={entityPath(f)} onNavigate={onNavigate} style={{ fontSize:13, fontWeight:600 }}>{f.display}</ILink>
                <span style={{ fontSize:10, color:S.muted, letterSpacing:1, textTransform:'uppercase' }}>{roleLabel(f)} · {f.total}</span>
                <FollowButton slug={f.slug} following auth={auth} onSignIn={onSignIn} onChange={recargar} size="sm" />
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/** /artist/{slug} y /label/{slug} — publicas, sin sesion. */
// ── /ig — destino fijo del link de la bio de Instagram ─────────────
// Los discos que han salido en Reels, el mas reciente primero (el orden lo pone
// el feed del worker, ?action=ig-feed, que alimenta el generador de Stories).
// Un disco agotado NO desaparece: quien llega desde un Reel antiguo tiene que
// encontrarlo igual, con su "Sold out". Los pre-orders tienen stock 0 por
// definicion y no llevan la marca.
//
// Carga perezosa: el feed puede tener hasta 200 discos y pedirlos todos de golpe
// a la Storefront API tardaba varios segundos (137 en serie: 3,5-7 s). Se piden
// los primeros IG_PAGE al abrir, IG_PAGE mas cada vez que el final de la
// rejilla se acerca a la pantalla, y todo lo que falte en cuanto se busca algo
// (el buscador filtra en cliente y tiene que ver la lista entera).
const IG_PAGE_TITLE = 'Seen on Instagram — House Only';
const IG_PAGE = 40;
function IgFeedPage({ onOpen, onAdd, isWished, onWishlistToggle, onNavigate }) {
  const isMobile = useIsMobile(720);
  const [handles, setHandles] = useState(null);   // orden del feed; null = cargando
  const [records, setRecords] = useState(null);   // fichas ya pedidas, en ese orden
  const [pedidos, setPedidos] = useState(0);      // cuantos handles se han pedido ya
  const [cargando, setCargando] = useState(false);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const finRef = useRef(null);

  useEffect(() => {
    const antes = document.title;
    document.title = IG_PAGE_TITLE;
    return () => { document.title = antes; };
  }, []);

  useEffect(() => {
    let vivo = true;
    (async () => {
      const r = await fetch(`${WORKER_URL}?action=ig-feed`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { items = [] } = await r.json();
      const hs = items.map(i => i.handle);
      const recs = hs.length ? await fetchShopifyProductsByHandles(hs.slice(0, IG_PAGE)) : [];
      if (vivo) { setHandles(hs); setRecords(recs); setPedidos(Math.min(IG_PAGE, hs.length)); }
    })().catch(e => { if (vivo) { setErr(e?.message || 'error'); setHandles([]); setRecords([]); } });
    return () => { vivo = false; };
  }, []);

  const term = q.trim().toLowerCase();
  const quedan = handles ? handles.length - pedidos : 0;
  // Pide el siguiente tramo (o todo lo que falte, si se esta buscando).
  const pedirMas = useCallback(async (todo) => {
    if (cargando || !handles || pedidos >= handles.length) return;
    const hasta = todo ? handles.length : Math.min(handles.length, pedidos + IG_PAGE);
    setCargando(true);
    try {
      const mas = await fetchShopifyProductsByHandles(handles.slice(pedidos, hasta));
      setRecords(rs => [...(rs || []), ...mas]);
      setPedidos(hasta);
    } catch { /* se reintenta al volver a hacer scroll o al buscar */ }
    finally { setCargando(false); }
  }, [cargando, handles, pedidos]);

  useEffect(() => { if (term && quedan > 0) pedirMas(true); }, [term, quedan, pedirMas]);

  useEffect(() => {
    const el = finRef.current;
    if (!el || quedan <= 0 || term) return;
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) pedirMas(false); }, { rootMargin: '800px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [quedan, term, pedirMas]);

  const shown = (records || []).filter(r => !term ||
    [r.title, r.artist, r.label, r.catalog].some(v => (v || '').toLowerCase().includes(term)));

  return (
    <div style={{ maxWidth:1100, margin:'0 auto', padding:isMobile?'24px 14px 8px':'34px 20px 8px', textAlign:'left' }}>
      <Logo scale={isMobile?1.2:1.6} />
      <h1 style={{ fontSize:isMobile?22:30, fontWeight:800, letterSpacing:'-0.6px', margin:'18px 0 0', color:S.text }}>Seen on Instagram</h1>
      <p style={{ color:S.muted, fontSize:12, margin:'8px 0 0', lineHeight:1.6 }}>Every record from our Reels, newest first.</p>

      {records === null ? (
        <div style={{ color:S.muted, fontSize:12, padding:'40px 0' }}>Loading…</div>
      ) : !records.length && quedan <= 0 ? (
        <div style={{ padding:'48px 0', textAlign:'center' }}>
          <p style={{ color:S.muted, fontSize:13, margin:'0 0 18px' }}>
            {err ? "We couldn't load the list right now." : 'Nothing here yet.'}
          </p>
          <ILink to="/" onNavigate={onNavigate} style={{ display:'inline-block', fontSize:10, fontWeight:700, letterSpacing:1.5, textTransform:'uppercase', color:'#080808', background:S.accent, borderRadius:2, padding:'10px 18px' }}>Browse the shop</ILink>
        </div>
      ) : (
        <>
          <input value={q} onChange={e=>setQ(e.target.value)} placeholder="Search title, artist, label or cat. no." aria-label="Search these records"
            style={{ display:'block', width:'100%', boxSizing:'border-box', marginTop:20, background:S.surf, border:`1px solid ${S.border}`, color:S.text, borderRadius:2, padding:'10px 12px', fontSize:14, fontFamily:'inherit', outline:'none' }} />
          <div style={{ display:'grid', gridTemplateColumns:`repeat(auto-fill,minmax(${isMobile?150:160}px,1fr))`, gap:12, marginTop:18 }}>
            {shown.map(r => (
              <div key={r.id} style={{ position:'relative' }}>
                <RecordCard r={r} onOpen={onOpen} onAdd={onAdd} isWished={isWished} onWishlistToggle={onWishlistToggle} />
                {r.stock === 0 && !isForthcoming(r) && (
                  <span style={{ position:'absolute', top:8, left:8, zIndex:2, pointerEvents:'none', background:'#080808', color:S.text, border:`1px solid ${S.border}`, borderRadius:2, fontSize:9, fontWeight:800, letterSpacing:1.5, textTransform:'uppercase', padding:'4px 7px' }}>Sold out</span>
                )}
              </div>
            ))}
          </div>
          <div ref={finRef} style={{ height:1 }} />
          {cargando && <div style={{ color:S.muted, fontSize:12, padding:'20px 0', textAlign:'center' }}>{term ? 'Searching all records…' : 'Loading more…'}</div>}
          {!shown.length && !cargando && <div style={{ color:S.muted, fontSize:12, padding:'32px 0' }}>No records match “{q}”.</div>}
        </>
      )}
    </div>
  );
}

function EntityPage({ slug, auth, onSignIn, following, onFollowChange, onNavigate }) {
  const isMobile = useIsMobile(720);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const precios = usePrecios(data?.products);

  // El reseteo al cambiar de entidad lo hace el `key` del sitio de uso, no un
  // setState dentro del efecto.
  useEffect(() => {
    let vivo = true;
    fetchEntityPublic(slug, 100)
      .then(d => { if (vivo) setData(d); })
      .catch(() => { if (vivo) setErr('not-found'); });
    return () => { vivo = false; };
  }, [slug]);

  if (err) {
    return (
      <div style={{ maxWidth:520, margin:'0 auto', padding:'72px 20px', textAlign:'center' }}>
        <div style={{ fontSize:20, fontWeight:800, marginBottom:10 }}>Not found</div>
        <p style={{ color:S.muted, fontSize:13 }}>We don&apos;t have an artist or label under that name.</p>
      </div>
    );
  }
  if (!data) return <div style={{ maxWidth:1100, margin:'0 auto', padding:'40px 20px', color:S.muted, fontSize:12 }}>Loading…</div>;

  return (
    <div style={{ maxWidth:1100, margin:'0 auto', padding:isMobile?'24px 14px 8px':'34px 20px 8px', textAlign:'left' }}>
      <div style={{ display:'flex', alignItems:'flex-start', justifyContent:'space-between', gap:16, flexWrap:'wrap' }}>
        <div style={{ minWidth:0 }}>
          <div style={{ display:'flex', alignItems:'center', gap:10, marginBottom:8 }}>
            <ILink to="/" onNavigate={onNavigate} style={{ fontSize:9, letterSpacing:1.5, textTransform:'uppercase', color:S.muted, border:`1px solid ${S.border}`, borderRadius:2, padding:'5px 10px', whiteSpace:'nowrap' }}>← Shop</ILink>
            <span style={{ fontSize:9, letterSpacing:2.4, textTransform:'uppercase', color:S.muted }}>{roleLabel(data)}</span>
          </div>
          <h1 style={{ fontSize:isMobile?24:32, fontWeight:800, letterSpacing:'-0.6px', margin:0, color:S.text }}>{data.display}</h1>
          <div style={{ fontSize:12, color:S.muted, marginTop:8 }}>
            {data.total} {data.total === 1 ? 'record' : 'records'} in the shop
            {data.parent ? ' · sub-label' : ''}
          </div>
        </div>
        <FollowButton slug={data.slug} following={following} auth={auth} onSignIn={onSignIn} onChange={onFollowChange} tone="primary" />
      </div>

      {!!(data.aliases || []).length && (
        <div style={{ fontSize:10, color:S.muted, marginTop:14, letterSpacing:0.4, textAlign:'left' }}>
          Also written as: {data.aliases.join(' · ')}
        </div>
      )}

      <div style={{ display:'grid', gridTemplateColumns:`repeat(auto-fill,minmax(${isMobile?136:156}px,1fr))`, gap:isMobile?14:18, marginTop:28 }}>
        {(data.products || []).map(p => <ReleaseCard key={p.handle} p={p} precio={precios[p.handle]} width={isMobile?136:156} />)}
      </div>

      {!data.products?.length && (
        <div style={{ color:S.muted, fontSize:13, marginTop:28 }}>Nothing in stock right now.</div>
      )}

      <ListenBlock listen={data.listen} />
    </div>
  );
}

/**
 * El artista y el sello de una ficha de producto, como enlaces a su entidad.
 * Resuelve por el metafield que escribio la fase 4 y, si el producto aun no lo
 * tiene, cae al indice de alias. Si no resuelve, se pinta el texto de siempre:
 * un enlace roto es peor que un nombre sin enlazar.
 */
function EntityLink({ kind, raw, onNavigate, style, auth, onSignIn, followSlugs, onFollowChange }) {
  const [ents, setEnts] = useState(null);
  useEffect(() => {
    if (!raw) return;
    let vivo = true;
    lookupEntityCached(kind, raw).then(e => { if (vivo) setEnts(e); });
    return () => { vivo = false; };
  }, [kind, raw]);

  if (!ents?.length) return <span style={style}>{raw}</span>;
  // Cada nombre con SU control al lado. Con un split de dos artistas, los
  // botones agrupados al final no dicen cual es cual.
  // El nombre puede romper linea sin arrastrar al boton: el par va en un
  // inline-flex propio que no se parte por dentro.
  return (
    <span style={{ display:'inline', ...style }}>
      {ents.map((e, i) => (
        <span key={e.slug} style={{ display:'inline-flex', alignItems:'center', gap:7, marginRight:8, maxWidth:'100%' }}>
          {i > 0 ? <span style={{ marginRight:4 }}>&amp;</span> : null}
          <ILink to={entityPath(e)} onNavigate={onNavigate} style={{ borderBottom:`1px solid ${S.border}`, overflowWrap:'anywhere' }}>{e.display}</ILink>
          <FollowButton slug={e.slug} following={(followSlugs || []).includes(e.slug)}
            auth={auth} onSignIn={onSignIn} onChange={onFollowChange} size="sm" />
        </span>
      ))}
    </span>
  );
}

// ── APP ────────────────────────────────────────────────────────
export default function App() {
  const [records,setRecords]             = useState([]);
  const [shopifyLoaded,setShopifyLoaded] = useState(false);
  const [shopifyErr,setShopifyErr]       = useState('');
  const [hasMore,setHasMore]             = useState(false);
  const [cursor,setCursor]               = useState(null);
  const [loadingMore,setLoadingMore]     = useState(false);
  const [cart,setCart]                   = useState([]);
  const [cartOpen,setCartOpen]           = useState(false);
  const [selected,setSelected]           = useState(null);
  // El JSON-LD de la pagina, con el importe y la moneda que pinta la ficha (el
  // HTML servido trae el de la UE).
  useEffect(() => {
    if (selected?.price) sincronizaJsonLd(selected);
  }, [selected]);
  const [filters,setFilters]             = useState({genre:null,sort:'newest',forthcoming:false,dnb:false});
  const [search,setSearch]               = useState('');
  const navMobile = useIsMobile(720); // drives the two-row mobile header layout
  // Debounced version of `search`: updated 300ms after the user stops typing.
  // We use this (not `search`) in fetchParams so we don't fire a Shopify
  // search request on every keystroke.
  const [debouncedSearch,setDebouncedSearch] = useState('');
  useEffect(()=>{
    const handle = setTimeout(()=>setDebouncedSearch(search.trim()), 300);
    return ()=>clearTimeout(handle);
  },[search]);
  const [page,setPage]                   = useState('shop');
  // Forthcoming view mode: 'list' (default, rich rows) or 'grid' (cards).
  // Resets to 'list' every time the user enters the Forthcoming section.
  const [forthcomingView,setForthcomingView] = useState('list');
  const [path,setPath]                   = useState(typeof window!=='undefined'?window.location.pathname:'/');
  // Que entidades sigue, para que el boton de la ficha sepa como pintarse.
  const [followSlugs,setFollowSlugs]     = useState([]);
  const [wishSyncedAt,setWishSyncedAt]   = useState(0);      // cuando acabo el merge invitado→cuenta
  const [alertsState,setAlertsState]     = useState(null);   // {emailAlerts, asked, email}
  const [alertsPrompt,setAlertsPrompt]   = useState(null);   // {slug, display} mientras se pregunta

  // ── AUTH + WISHLIST STATE ────────────────────────────────────
  // On first mount, prefer a session arriving in the URL fragment (just
  // returned from the Worker's /auth/callback); otherwise load the stored one.
  const [auth, setAuth]                   = useState(()=> captureSessionFromUrl() || loadAuth());
  const [profile, setProfile]             = useState(null);
  const [accountOpen, setAccountOpen]     = useState(false);
  const [wishItems, setWishItems]         = useState(()=>loadLocalWishlist());
  const [wishOpen, setWishOpen]           = useState(false);
  // Forthcoming audio gate: clicking play on a forthcoming preview without an
  // account opens this prompt (login/register to listen). Audio gate ONLY.
  const [audioGateOpen, setAudioGateOpen] = useState(false);

  // Gate passed to the player: block forthcoming previews unless logged in.
  // Returns false (and opens the prompt) for forthcoming + no session; else true.
  // Catalogue (non-forthcoming) audio is never gated.
  const playGate = useCallback((r) => {
    if (isForthcoming(r) && !auth?.session) {
      setAudioGateOpen(true);
      return false;
    }
    return true;
  }, [auth]);

  // Tras cambiar de pais en el selector del carrito: los mismos discos, con el
  // precio del pais nuevo.
  useEffect(() => {
    const lineas = sacaCarrito(window.sessionStorage);
    if (!lineas.length) return;
    setCartOpen(true);
    const deDiscos = lineas.filter(l => l.handle !== GIFT_CARD.handle).map(l => l.handle);
    Promise.all([
      fetchShopifyProductsByHandles([...new Set(deDiscos)]),
      deDiscos.length < lineas.length ? fetchGiftCard() : null,
    ]).then(([discos, tarjeta]) => {
      const porHandle = new Map([...discos, tarjeta].filter(Boolean).map(r => [r.handle, r]));
      const vuelta = lineas.flatMap(l => {
        const r = porHandle.get(l.handle);
        if (!r) return [];
        const v = (r.variants?.length || 0) > 1 ? r.variants.find(x => x.id === l.variantId) : null;
        return [{ ...lineaDeVariante(r, v), qty: l.qty }];
      });
      setCart(c => [...vuelta.filter(l => !c.some(i => i.id === l.id)), ...c]);
    }).catch(() => {});
  }, []);

  // Persist anonymous wishlist to localStorage on every change
  useEffect(()=>{ saveLocalWishlist(wishItems); }, [wishItems]);
  // Precios de hoy al abrir la wishlist, en la moneda del pais del visitante.
  // Van aparte de los items: lo guardado sigue en euros.
  const [wishPrecios, setWishPrecios] = useState({});
  useEffect(() => {
    if (!wishOpen || !wishItems.length) return;
    let cancelled = false;
    fetchPrecios(wishItems.map(it => ({ clave: it.handle, handle: it.shopifyHandle })))
      .then(precios => { if (!cancelled) setWishPrecios(p => ({ ...p, ...precios })); }).catch(() => {});
    return () => { cancelled = true; };
  }, [wishOpen, wishItems.length]);

  // Reset Forthcoming to the default list view each time it's entered.
  useEffect(()=>{ if (filters.forthcoming) setForthcomingView('list'); }, [filters.forthcoming]);

  // "Soonest Release" sort is a Forthcoming-only option. If we leave Forthcoming
  // while it's selected, fall back to 'newest' so the main catalogue isn't left
  // with a forthcoming-only sort that only reorders the loaded page.
  useEffect(()=>{ if (!filters.forthcoming && filters.sort === 'release-asc') setFilter('sort','newest'); }, [filters.forthcoming, filters.sort]);

  // When auth (session) changes: load profile, sync wishlist.
  // The merge flow is preserved exactly: if there's a local anonymous list,
  // merge it into the account server-side, otherwise pull the authoritative
  // server list. The customerId behind the session is the SAME numeric id the
  // old token resolved to, so the wishlist record (wl:{customerId}) is identical.
  useEffect(()=>{
    let cancelled = false;
    if (!auth?.session) { setProfile(null); return; }

    (async () => {
      // Un fallo pasajero (red, 5xx) se reintenta una vez; la sesion solo se
      // cierra si el worker contesta 401.
      let p = await customerProfile(auth.session);
      if (p === null && !cancelled) {
        await new Promise(r => setTimeout(r, 2000));
        if (!cancelled) p = await customerProfile(auth.session);
      }
      if (cancelled) return;
      if (p === 'auth') {
        // Session rejected/expired → log out locally.
        saveAuth(null); setAuth(null); setProfile(null);
        return;
      }
      if (!p) return; // no se sabe: se conserva la sesion; el perfil vuelve en la siguiente carga
      setProfile(p);
      // Merge local list into server, then pull authoritative list
      const localItems = loadLocalWishlist();
      let serverItems = null;
      if (localItems.length > 0) {
        serverItems = await mergeServerWishlist(auth.session, localItems);
      } else {
        serverItems = await fetchServerWishlist(auth.session);
      }
      if (cancelled) return;
      if (Array.isArray(serverItems)) {
        setWishItems(serverItems);
        // El portal escucha esto: sus sugerencias salen de la wishlist y hasta
        // aqui la del servidor podia estar sin fundir con la del invitado.
        setWishSyncedAt(Date.now());
      }
    })();
    return () => { cancelled = true; };
  }, [auth?.session]);

  // Auth actions. Login/logout are now full-page redirects to the Worker's
  // hosted OAuth flow (NCA passwordless). There is no in-app email/password
  // form anymore.
  const handleSignIn = () => {
    window.location.href = workerLoginUrl(typeof window !== 'undefined' ? window.location.pathname : '/');
  };
  const handleLogout = () => {
    const session = auth?.session;
    // Clear local state first so the UI updates immediately, then redirect to
    // the Worker logout (which clears the Shopify-side session too).
    saveAuth(null); setAuth(null); setProfile(null);
    if (session) {
      window.location.href = workerLogoutUrl(session, '/');
    }
  };

  // Wishlist actions
  const isWished = (r) => {
    const handle = r?.slug || r?.handle || (r?.id != null ? String(r.id) : '');
    return wishItems.some(it => it.handle === handle);
  };
  const wishlistToggle = async (r) => {
    const item = recordToWishlistItem(r);
    if (!item.handle) return;
    const wished = wishItems.some(it => it.handle === item.handle);
    if (wished) {
      // Remove
      setWishItems(items => items.filter(it => it.handle !== item.handle));
      if (auth?.session) {
        deleteServerWishlistItem(auth.session, item.handle).catch(()=>{});
      }
    } else {
      // Add (optimistic)
      setWishItems(items => [item, ...items.filter(it=>it.handle!==item.handle)]);
      if (auth?.session) {
        postServerWishlistItem(auth.session, item).catch(()=>{});
      }
    }
  };
  const wishlistRemove = (handle) => {
    setWishItems(items => items.filter(it => it.handle !== handle));
    if (auth?.session) {
      deleteServerWishlistItem(auth.session, handle).catch(()=>{});
    }
  };
  // When a wishlist item is clicked, find the corresponding record (if loaded) and open it
  const openWishlistItem = (item) => {
    const r = records.find(rec => (rec.slug||'') === item.handle);
    if (r) {
      setWishOpen(false);
      openProduct(r);
    } else {
      // Not loaded — navigate to product page so the prerendered HTML loads
      setWishOpen(false);
      window.location.href = `/products/${item.handle}/`;
    }
  };
  // Add a wishlist item to the cart, then remove from wishlist (standard pattern).
  // If the record isn't in our loaded list yet (e.g. user is on page 1 but item is from page 5),
  // fetch it from Shopify directly so we get the shopifyVariantId needed for checkout.
  const addWishlistItemToCart = async (item) => {
    const r = await resolveWishlistRecord(item, records);
    if (!r) return;
    // Multi-variant (e.g. Black/Coloured): don't silently add the default —
    // open the product so the buyer picks the version, and keep it wishlisted.
    if ((r.variants?.length || 0) > 1) { openWishlistItem(item); return; }
    addToCart(r);
    wishlistRemove(item.handle);
  };

  // Bulk: resolve every wishlist item, add in-stock ones to cart, remove them from wishlist.
  // Out-of-stock and unresolvable items stay in the wishlist so the customer can deal with
  // them separately (e.g., submit a backorder request).
  const addAllWishlistToCart = async () => {
    if (wishItems.length === 0) return;
    const toAdd = [];
    for (const item of wishItems) {
      const r = await resolveWishlistRecord(item, records);
      // Skip multi-variant records: they need a colour choice, so leave them
      // wishlisted (like OOS items) rather than bulk-adding the default.
      if (r && r.stock > 0 && (r.variants?.length || 0) <= 1) toAdd.push({ item, r });
    }
    for (const { r } of toAdd) addToCart(r);
    for (const { item } of toAdd) wishlistRemove(item.handle);
    if (toAdd.length > 0) {
      setWishOpen(false);
      setCartOpen(true);
    }
  };

  // La lista de seguidos se carga una vez por sesion: la ficha de entidad la
  // necesita para saber si el boton dice Follow o Following.
  useEffect(()=>{
    if (!auth?.session) { setFollowSlugs([]); return; }
    let vivo = true;
    // Si se pulso Follow sin sesion, se aplica ANTES de leer la lista: al volver
    // del login el boton tiene que estar ya en Following.
    // Estado de los avisos: dice si al cliente ya se le pregunto.
    fetchAlertsState(auth.session).then(st => { if (vivo) setAlertsState(st); }).catch(()=>{});
    const pendiente = takePendingFollow();
    (pendiente ? followAdd(auth.session, pendiente).catch(()=>{}) : Promise.resolve())
      .then(()=> portalGet('follows', { session: auth.session }))
      .then(d => { if (vivo) setFollowSlugs((d.entities||[]).map(e=>e.slug)); })
      .catch(()=>{ /* sin follows se pinta Follow, que es lo correcto */ });
    return ()=>{ vivo = false; };
  },[auth?.session]);

  // Keep `path` in sync with browser back/forward
  useEffect(()=>{
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  },[]);

  // Open modal automatically when URL is /products/<slug>.
  // Fast path: the product is already in the loaded (paginated) `records` —
  // open it directly. Fallback (direct load of a product outside the current
  // page, e.g. a shared/Google/bookmarked link): the product won't be in
  // `records`, so resolve it by SKU. The prerendered HTML (scripts/prerender.mjs)
  // injects a JSON-LD <script> carrying the product's "sku", and the Shopify
  // handle is always that SKU lowercased (verified: FAT072→fat072, etc.). We
  // read the SKU from the DOM and fetch that single product by handle — O(1),
  // independent of catalog size, so it scales as the catalog grows.
  const directFetchedSlug = useRef(null);
  useEffect(()=>{
    const m = path.match(/^\/products\/([^/]+)\/?$/);
    if (!m) {
      // En /gift-card/ la ficha abierta es la de la tarjeta (efecto de abajo).
      if (selected && !(esRutaTarjeta(path) && selected.isGiftCard)) setSelected(null);
      directFetchedSlug.current = null;
      return;
    }
    const slug = m[1];
    if (selected && selected.slug === slug) return;
    const found = records.find(r => r.slug === slug);
    if (found) { setSelected(found); return; }
    // Not in the loaded page. Resolve via Shopify's real handle, which the
    // prerender writes into <meta name="shopify-handle"> (scripts/prerender.mjs).
    // We deliberately do NOT derive the handle from the SKU: SKUs can contain
    // spaces or punctuation that Shopify normalizes in the handle (e.g. SKU
    // "SS 004" → handle "ss-004"), so guessing breaks. The meta tag carries the
    // exact handle. Fallback to a sanitized SKU only if the meta is absent.
    // Guard so we attempt the network fetch only once per slug.
    if (directFetchedSlug.current === slug) return;
    directFetchedSlug.current = slug;
    let handle = document.querySelector('meta[name="shopify-handle"]')?.content?.trim() || '';
    if (!handle) {
      // Fallback: derive from JSON-LD SKU (legacy / pre-meta prerenders).
      let sku = '';
      try {
        for (const b of document.querySelectorAll('script[type="application/ld+json"]')) {
          const json = JSON.parse(b.textContent || '{}');
          if (json && json['@type'] === 'Product' && json.sku) { sku = String(json.sku); break; }
        }
      } catch { /* ignore */ }
      handle = sku.toLowerCase().replace(/\s+/g, '-');
    }
    // With a handle, resolve that product directly. Without one the page was
    // never prerendered (dev server, or a product created after the last
    // deploy) — fall back to matching the slug against the pre-order list,
    // which is where an unprerendered record is reachable at all.
    (handle ? fetchShopifyProductByHandle(handle) : fetchForthcomingBySlug(slug))
      .then(prod => {
        if (!prod) return;
        // Open only if the URL still points at this slug. (No effect-cleanup
        // `cancelled` flag: this effect re-runs when `records` loads, and that
        // cleanup would cancel the in-flight fetch before it resolves. The live
        // URL check stays valid across that re-run and only fails on real nav.)
        if (window.location.pathname.match(/^\/products\/([^/]+)\/?$/)?.[1] === slug) {
          setSelected(prod);
        }
      })
      .catch(()=>{ /* network error — leave on home rather than crash */ });
  },[path, records]);

  // El boton de seguir avisa por aqui tras un alta. Quien ya los tiene
  // encendidos no ve nada; a quien los tiene apagados se le recuerda al seguir
  // —es cuando tiene sentido— pero con un mes de descanso entre recordatorios.
  // Quien manda es el servidor: `prompt` ya viene decidido en el estado.
  useEffect(()=>{
    registerAlertsHook((slug)=>{
      if (!auth?.session) return;
      if (!alertsState || !alertsState.prompt) return;
      fetchEntityPublic(slug, 1)
        .then(d => setAlertsPrompt({ slug, display: d?.display || slug }))
        .catch(() => setAlertsPrompt({ slug, display: slug }));
    });
    return ()=>registerAlertsHook(null);
  },[auth?.session, alertsState]);

  // La tarjeta regalo (src/giftcard.mjs). Los enlaces de cabecera y pie solo
  // salen si Shopify la sirve: mientras esta en borrador no hay enlace a una
  // ficha vacia. Fuera de produccion se usa la de preview para poder revisarla.
  const [tarjeta, setTarjeta] = useState(null);
  useEffect(()=>{
    fetchGiftCard()
      .catch(() => null)
      .then(t => setTarjeta(t || (ES_PRODUCCION ? null : TARJETA_DE_PREVIEW())));
  },[]);
  useEffect(()=>{
    if (esRutaTarjeta(path) && tarjeta && selected?.id !== tarjeta.id) setSelected(tarjeta);
  },[path, tarjeta, selected?.id]);
  const openGiftCard = () => {
    if (!esRutaTarjeta(path) && !path.startsWith('/products/')) volverA.current = path || '/';
    setCartOpen(false);
    navigate(GIFT_CARD.path);
  };

  // A donde vuelve closeProduct (lo fija openProduct; ver alli).
  const volverA = useRef('/');
  // Rutas del portal (fase 5b). /account pide sesion; las fichas de entidad no.
  const portalRoute = useMemo(()=>{
    if (/^\/account\/?$/.test(path)) return { kind:'account' };
    if (/^\/ig\/?$/.test(path)) return { kind:'ig' };
    const pol = policyPageFor(path);
    if (pol) return { kind:'policy', page:pol };
    const m = path.match(/^\/(artist|label)\/([^/]+)\/?$/);
    return m ? { kind:m[1], slug:m[2] } : null;
  },[path]);

  // Navigation helpers — push URL + update state in one call
  const navigate = (newPath) => {
    if (window.location.pathname === newPath) return;
    window.history.pushState({}, '', newPath);
    setPath(newPath);
  };
  const openProduct = (r) => {
    if (!r) return;
    // The player bar stores release snapshots that lack description, tracklist, and tags.
    // When opening from the player, prefer the fully-loaded record from `records` so the
    // modal shows complete content. Fall back to the snap if not found in the catalog
    // (rare: release was unpublished mid-session).
    const full = records.find(rec => rec.id === r.id) || records.find(rec => rec.slug && rec.slug === r.slug) || r;
    // Desde /ig se vuelve a /ig al cerrar: quien llega del link de la bio no
    // tiene por que acabar en la portada. El resto de rutas, como siempre.
    if (portalRoute?.kind === 'ig') volverA.current = '/ig';
    else if (!path.startsWith('/products/')) volverA.current = '/';
    setSelected(full);
    navigate(`/products/${full.slug}/`);
  };
  const closeProduct = () => {
    setSelected(null);
    if (path.startsWith('/products/') || esRutaTarjeta(path)) navigate(volverA.current);
    volverA.current = '/';
  };

  // Admin password gate (same as before — Ctrl+Shift+A toggles, #admin opens)
  useEffect(()=>{
    if (window.location.hash==='#admin') setPage('login');
    const handler = (e) => { if (e.shiftKey && e.ctrlKey && e.key==='A') setPage(p=>p==='shop'?'login':'shop'); };
    window.addEventListener('keydown', handler);
    return ()=>window.removeEventListener('keydown', handler);
  },[]);

  // Translate UI filters/sort into Shopify Storefront API params.
  // Tag formats match what the importers write:
  //   - label tags are prefixed: "label:Word and Sound"
  //   - genre tags are plain values: "Deep House"
  //   - year tags are plain 4-digit years: "2025"
  // useMemo so the effect below only refetches when they actually change.
  // searchTerm uses the debounced value so we don't fire a Shopify query
  // on every keystroke.
  const fetchParams = useMemo(() => {
    const filterTags = [];
    // Un solo filtro, y su valor ya es el id canonico: `genre:deephouse`.
    if (filters.genre) filterTags.push(genreTag(filters.genre));
    let sortKey = 'CREATED_AT', reverse = true;
    if (filters.sort === 'price-asc')  { sortKey = 'PRICE'; reverse = false; }
    if (filters.sort === 'price-desc') { sortKey = 'PRICE'; reverse = true;  }
    return { filterTags, sortKey, reverse, searchTerm: debouncedSearch, forthcoming: !!filters.forthcoming, dnb: !!filters.dnb };
  }, [filters.genre, filters.sort, filters.forthcoming, filters.dnb, debouncedSearch]);

  // Fetch (or refetch) page 1 whenever sort, filter, OR search params change.
  // Code paths:
  //   - forthcoming view → `products` endpoint requiring tag:'forthcoming'
  //     (free-text search is disabled in the Forthcoming section — the list is
  //     short and curated, so relevance ranking adds nothing)
  //   - searchTerm present → `search` endpoint (relevance-ranked, prefix-match)
  //   - otherwise → `products` endpoint (sortable, paginated), forthcoming
  //     EXCLUDED so pre-orders never appear in the main catalogue
  // The active code path is encapsulated in fetchActivePage so loadMore stays simple.
  // Cada pagina se rellena hasta VISIBLES_POR_PAGINA visibles (fetchPaginaVisible).
  const fetchActivePage = useCallback(({ cursor = null } = {}) => fetchPaginaVisible((extraOpts) => {
    // La busqueda manda sobre la seccion: si hay termino, se busca DENTRO de
    // forthcoming en vez de listar la seccion entera ignorando lo tecleado.
    if (fetchParams.forthcoming && !fetchParams.searchTerm) {
      return fetchShopifyProducts({
        sortKey: fetchParams.sortKey,
        reverse: fetchParams.reverse,
        filterTags: fetchParams.filterTags,
        forthcoming: true,
        ...extraOpts,
      });
    }
    if (fetchParams.searchTerm) {
      return fetchShopifyProductSearch({
        searchTerm: fetchParams.searchTerm,
        filterTags: fetchParams.filterTags,
        dnb: fetchParams.dnb,
        forthcoming: fetchParams.forthcoming,
        ...extraOpts,
      });
    }
    return fetchShopifyProducts({
      sortKey: fetchParams.sortKey,
      reverse: fetchParams.reverse,
      filterTags: fetchParams.filterTags,
      dnb: fetchParams.dnb,
      ...extraOpts,
    });
  }, cursor), [fetchParams]);

  useEffect(()=>{
    setShopifyLoaded(false);
    setShopifyErr('');
    fetchActivePage()
      .then(({ products, hasNextPage, endCursor })=>{
        setRecords(products);
        setShopifyLoaded(true);
        setHasMore(hasNextPage);
        setCursor(endCursor);
      })
      .catch(e=>{ setShopifyErr(e.message || 'error'); setShopifyLoaded(true); });
  },[fetchActivePage]);

  const loadMore=async()=>{
    if(!hasMore||loadingMore) return; setLoadingMore(true);
    try {
      const {products,hasNextPage,endCursor} = await fetchActivePage({ cursor });
      setRecords(r=>[...r,...products]);
      setHasMore(hasNextPage);
      setCursor(endCursor);
    } catch(e){setShopifyErr(e.message);}
    setLoadingMore(false);
  };

  const addToCart=r=>setCart(c=>{const ex=c.find(i=>i.id===r.id);return ex?c.map(i=>i.id===r.id?{...i,qty:i.qty+1}:i):[...c,{...r,qty:1}];});
  const setFilter=(k,v)=>setFilters(f=>({...f,[k]:v}));

  // Free-text search is now server-side via fetchShopifyProductSearch (above).
  // Records arrives already filtered & sorted by relevance, so we render directly.
  // "Soonest Release" (filters.sort === 'release-asc') is a client-side sort by
  // release date ascending — it can't be server-side because release:YYYY-MM-DD
  // is a free-text tag, not a Shopify sortKey. It's offered only in the
  // Forthcoming view, where all records are loaded (no pagination), so the sort
  // is complete. Records with no release date sort to the bottom (guard).
  const filtered = useMemo(() => {
    // La portada enseña lo que se puede comprar o pedir: fuera el agotado que no
    // es pre-order, y fuera el pre-order que vencio sin llegar nunca.
    const visibles = records.filter(r => esVisibleEnTienda(r) && !esTarjetaRegalo(r));
    if (filters.forthcoming && filters.sort === 'release-asc') {
      return [...visibles].sort((a, b) => {
        const da = a.releaseDate || '';
        const db = b.releaseDate || '';
        if (!da && !db) return 0;
        if (!da) return 1;   // missing date → bottom
        if (!db) return -1;
        return da.localeCompare(db); // ISO YYYY-MM-DD sorts correctly as string
      });
    }
    return visibles;
  }, [records, filters.forthcoming, filters.sort]);

  const cartCount=cart.reduce((s,i)=>s+i.qty,0);


  // Legacy password-reset / account-activation deep-links from Shopify's OLD
  // (pre-NCA) emails:
  //   /account/reset/<customer-id>/<token>
  //   /account/activate/<customer-id>/<token>
  // New Customer Accounts is passwordless and no longer issues these. If someone
  // follows an old link from their inbox, send them to the new sign-in flow
  // instead of showing a dead password form.
  const isResetPage    = /^\/account\/reset\/\d+\/[A-Za-z0-9-]+\/?$/.test(path);
  const isActivatePage = /^\/account\/activate\/\d+\/[A-Za-z0-9-]+\/?$/.test(path);

  if (isResetPage || isActivatePage) {
    if (typeof window !== 'undefined') {
      window.location.href = workerLoginUrl('/');
    }
    return null;
  }

  // /join — standalone newsletter landing (the link to paste in IG bio,
  // Discogs profile, mailer QR). Trailing slash optional to match the rest
  // of the site's routing.
  const isJoinPage = /^\/join\/?$/.test(path);
  if (isJoinPage) return <JoinPage onBack={()=>navigate('/')} />;

  if(page==='login') return (
    <div style={{background:S.bg,minHeight:'100vh',color:S.text,fontFamily:"'Inter',system-ui,sans-serif"}}>
      <Nav onLogo={()=>setPage('shop')}><button onClick={()=>setPage('shop')} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1.5,textTransform:'uppercase',padding:'5px 12px',borderRadius:2,whiteSpace:'nowrap'}}>← Shop</button></Nav>
      <LoginScreen onLogin={()=>setPage('admin')} />
    </div>
  );

  if(page==='admin') return (
    <div style={{background:S.bg,minHeight:'100vh',color:S.text,fontFamily:"'Inter',system-ui,sans-serif"}}>
      <Nav onLogo={()=>setPage('shop')}><button onClick={()=>setPage('shop')} style={{background:'none',border:`1px solid ${S.border}`,color:S.muted,cursor:'pointer',fontSize:9,letterSpacing:1.5,textTransform:'uppercase',padding:'5px 12px',borderRadius:2,whiteSpace:'nowrap'}}>← Shop</button></Nav>
      <AdminPanel records={records} onUpdate={(id,p)=>setRecords(rs=>rs.map(r=>r.id===id?{...r,...p}:r))} onAdd={rec=>setRecords(rs=>[...rs,rec])} onDelete={id=>setRecords(rs=>rs.filter(r=>r.id!==id))} onLogout={()=>setPage('shop')} onLoadMore={loadMore} hasMore={hasMore} loadingMore={loadingMore} />
    </div>
  );

  return (
    <PlayerProvider gate={playGate}>
    <div style={{background:S.bg,minHeight:'100vh',color:S.text,fontFamily:"'Inter',system-ui,sans-serif",paddingBottom:'var(--player-h, 64px)'}}>
      <Nav onLogo={()=>{navigate('/');setPage('shop');setFilters(f=>({...f,forthcoming:false,dnb:false}));}}>
        {/* Icon buttons — row 1, top-right beside the logo on mobile */}
        <div style={{display:'flex',gap:6,alignItems:'center',order:navMobile?1:2,flexShrink:0,marginLeft:navMobile?'auto':0}}>
          <button onClick={()=>{ if (auth) navigate('/account'); else setAccountOpen(true); }} title={auth?'My Account':'Sign In'} aria-label={auth?'My Account':'Sign In'} style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,padding:'5px 10px',cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',flexShrink:0}}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={auth?S.accent:S.muted} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          </button>
          <button onClick={()=>setWishOpen(true)} title="Wishlist" aria-label="Wishlist" style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:2,padding:'5px 10px',cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',flexShrink:0,gap:5,color:wishItems.length>0?S.accent:S.muted}}>
            <HeartIcon wished={wishItems.length>0} size={13} />
            {wishItems.length>0 && <span style={{fontSize:10,fontWeight:700,letterSpacing:1}}>{wishItems.length}</span>}
          </button>
          <button onClick={()=>{setCartOpen(true);}} style={{background:cartCount>0?S.accent:S.surf,color:cartCount>0?'#080808':S.muted,border:`1px solid ${S.border}`,borderRadius:2,padding:'5px 12px',cursor:'pointer',fontSize:10,fontWeight:700,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap',flexShrink:0}}>
            {cartCount>0?`Cart (${cartCount})`:'Cart'}
          </button>
        </div>
        {/* FORTHCOMING + Search — inline on desktop, full-width row 2 on mobile */}
        {/* En movil la fila se parte: con Gift card, los tres botones ocupan el
            ancho de un telefono (340 de 345 px a 375) y el buscador baja a su
            propia fila, entero. Sin partir, el buscador se salia de la pantalla. */}
        <div style={{display:'flex',gap:6,alignItems:'center',order:navMobile?2:1,flex:navMobile?'1 1 100%':'1 1 auto',justifyContent:navMobile?'stretch':'flex-end',minWidth:0,flexWrap:navMobile?'wrap':'nowrap'}}>
          <button onClick={()=>setFilters(f=>({...f, forthcoming:!f.forthcoming, dnb:false, genre:null}))} title={filters.forthcoming?'Exit Forthcoming — back to all records':'Forthcoming pre-orders'} style={{background:filters.forthcoming?S.accent:'transparent',color:filters.forthcoming?'#080808':S.accent,border:`1.5px solid ${S.accent}`,borderRadius:2,padding:'5px 12px',cursor:'pointer',fontSize:10,fontWeight:800,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap',transition:'all 0.15s',fontFamily:'inherit',flexShrink:0}}>{filters.forthcoming?'✕ Forthcoming':'Forthcoming'}</button>
          <button onClick={()=>setFilters(f=>({...f, dnb:!f.dnb, forthcoming:false, genre:null}))} title={filters.dnb?'Exit Drum & Bass — back to all records':'Drum & Bass Only'} style={{background:filters.dnb?S.accent:'transparent',color:filters.dnb?'#080808':S.accent,border:`1.5px solid ${S.accent}`,borderRadius:2,padding:'5px 12px',cursor:'pointer',fontSize:10,fontWeight:800,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap',transition:'all 0.15s',fontFamily:'inherit',flexShrink:0}}>{filters.dnb?'✕ Drum & Bass':'Drum & Bass'}</button>
          {tarjeta && (
            <a href={GIFT_CARD.path} onClick={e=>{ if (e.metaKey||e.ctrlKey||e.shiftKey||e.button) return; e.preventDefault(); openGiftCard(); }}
              style={{background:esRutaTarjeta(path)?S.accent:'transparent',color:esRutaTarjeta(path)?'#080808':S.accent,border:`1.5px solid ${S.accent}`,borderRadius:2,padding:'5px 12px',cursor:'pointer',fontSize:10,fontWeight:800,letterSpacing:1.5,textTransform:'uppercase',whiteSpace:'nowrap',transition:'all 0.15s',fontFamily:'inherit',flexShrink:0,textDecoration:'none',display:'inline-flex',alignItems:'center',lineHeight:'normal',boxSizing:'border-box'}}>{GIFT_CARD.label}</a>
          )}
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search…" style={{background:S.surf,border:`1px solid ${S.border}`,color:S.text,borderRadius:2,padding:'5px 10px',fontSize:11,fontFamily:'inherit',outline:'none',maxWidth:navMobile?'none':180,minWidth:80,flex:1,boxSizing:'border-box'}} />
        </div>
      </Nav>

      {portalRoute ? (
        portalRoute.kind === 'policy'
          ? <PolicyPage key={portalRoute.page.path} page={portalRoute.page} onNavigate={navigate} />
          : portalRoute.kind === 'ig'
          ? <IgFeedPage onOpen={openProduct} onAdd={addToCart} isWished={isWished} onWishlistToggle={wishlistToggle} onNavigate={navigate} />
          : portalRoute.kind === 'account'
          ? <AccountPage
              key={auth?.session || 'anon'}
              auth={auth}
              onSignIn={handleSignIn}
              onOpenWishlist={()=>setWishOpen(true)}
              onLogout={handleLogout}
              onNavigate={navigate}
              alertsState={alertsState}
              onAlertsChange={(on)=>setAlertsState(st=>({ ...(st||{}), asked:true, emailAlerts:on, prompt:false }))}
              wishSyncedAt={wishSyncedAt}
            />
          : <EntityPage
              key={portalRoute.slug}
              slug={portalRoute.slug}
              auth={auth}
              onSignIn={handleSignIn}
              onNavigate={navigate}
              following={followSlugs.includes(portalRoute.slug)}
              onFollowChange={(slug,next)=>setFollowSlugs(f=>next?[...new Set([...f,slug])]:f.filter(x=>x!==slug))}
            />
      ) : (
      <>
      <div style={{padding:'56px 20px 44px',borderBottom:`1px solid ${S.border}`,maxWidth:1100,margin:'0 auto',textAlign:'left'}}>
        <Logo scale={window.innerWidth<480?1.4:2.2} />
        {filters.forthcoming
          ? <p style={{color:S.accent,fontSize:11,margin:'16px 0 0',letterSpacing:3,textTransform:'uppercase',fontWeight:700,textAlign:'left'}}>Forthcoming · Pre-order Now</p>
          : <p style={{color:S.muted,fontSize:11,margin:'16px 0 0',letterSpacing:3,textTransform:'uppercase',textAlign:'left'}}>Vinyl Delivered Worldwide</p>
        }
        {filters.forthcoming && <p style={{color:S.muted,fontSize:11,margin:'10px 0 0',lineHeight:1.6,maxWidth:520,textAlign:'left'}}>The releases we're most excited about, before they drop. Reserve yours now — we ship the moment they land in Madrid. Estimated arrival shown on each release.</p>}
        {filters.forthcoming && <button onClick={()=>setFilter('forthcoming',false)} style={{marginTop:18,background:'transparent',border:`1px solid ${S.border}`,color:S.text,cursor:'pointer',fontSize:10,fontWeight:700,letterSpacing:1.5,textTransform:'uppercase',padding:'8px 16px',borderRadius:2,fontFamily:'inherit',transition:'all 0.15s'}}>← Back to all records</button>}
      </div>

      <div style={{maxWidth:1100,margin:'0 auto',padding:'28px 16px'}}>
        <Filters filters={filters} onChange={setFilter} />
        {filters.forthcoming && (
          <div style={{display:'flex',justifyContent:'flex-end',gap:6,marginBottom:14}}>
            {['list','grid'].map(v=>(
              <button key={v} onClick={()=>setForthcomingView(v)} style={{background:forthcomingView===v?S.accent:'transparent',color:forthcomingView===v?'#080808':S.muted,border:`1px solid ${forthcomingView===v?S.accent:S.border}`,borderRadius:2,padding:'5px 14px',cursor:'pointer',fontSize:9,fontWeight:700,letterSpacing:1.5,textTransform:'uppercase',fontFamily:'inherit',transition:'all 0.15s'}}>{v}</button>
            ))}
          </div>
        )}
        {filters.forthcoming && forthcomingView==='list' ? (
          <div>
            {filtered.map(r=><ForthcomingRow key={r.id} r={r} onOpen={openProduct} onAdd={addToCart} isWished={isWished} onWishlistToggle={wishlistToggle} />)}
          </div>
        ) : (
          <div className="ho-rejilla">
            <style>{REJILLA_CSS}</style>
            {/* La tarjeta del newsletter (variant grid) ocupa una FILA entera
                (gridColumn 1/-1), no una celda: cada pagina es 12 discos, la
                fila del newsletter y 12 discos, todas completas. No se guarda
                ningun disco para la pagina siguiente: eso dejaba 23 y la ultima
                fila coja (6·6·NL·6·5, 2026-10-16). */}
            {filtered.flatMap((r, i) => {
              const card = <RecordCard key={r.id} r={r} onOpen={openProduct} onAdd={addToCart} isWished={isWished} onWishlistToggle={wishlistToggle} />;
              // Drop a newsletter card into the row after the 12th record, but only
              // when there are enough records that it doesn't look out of place.
              if (i === 11 && filtered.length > 14) {
                return [card, <NewsletterSignup key="nl-grid" variant="grid" source="grid" />];
              }
              return [card];
            })}
          </div>
        )}
        {/* "No records found." solo cuando Shopify ya ha contestado y no hay nada. */}
        {!filtered.length&&<div style={{textAlign:'center',color:S.muted,fontSize:12,padding:'60px 0'}}>{!shopifyLoaded?'Loading records…':shopifyErr?'The catalogue could not be loaded. Please refresh the page.':'No records found.'}</div>}
        {hasMore&&(
          <div style={{textAlign:'center',marginTop:32}}>
            <button onClick={loadMore} disabled={loadingMore} style={{background:'none',border:`1px solid ${S.border}`,color:loadingMore?S.muted:S.text,cursor:loadingMore?'not-allowed':'pointer',fontSize:10,fontWeight:700,letterSpacing:2,textTransform:'uppercase',padding:'12px 32px',borderRadius:2}}>
              {loadingMore?'Loading…':'Load More'}
            </button>
          </div>
        )}
      </div>

      </>
      )}

      {/* En las paginas de politicas no va el bloque de la newsletter. */}
      {portalRoute?.kind !== 'policy' && <NewsletterSignup variant="footer" source="footer" />}

      <footer style={{borderTop:`1px solid ${S.border}`,padding:'24px 20px',textAlign:'center',marginTop:40}}>
        <span style={{fontSize:9,color:S.muted,letterSpacing:3}}>HOUSEONLY · VINYL RECORD STORE · WORLDWIDE SHIPPING</span>
        {/* Enlaces de verdad (<a href>) a las paginas propias de politicas, en la
            misma pestana. La lista vive en src/policies.mjs, compartida con el
            pie del HTML prerenderizado. */}
        <nav aria-label="Store policies" style={{marginTop:14,display:'flex',gap:16,justifyContent:'center',flexWrap:'wrap'}}>
          {tarjeta && (
            <ILink to={GIFT_CARD.path} onNavigate={openGiftCard} style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',transition:'color 0.15s'}}>{GIFT_CARD.label}</ILink>
          )}
          {POLICY_PAGES.map(pg=>(
            <ILink key={pg.path} to={`${pg.path}/`} onNavigate={(to)=>{setCartOpen(false);navigate(to);window.scrollTo(0,0);}} style={{fontSize:9,color:S.muted,letterSpacing:1.5,textTransform:'uppercase',transition:'color 0.15s'}}>{pg.label}</ILink>
          ))}
        </nav>
        {/* Quien esta detras de la tienda, a la vista en todas las paginas
            (Merchant Center lo exige). Mismo texto que el pie prerenderizado. */}
        <div style={{marginTop:14}}><ShipTo style={{ justifyContent:'center', flexWrap:'wrap' }} /></div>
        <p style={{fontSize:10,color:S.muted,lineHeight:1.7,margin:'14px auto 0',maxWidth:'70ch'}}>
          {BUSINESS.about}<br />
          {TAX_NOTE}<br />
          {BUSINESS_LINE} · <a href={`mailto:${CONTACT_LINKS.email}`} style={{color:S.muted}}>{CONTACT_LINKS.email}</a><br />
          <a href={CONTACT_LINKS.instagram.url} target="_blank" rel="me noopener noreferrer" style={{color:S.muted}}>Instagram {CONTACT_LINKS.instagram.label}</a> · <a href={CONTACT_LINKS.discogs.url} target="_blank" rel="me noopener noreferrer" style={{color:S.muted}}>{CONTACT_LINKS.discogs.label}</a>
        </p>
      </footer>


      <Modal onNavigate={navigate} onOpenRecord={openProduct} auth={auth} onSignIn={handleSignIn} followSlugs={followSlugs}
        onFollowChange={(slug,next)=>setFollowSlugs(f=>next?[...new Set([...f,slug])]:f.filter(x=>x!==slug))}
        r={selected} onClose={closeProduct} onAdd={r=>{addToCart(r);setCartOpen(true);}} isWished={isWished} onWishlistToggle={wishlistToggle} />
      <CartDrawer cart={cart} open={cartOpen} onClose={()=>setCartOpen(false)} onRemove={id=>setCart(c=>c.filter(i=>i.id!==id))} onCheckout={async()=>{ await shopifyCheckout(cart, auth?.session||null); setCart([]); setCartOpen(false); }} />
      <AccountDrawer open={accountOpen} onClose={()=>setAccountOpen(false)} auth={auth} profile={profile} onSignIn={handleSignIn} onLogout={()=>{handleLogout();setAccountOpen(false);}} />
      <WishlistDrawer items={wishItems} precios={wishPrecios} open={wishOpen} onClose={()=>setWishOpen(false)} onRemove={wishlistRemove} onAddToCart={addWishlistItemToCart} onAddAllToCart={addAllWishlistToCart} onOpenItem={openWishlistItem} isLoggedIn={!!auth} onSignInClick={()=>{setWishOpen(false);setAccountOpen(true);}} />
      {audioGateOpen && (
        <div onClick={()=>setAudioGateOpen(false)} style={{position:'fixed',inset:0,background:'rgba(0,0,0,0.7)',zIndex:9999,display:'flex',alignItems:'center',justifyContent:'center',padding:20}}>
          <div onClick={e=>e.stopPropagation()} style={{background:S.surf,border:`1px solid ${S.border}`,borderRadius:6,padding:'28px 26px',maxWidth:360,width:'100%',textAlign:'center'}}>
            <div style={{fontSize:11,color:S.accent,letterSpacing:2,textTransform:'uppercase',fontWeight:700,marginBottom:10}}>Pre-order previews</div>
            <div style={{fontSize:14,color:S.text,lineHeight:1.55,marginBottom:6}}>This is a pre-order — create a free account to listen before it drops.</div>
            <div style={{fontSize:11,color:S.muted,lineHeight:1.5,marginBottom:20}}>The rest of the catalogue plays freely — this is just for the pre-order previews.</div>
            <button onClick={handleSignIn} style={{width:'100%',background:S.accent,color:'#080808',border:'none',borderRadius:4,padding:'12px 0',cursor:'pointer',fontSize:12,fontWeight:800,letterSpacing:1.5,textTransform:'uppercase',fontFamily:'inherit',marginBottom:10}}>Sign in / Create account</button>
            <button onClick={()=>setAudioGateOpen(false)} style={{background:'transparent',border:'none',color:S.muted,cursor:'pointer',fontSize:11,letterSpacing:1,textTransform:'uppercase',fontFamily:'inherit'}}>Not now</button>
          </div>
        </div>
      )}
      {alertsPrompt && auth?.session && (
        <AlertsPrompt
          asked={alertsState?.asked === true}
          display={alertsPrompt.display}
          email={profile?.email || alertsState?.email || ''}
          session={auth.session}
          onDone={(respuesta)=>{
            setAlertsPrompt(null);
            // Cerrarlo sin contestar no es un "no": se aparta y vuelve pasado
            // el descanso. Sin esto reaparecia en el siguiente follow.
            if (respuesta === null) {
              snoozeAlertsPrompt(auth.session).catch(()=>{});
              setAlertsState(st => ({ ...(st||{}), prompt:false }));
            }
            // Cerrar sin responder (clic fuera) NO cuenta: se vuelve a preguntar.
            if (respuesta !== null) setAlertsState(st => ({ ...(st||{}), asked:true, emailAlerts: respuesta === true, prompt:false }));
          }}
        />
      )}
      <PlayerBar isWished={isWished} onWishlistToggle={wishlistToggle} onOpenRelease={openProduct} />
    </div>
    </PlayerProvider>
  );
}
