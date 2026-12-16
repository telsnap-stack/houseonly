#!/usr/bin/env node
/**
 * Pre-render script for SEO.
 * Runs after Vite build (`npm run build`).
 *
 * For each Shopify product:
 *   - Generates dist/products/<slug>/index.html with full meta tags + JSON-LD
 *
 * Also generates:
 *   - dist/sitemap.xml listing the homepage and every product URL
 *   - dist/robots.txt pointing to the sitemap
 *   - dist/fichas.json: que disco tiene cada /products/<slug>/ (lo lee el feed
 *     de Google del worker) y cuales se quedan sin pagina por slug repetido
 *
 * Uses the public Storefront API token (same as App.jsx).
 * Reads VITE_SHOPIFY_TOKEN from env if set, otherwise falls back to the public default.
 */

import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { descripcionDeProducto, cortesDelJson } from '../houseonly-worker/houseonly-worker/src/lib/html-text.mjs';
import { makeSlug, artistaDeVendor, encabezadoFicha, h1Ficha, tituloFicha, metaDeTags, gtinDe, relacionadas, bloqueFichaHtml, repartoDeFichas } from '../houseonly-worker/houseonly-worker/src/lib/ficha-seo.mjs';
import { generoDeTags } from '../houseonly-worker/houseonly-worker/src/lib/genres.mjs';
import { POLICY_PAGES, CONTACT_LINKS, BUSINESS, BUSINESS_LINE, HOME_TITLE, ABOUT_PAGE, TAX_NOTE, shippingDetailsLd, returnPolicyLd } from '../src/policies.mjs';
import { GIFT_CARD, esTarjetaRegalo } from '../src/giftcard.mjs';
import { pathToFileURL } from 'node:url';

// ── Config ──────────────────────────────────────────────────────
const SITE_URL = 'https://houseonly.store';
const SHOPIFY_DOMAIN = 'house-only-2.myshopify.com';
const SHOPIFY_TOKEN  = process.env.VITE_SHOPIFY_TOKEN || '3edf470af24f9bd4b81bca274121eec4';
const SHOPIFY_API    = '2024-01';
const DIST_DIR = 'dist';
// De donde salen las entidades para prerenderizar sus fichas. Pages define
// VITE_WORKER_URL en los dos entornos —staging en el preview, prod en
// produccion—; el valor por defecto es el de prod, que es lo correcto para
// cualquier build que no sea el del preview.
const ENTITY_WORKER = process.env.VITE_WORKER_URL || 'https://houseonly-worker.emontagut.workers.dev';

/**
 * Una ficha con uno o dos discos no merece estar en el indice de Google: son
 * 1311 de 1475, y mil trescientas paginas casi vacias es justo lo que se
 * penaliza como relleno, arrastrando al dominio entero. Se generan igual —para
 * navegar y para compartir— pero piden no ser indexadas.
 *
 * `follow` y no `nofollow`: que los rastreadores sigan los enlaces a los
 * productos, que esos si valen.
 */
const MIN_DISCOS_INDEXABLE = 3;
const esIndexable = e => (e.total || 0) >= MIN_DISCOS_INDEXABLE;

// El slug, el titulo y el bloque de texto de la ficha salen de
// lib/ficha-seo.mjs, la misma copia que usan App.jsx y el worker.

// ── HTML escaping ──────────────────────────────────────────────
function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function escapeJson(s) {
  // For embedding inside JSON-LD <script> tag — escape </script>
  return String(s).replace(/<\/script/gi, '<\\/script');
}

// ── Shopify fetch ──────────────────────────────────────────────
// This step gates the whole deploy: `npm run build` is `vite build && node
// scripts/prerender.mjs`, and a non-zero exit here fails the Cloudflare Pages
// build, so nothing ships. A single ConnectTimeoutError against Shopify — one
// dropped TCP handshake — was enough to do that. Retry the transient classes
// (network errors, 429, 5xx, GraphQL throttling) with exponential backoff, and
// keep failing loudly on everything else: a genuine outage SHOULD stop the
// deploy rather than publish a site with no prerendered pages, because Pages
// then keeps the previous good deployment.
const RETRIES       = 5;
const RETRY_BASE_MS = 1000;
const REQ_TIMEOUT_MS = 20000;   // a hung connection must not stall the build

const sleep = (ms) => new Promise(res => setTimeout(res, ms));
const fatal = (msg) => Object.assign(new Error(msg), { fatal: true });

async function shopifyQuery(query, attempt = 1) {
  try {
    const r = await fetch(`https://${SHOPIFY_DOMAIN}/api/${SHOPIFY_API}/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Storefront-Access-Token': SHOPIFY_TOKEN,
      },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(60000),
    });
    // 4xx other than 429 means the request itself is wrong (bad token, bad
    // query) — retrying just burns five more attempts on the same answer.
    if (r.status !== 429 && r.status >= 400 && r.status < 500) {
      throw fatal(`Shopify HTTP ${r.status}`);
    }
    if (!r.ok) throw new Error(`Shopify HTTP ${r.status}`);   // 429 / 5xx: retry
    const d = await r.json();
    if (d.errors) {
      const msg = d.errors[0].message || 'GraphQL error';
      // Storefront throttling arrives as a 200 with an errors array.
      if (!/throttl/i.test(msg)) throw fatal(msg);
      throw new Error(msg);
    }
    return d.data;
  } catch (err) {
    if (err.fatal || attempt > RETRIES) throw err;
    const wait = RETRY_BASE_MS * 2 ** (attempt - 1);
    console.warn(`[prerender] ${err.message} — retry ${attempt}/${RETRIES} in ${wait}ms`);
    await sleep(wait);
    return shopifyQuery(query, attempt + 1);
  }
}

const PAIS_PRERENDER = 'ES';

async function fetchAllProducts() {
  const all = [];
  let cursor = null;
  for (let i = 0; i < 50; i++) { // hard cap — 50 pages * 50 = 2500 products
    const after = cursor ? `, after: "${cursor}"` : '';
    // Precio del mercado de España (IVA incluido): el HTML estatico y el
    // JSON-LD llevan el mismo precio que el feed de Google, que solo apunta a
    // paises de la UE. La app, al montar, pone el del pais del visitante.
    const data = await shopifyQuery(`query @inContext(country: ${PAIS_PRERENDER}) {
      products(first: 50${after}) {
        pageInfo { hasNextPage endCursor }
        edges {
          node {
            id title vendor descriptionHtml tags handle isGiftCard productType createdAt
            variants(first:1) { edges { node { sku barcode weight weightUnit price { amount currencyCode } quantityAvailable } } }
            images(first:1) { edges { node { url } } }
          }
        }
      }
    }`);
    const { edges, pageInfo } = data.products;
    all.push(...edges.map(e => e.node));
    if (!pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
  }
  return all;
}

/** El peso de la variante en kg (Storefront: weight + weightUnit). Sin peso, 0. */
const A_KG = { KILOGRAMS: 1, GRAMS: 0.001, POUNDS: 0.45359237, OUNCES: 0.028349523125 };
export function pesoEnKg(weight, unit) {
  const w = Number(weight);
  return Number.isFinite(w) && w > 0 ? w * (A_KG[unit] ?? 1) : 0;
}

// ── Parse product (mirror App.jsx parseProduct) ────────────────
function parseProduct(node) {
  const v = node.variants.edges[0]?.node;
  const img = node.images.edges[0]?.node;
  const tags = node.tags || [];
  // Las mismas reglas que la ficha: si no, el <meta> y la pagina dirian cosas
  // distintas del mismo disco.
  const limpia = descripcionDeProducto(node.descriptionHtml || '');
  const desc = limpia.texto;
  const artist = artistaDeVendor(node.vendor);
  const title = node.title || '';
  const catalog = v?.sku || '';
  const { label, year, forthcoming, releaseDate } = metaDeTags(tags);
  const price = parseFloat(v?.price?.amount || 0) || 0;
  const stock = v?.quantityAvailable ?? 0;
  return {
    title, artist, label, catalog, desc, price, stock, year,
    genre: generoDeTags(tags)?.label || '',
    tracks: cortesDelJson(node.descriptionHtml || ''),
    descTracks: limpia.cortesDelTexto,
    forthcoming, releaseDate,
    gtin: gtinDe(v?.barcode),
    pesoKg: pesoEnKg(v?.weight, v?.weightUnit),
    createdAt: node.createdAt || '',
    image: img?.url || '',
    slug: makeSlug(artist, title, catalog, tags),
    handle: node.handle || '',
    id: node.id || '',
  };
}

/**
 * Los discos que llevan /products/<slug>/ y entran en el sitemap. La tarjeta
 * regalo no: tiene su propia pagina, /gift-card/ (src/giftcard.mjs).
 */
export function productosDelCatalogo(nodes) {
  return nodes.filter(n => !esTarjetaRegalo(n)).map(parseProduct).filter(p => p.title && p.slug);
}

/** dist/fichas.json: slug → handle del disco que tiene esa pagina. */
export function renderFichas({ fichas, repetidas }, generado = new Date().toISOString()) {
  return JSON.stringify({
    generado,
    fichas: Object.fromEntries([...fichas].map(([slug, p]) => [slug, p.handle])),
    repetidas: repetidas.map(r => ({ slug: r.slug, ficha: r.ficha.handle, sinFicha: r.sinFicha.map(p => p.handle) })),
  });
}

// ── HTML template ──────────────────────────────────────────────
// We use the same Vite-built index.html but replace <head> contents
// and inject SEO content into the body. Googlebot sees the SEO content;
// React then hydrates and replaces it on the client.
function getIndexTemplate() {
  const path = join(DIST_DIR, 'index.html');
  if (!existsSync(path)) {
    throw new Error(`${path} not found. Run \`vite build\` first.`);
  }
  return readFileSync(path, 'utf8');
}

export function renderProductHtml(template, product, relacionados = []) {
  const url = `${SITE_URL}/products/${product.slug}/`;
  const fullTitle = tituloFicha(product);
  const encabezado = encabezadoFicha(product);
  const descShort = (product.desc || '').replace(/\s+/g, ' ').trim().slice(0, 155);
  /**
   * Muchas descripciones quedan vacias a proposito: su contenido era plantilla
   * —"X by Y released on Z", la coletilla de envio, el tracklist duplicado— y
   * ahora se limpia al leer. Pero el <meta> y el JSON-LD no pueden ir vacios,
   * asi que se arma uno con los campos que SI existen, sin dejar huecos ni
   * puntos sueltos cuando falta el sello o el catalogo.
   */
  const metaDesc = descShort || [
    [product.title, product.artist ? `by ${product.artist}` : ''].filter(Boolean).join(' '),
    [product.label, product.catalog].filter(Boolean).join(' '),
    product.year ? String(product.year) : '',
    'Vinyl, shipped worldwide from House Only.',
  ].filter(Boolean).join('. ').replace(/\.\s*\./g, '.');


  // JSON-LD Product schema
  const envio = product.stock > 0 && !product.forthcoming ? shippingDetailsLd(product.pesoKg) : [];
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: encabezado,
    description: metaDesc,
    sku: product.catalog,
    ...(product.gtin ? { [product.gtin.prop]: product.gtin.value } : {}),
    brand: product.label ? { '@type': 'Brand', name: product.label } : undefined,
    image: product.image || undefined,
    offers: {
      '@type': 'Offer',
      url,
      priceCurrency: 'EUR',
      price: product.price.toFixed(2),
      itemCondition: 'https://schema.org/NewCondition',
      availability: product.stock > 0
        ? 'https://schema.org/InStock'
        : 'https://schema.org/OutOfStock',
      seller: { '@type': 'Organization', name: 'House Only' },
      // Plazos y tarifas de un disco que sale ya: ni pre-orders ni agotados.
      ...(envio.length ? { shippingDetails: envio } : {}),
      hasMerchantReturnPolicy: returnPolicyLd(),
    },
  };

  // Build <head> additions
  const seoHead = `
    <title>${escapeHtml(fullTitle)}</title>
    <meta name="description" content="${escapeHtml(metaDesc)}" />
    <link rel="canonical" href="${escapeHtml(url)}" />
    <meta name="shopify-handle" content="${escapeHtml(product.handle || '')}" />
    <meta property="og:type" content="product" />
    <meta property="og:title" content="${escapeHtml(fullTitle)}" />
    <meta property="og:description" content="${escapeHtml(metaDesc)}" />
    <meta property="og:url" content="${escapeHtml(url)}" />
    <meta property="og:site_name" content="House Only" />
    ${product.image ? `<meta property="og:image" content="${escapeHtml(product.image)}" />` : ''}
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(fullTitle)}" />
    <meta name="twitter:description" content="${escapeHtml(metaDesc)}" />
    ${product.image ? `<meta name="twitter:image" content="${escapeHtml(product.image)}" />` : ''}
    <script type="application/ld+json">${escapeJson(JSON.stringify(jsonLd))}</script>
  `;

  // La ficha en el HTML servido, visible y DENTRO de #root, como las paginas de
  // politicas: la lee quien no ejecuta JavaScript y React la sustituye al
  // montar. Antes iba fuera de #root y escondida a -9999px, que para un buscador
  // es texto oculto. El bloque de texto y enlaces es el mismo que pinta el modal
  // (bloqueFichaHtml, lib/ficha-seo.mjs).
  const seoBody = `<main style="max-width:680px;margin:0 auto;padding:34px 20px;min-height:100vh;background:#080808;color:#efefef;font-family:Inter,system-ui,sans-serif">
${product.image ? `<img src="${escapeHtml(product.image)}" alt="${escapeHtml(encabezado)}" width="240" height="240" style="display:block;width:240px;height:240px;object-fit:cover" />` : ''}
<h1 style="font-size:22px;margin:18px 0 6px">${escapeHtml(h1Ficha(product))}</h1>
<p style="font-size:16px;font-weight:800;color:#c8ff00;margin:0 0 4px">€${product.price.toFixed(2)}</p>
${bloqueFichaHtml(product, relacionados)}
</main>`;

  // Replace the original <title>houseonly</title> and inject head + body content.
  // Also strip the static canonical that index.html carries (it points to the
  // homepage "/" and is correct for the SPA home + non-prerendered routes, but
  // on a prerendered product page it would duplicate — and precede — the
  // per-product canonical injected via seoHead, making crawlers/browsers treat
  // the homepage as canonical. Remove it here so the product page has exactly
  // one canonical (its own). The home and other SPA routes keep the static one.
  let html = template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/i, '')
    .replace('</head>', `${seoHead}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root">${seoBody}</div>`);

  return html;
}

// ── Sitemap + robots.txt ────────────────────────────────────────
// ── Fichas de entidad (artistas y sellos) ───────────────────────
//
// Una pagina por artista y por sello con producto vivo. Sin esto, /artist/x/
// existe solo para quien llega con JavaScript: Google veria la cascara vacia de
// la SPA y no habria nada que indexar.

/** Misma regla que entityPath() en App.jsx: sello puro va a /label/, el resto a /artist/. */
function entityDir(e) {
  const roles = e.roles || [];
  return roles.includes('label') && !roles.includes('artist') ? 'label' : 'artist';
}

async function fetchEntities() {
  const r = await fetch(`${ENTITY_WORKER}?action=entity-index`, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`entity-index HTTP ${r.status}`);
  const d = await r.json();
  return Array.isArray(d.entities) ? d.entities : [];
}

function renderEntityHtml(template, e) {
  const dir = entityDir(e);
  const url = `${SITE_URL}/${dir}/${e.slug}/`;
  const rol = dir === 'label' ? 'label' : 'artist';
  const title = `${e.display} — vinyl ${rol === 'label' ? 'releases' : 'records'} | House Only`;
  const desc = `Every ${e.display} record in stock at House Only — ${e.total} ${e.total === 1 ? 'release' : 'releases'}. Follow ${e.display} to get new ones first. Worldwide shipping.`;

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': rol === 'label' ? 'Organization' : 'MusicGroup',
    name: e.display,
    url,
  };

  // Mismo procedimiento que las fichas de producto: se quitan el <title> y el
  // canonical de la plantilla y se inyecta el bloque entero. La plantilla no
  // trae <meta name="description">, asi que sustituirla no valdria de nada.
  const seoHead = `  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(desc)}" />${esIndexable(e) ? '' : `
  <meta name="robots" content="noindex,follow" />`}
  <link rel="canonical" href="${url}" />
  <meta property="og:type" content="profile" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(desc)}" />
  <meta property="og:url" content="${url}" />
  <meta name="entity-slug" content="${escapeHtml(e.slug)}" />
  <script type="application/ld+json">${escapeJson(JSON.stringify(jsonLd))}</script>`;

  // Un H1 en el HTML servido: sin esto, lo unico que ve un rastreador sin
  // JavaScript es la cascara de la SPA.
  const seoBody = `<noscript><h1>${escapeHtml(e.display)}</h1><p>${escapeHtml(desc)}</p></noscript>`;

  return template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/i, '')
    .replace('</head>', `${seoHead}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root"></div>${seoBody}`);
}

// Paginas de politicas (/shipping, /returns, /contact, /privacy, /terms,
// /legal). El texto es el de Shopify, limpio, servido por el worker
// (?action=shop-policies): nada escrito a mano. Va DENTRO de #root con
// data-policy-type, para que quien no ejecuta JavaScript lo lea y para que la
// app lo recoja al montar sin volver a pedirlo.
async function fetchPolicies() {
  const r = await fetch(`${ENTITY_WORKER}?action=shop-policies`, { signal: AbortSignal.timeout(30000) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
  return d.policies || [];
}

function renderPolicyHtml(template, pg, policy) {
  const url = `${SITE_URL}${pg.path}/`;
  const title = `${pg.title} — House Only`;
  const seoHead = `  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(pg.description)}" />
  <link rel="canonical" href="${url}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(pg.description)}" />
  <meta property="og:url" content="${url}" />`;
  const contacto = pg.type === 'CONTACT_INFORMATION'
    ? `<p><a href="mailto:${escapeHtml(CONTACT_LINKS.email)}" style="color:#c8ff00;font-size:26px;font-weight:800;text-decoration:none">${escapeHtml(CONTACT_LINKS.email)}</a></p>
<p><a href="${escapeHtml(CONTACT_LINKS.instagram.url)}" style="color:#c8ff00">Instagram ${escapeHtml(CONTACT_LINKS.instagram.label)}</a> · <a href="${escapeHtml(CONTACT_LINKS.discogs.url)}" style="color:#c8ff00">${escapeHtml(CONTACT_LINKS.discogs.label)}</a></p>`
    : '';
  // policy.html ya viene limpio del worker (solo p, strong, a, ul, li, h2).
  const cuerpo = `<main style="max-width:1100px;margin:0 auto;padding:34px 20px;color:#efefef;font-family:Inter,system-ui,sans-serif;line-height:1.7">
<h1 style="font-size:32px;margin:0">${escapeHtml(policy.title || pg.title)}</h1>
${policy.lastUpdated ? `<p style="font-size:12px;color:#585858;margin:8px 0 0">${escapeHtml(policy.lastUpdated)}</p>` : ''}
<div style="height:22px"></div>
<!--email_off-->${contacto}
<div data-policy-type="${escapeHtml(pg.type)}" data-policy-title="${escapeHtml(policy.title || pg.title)}" data-policy-updated="${escapeHtml(policy.lastUpdated || '')}" style="max-width:65ch">${policy.html}</div><!--/email_off-->
<p><a href="/" style="color:#c8ff00">Back to the shop</a></p>
</main>`;
  return template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/i, '')
    .replace('</head>', `${seoHead}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root">${cuerpo}</div>`);
}

// Pie con las politicas, DENTRO de #root: lo ve quien no ejecuta JavaScript
// (Google Merchant Center comprueba que esten enlazadas) y desaparece al montar
// la app, que pinta el suyo (createRoot sustituye el contenido de #root). Se
// aplica lo ultimo, sobre el HTML ya terminado de cada pagina.
export function conPiePoliticas(html) {
  const enlaces = POLICY_PAGES
    .map(pg => `<a href="${escapeHtml(pg.path)}/" style="color:#585858;text-decoration:none;margin:0 8px;font-size:9px;letter-spacing:1.5px;text-transform:uppercase">${escapeHtml(pg.label)}</a>`)
    .join('');
  const quien = `<p style="color:#585858;font-size:10px;line-height:1.7;margin:14px auto 0;max-width:70ch">${escapeHtml(BUSINESS.about)}<br />${escapeHtml(TAX_NOTE)}<br /><!--email_off-->${escapeHtml(BUSINESS_LINE)} · <a href="mailto:${escapeHtml(CONTACT_LINKS.email)}" style="color:#585858">${escapeHtml(CONTACT_LINKS.email)}</a><!--/email_off--><br /><a href="${escapeHtml(CONTACT_LINKS.instagram.url)}" rel="me" style="color:#585858">Instagram ${escapeHtml(CONTACT_LINKS.instagram.label)}</a> · <a href="${escapeHtml(CONTACT_LINKS.discogs.url)}" rel="me" style="color:#585858">${escapeHtml(CONTACT_LINKS.discogs.label)}</a></p>`;
  const pie = `<footer style="border-top:1px solid #1e1e1e;padding:24px 20px;text-align:center;font-family:Inter,system-ui,sans-serif"><nav aria-label="Store policies">${enlaces}</nav>${quien}</footer>`;
  // Al final del contenido de #root, haya algo dentro (paginas de politicas) o no.
  if (html.includes('<div id="root"></div>')) return html.replace('<div id="root"></div>', `<div id="root">${pie}</div>`);
  return html.replace(/(<div id="root">[\s\S]*?<\/main>)(<\/div>)/, `$1${pie}$2`);
}

// Portada. La plantilla sale de Vite con <title>houseonly</title> y nada mas:
// aqui se le pone titulo, descripcion y el JSON-LD de la tienda (quien es, donde
// esta, como contactar), que es lo que Merchant Center coteja con Business info.
// Solo para dist/index.html: las demas paginas parten de la plantilla limpia.
export function renderHomeHtml(template) {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'OnlineStore',
    name: BUSINESS.name,
    legalName: BUSINESS.legalName,
    url: `${SITE_URL}/`,
    description: BUSINESS.about,
    email: CONTACT_LINKS.email,
    vatID: BUSINESS.vat,
    address: {
      '@type': 'PostalAddress',
      streetAddress: BUSINESS.street,
      postalCode: BUSINESS.postalCode,
      addressLocality: BUSINESS.city,
      addressRegion: BUSINESS.region,
      addressCountry: BUSINESS.countryCode,
    },
    contactPoint: { '@type': 'ContactPoint', contactType: 'customer service', email: CONTACT_LINKS.email, url: `${SITE_URL}/contact/` },
    sameAs: [CONTACT_LINKS.instagram.url, CONTACT_LINKS.discogs.url],
  };
  const seoHead = `  <title>${escapeHtml(HOME_TITLE)}</title>
  <meta name="description" content="${escapeHtml(BUSINESS.about)}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeHtml(HOME_TITLE)}" />
  <meta property="og:description" content="${escapeHtml(BUSINESS.about)}" />
  <meta property="og:url" content="${SITE_URL}/" />
  <script type="application/ld+json">${escapeJson(JSON.stringify(jsonLd))}</script>`;
  return template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace('</head>', `${seoHead}\n  </head>`);
}

// /ig — destino del link de la bio de Instagram. La lista la pinta el cliente
// (sale del feed del worker); aqui solo van el titulo, la descripcion y el
// canonical propios, para que el enlace compartido no salga como la portada.
function renderIgHtml(template) {
  const url = `${SITE_URL}/ig/`;
  const title = 'Seen on Instagram — House Only';
  const desc = 'Every record from our Instagram Reels, newest first. House Only — vinyl delivered worldwide.';
  const seoHead = `  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(desc)}" />
  <link rel="canonical" href="${url}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(desc)}" />
  <meta property="og:url" content="${url}" />`;
  const seoBody = `<noscript><h1>Seen on Instagram</h1><p>${escapeHtml(desc)}</p></noscript>`;
  return template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/i, '')
    .replace('</head>', `${seoHead}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root"></div>${seoBody}`);
}

// /gift-card/ — la ficha de la tarjeta regalo la pinta el cliente (con los
// importes que sirva Shopify); aqui van su titulo, descripcion y canonical.
function renderGiftCardHtml(template) {
  const url = `${SITE_URL}${GIFT_CARD.path}`;
  const seoHead = `  <title>${escapeHtml(GIFT_CARD.title)}</title>
  <meta name="description" content="${escapeHtml(GIFT_CARD.description)}" />
  <link rel="canonical" href="${url}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeHtml(GIFT_CARD.title)}" />
  <meta property="og:description" content="${escapeHtml(GIFT_CARD.description)}" />
  <meta property="og:url" content="${url}" />`;
  const seoBody = `<noscript><h1>Gift card</h1><p>${escapeHtml(GIFT_CARD.description)}</p></noscript>`;
  return template
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/\s*<link\s+rel=["']canonical["'][^>]*>/i, '')
    .replace('</head>', `${seoHead}\n  </head>`)
    .replace('<div id="root"></div>', `<div id="root"></div>${seoBody}`);
}

export function renderSitemap(products, entities = [], policyPaths = [], { giftCard = false } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    `<url><loc>${SITE_URL}/</loc><lastmod>${today}</lastmod><priority>1.0</priority></url>`,
    // Solo si Shopify la sirve: mientras esta en borrador la pagina no ensena nada.
    ...(giftCard ? [`<url><loc>${SITE_URL}${GIFT_CARD.path}</loc><lastmod>${today}</lastmod><priority>0.5</priority></url>`] : []),
    ...policyPaths.map(p => `<url><loc>${SITE_URL}${p}/</loc><lastmod>${today}</lastmod><priority>0.3</priority></url>`),
    // Una URL por slug: dos discos con el mismo artista y titulo comparten
    // pagina (la del ultimo que se escribe) y salian dos veces.
    ...[...new Set(products.map(p => p.slug))].map(slug =>
      `<url><loc>${SITE_URL}/products/${slug}/</loc><lastmod>${today}</lastmod><priority>0.8</priority></url>`
    ),
    // Solo las indexables: pedir que no se indexe y a la vez listarla en el
    // sitemap son dos ordenes contradictorias.
    ...entities.filter(esIndexable).map(e =>
      `<url><loc>${SITE_URL}/${entityDir(e)}/${e.slug}/</loc><lastmod>${today}</lastmod><priority>0.6</priority></url>`
    ),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>
`;
}

function renderRobots() {
  return `User-agent: *
Allow: /

Sitemap: ${SITE_URL}/sitemap.xml
`;
}

// ── Main ────────────────────────────────────────────────────────
async function main() {
  console.log('[prerender] Fetching Shopify products...');
  const nodes = await fetchAllProducts();
  const products = productosDelCatalogo(nodes);
  const giftCardPublicada = nodes.some(esTarjetaRegalo);
  console.log(`[prerender] Got ${products.length} products`);

  console.log('[prerender] Reading dist/index.html template...');
  const template = getIndexTemplate();

  console.log('[prerender] Generating product pages...');
  const reparto = repartoDeFichas(products);
  let written = 0;
  for (const p of reparto.fichas.values()) {
    const out = join(DIST_DIR, 'products', p.slug, 'index.html');
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, conPiePoliticas(renderProductHtml(template, p, relacionadas(p, products))));
    written++;
  }
  console.log(`[prerender] Wrote ${written} product pages`);
  for (const r of reparto.repetidas) {
    console.warn(`[prerender] ⚠ URL repetida /products/${r.slug}/: es de ${r.ficha.catalog}; sin ficha propia: ${r.sinFicha.map(p => p.catalog || p.handle).join(', ')}`);
  }
  writeFileSync(join(DIST_DIR, 'fichas.json'), renderFichas(reparto));

  // Las fichas de entidad NO pueden tumbar el build: si el worker no contesta,
  // se avisa y se sigue. Un despliegue sin paginas de artista es un problema
  // pequeño; un despliegue que no ocurre es uno grande.
  let entities = [];
  try {
    console.log('[prerender] Fetching entities...');
    entities = await fetchEntities();
    let e = 0;
    for (const ent of entities) {
      const out = join(DIST_DIR, entityDir(ent), ent.slug, 'index.html');
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, conPiePoliticas(renderEntityHtml(template, ent)));
      e++;
    }
    const indexables = entities.filter(esIndexable).length;
    console.log(`[prerender] Wrote ${e} entity pages (${indexables} indexable, ${e - indexables} noindex)`);
  } catch (err) {
    console.warn(`[prerender] ⚠ entity pages skipped: ${err.message}`);
  }

  // Politicas: si el worker no contesta (o le falta el scope a la app de
  // Shopify), se avisa y se sigue; la app las pide al worker al navegar.
  let policyPaths = [];
  try {
    // /about lleva el texto en el repo: no depende de que el worker conteste.
    let policies = [];
    try { policies = await fetchPolicies(); }
    catch (err) { console.warn(`[prerender] ⚠ Shopify policies skipped: ${err.message}`); }
    for (const pg of POLICY_PAGES) {
      const pol = pg.local ? ABOUT_PAGE : policies.find(x => x.type === pg.type);
      if (!pol) { console.warn(`[prerender] ⚠ ${pg.path}: Shopify no tiene ${pg.type}`); continue; }
      mkdirSync(join(DIST_DIR, pg.path.slice(1)), { recursive: true });
      writeFileSync(join(DIST_DIR, pg.path.slice(1), 'index.html'), conPiePoliticas(renderPolicyHtml(template, pg, pol)));
      policyPaths.push(pg.path);
    }
    console.log(`[prerender] Wrote ${policyPaths.length} policy pages: ${policyPaths.join(' ')}`);
  } catch (err) {
    console.warn(`[prerender] ⚠ policy pages skipped: ${err.message}`);
  }

  mkdirSync(join(DIST_DIR, 'ig'), { recursive: true });
  writeFileSync(join(DIST_DIR, 'ig', 'index.html'), conPiePoliticas(renderIgHtml(template)));
  console.log('[prerender] Wrote /ig');

  mkdirSync(join(DIST_DIR, 'gift-card'), { recursive: true });
  writeFileSync(join(DIST_DIR, 'gift-card', 'index.html'), conPiePoliticas(renderGiftCardHtml(template)));
  console.log(`[prerender] Wrote /gift-card (${giftCardPublicada ? 'publicada, en el sitemap' : 'no publicada todavia, fuera del sitemap'})`);

  // La portada (y el fallback de la SPA) es la propia plantilla: se reescribe
  // con el pie al final, cuando ya no hace falta limpia.
  writeFileSync(join(DIST_DIR, 'index.html'), conPiePoliticas(renderHomeHtml(template)));

  console.log('[prerender] Generating sitemap.xml...');
  writeFileSync(join(DIST_DIR, 'sitemap.xml'), renderSitemap(products, entities, policyPaths, { giftCard: giftCardPublicada }));

  console.log('[prerender] Generating robots.txt...');
  writeFileSync(join(DIST_DIR, 'robots.txt'), renderRobots());

  console.log(`[prerender] ✓ Done. ${products.length} products, ${entities.length} entities, sitemap, robots.`);
}

// Solo al ejecutarlo (npm run build), no al importarlo desde los tests.
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(err => {
    console.error('[prerender] FAILED:', err);
    process.exit(1);
  });
}
