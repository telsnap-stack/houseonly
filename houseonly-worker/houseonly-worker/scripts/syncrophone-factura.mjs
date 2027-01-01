#!/usr/bin/env node
// Syncrophone (source:syncrophone) — cargar una factura entera desde un JSON.
//
// Las fichas B2B de syncrophone.fr solo se ven con la sesion de Eduardo (sin
// sesion la misma URL devuelve la pagina del artista), asi que los datos no los
// puede leer este script: se sacan en su Chrome y llegan como un JSON con todo
// (titulo, sello, tags, precio, coste, peso, portada, prosa y pistas). Las
// portadas (www.syncrophone.fr/upload/image/…) y los mp3
// (play.syncrophone.fr/syncro/…) SI son publicos.
//
//   1. ALTA     crea en BORRADOR cada disco que no exista por SKU (productSet:
//               portada, prosa, precio, coste, peso, tags, stock de la factura)
//               y lo asigna a Online Store + House Only Headless.
//   2. AUDIO    snippets mp3 → R2 por el worker (?action=mirror-audio, clave
//               audio/{SKU}/NN-nombre.mp3).
//   3. FICHA    descripcion = prosa + <script id="tracks"> (el reproductor).
//   4. LIBRO    ?action=stock-csv: la factura ya dio cantidad a esos SKU.
//   5. LLEGADA  ?action=stock-add para lo que ya estaba en la tienda.
//   6. DISCOGS  (solo con --discogs) reenvia cada producto al webhook
//               products/create con &sync=1 → cola de revision de Discogs.
//
// Ejecutar DESPUES de desplegar el worker con `play.syncrophone.fr` en
// MIRROR_ALLOWED_HOSTS y `source:syncrophone` en ACCEPTED_SOURCE_TAGS. Antes de
// crear nada, --apply espeja UNA pista de prueba: si el worker no llega al
// audio, se para sin haber tocado Shopify.
//
//   node scripts/syncrophone-factura.mjs datos.json                dry-run
//   node scripts/syncrophone-factura.mjs datos.json --apply        pasos 1-5
//   node scripts/syncrophone-factura.mjs datos.json --apply --discogs
//   … --sin-audio   crea y anota aunque el audio no se pueda espejar
//
// Env: SHOPIFY_ADMIN_CLIENT_ID, SHOPIFY_ADMIN_CLIENT_SECRET (.dev.vars), PROD_BS.
// Se puede repetir: lo que ya existe con source:syncrophone no se vuelve a
// crear (solo se completa), R2 se sobrescribe con lo mismo y el libro de stock
// dice "ya aplicado". Un SKU que exista con OTRO origen no se toca: se lista.
import './lib/dev-vars.mjs';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHOPIFY_DOMAIN = 'house-only-2.myshopify.com';
const API_VERSION = '2026-04';
const PROD_BASE = 'https://houseonly-worker.emontagut.workers.dev';
const LOCATION = 'gid://shopify/Location/115150881152';
const CATEGORY = 'gid://shopify/TaxonomyCategory/me-3-6';
const PUBLICATIONS = ['gid://shopify/Publication/332417335680', 'gid://shopify/Publication/332424610176'];
const SOURCE_TAG = 'source:syncrophone';
const APPLY = process.argv.includes('--apply');
const DISCOGS = process.argv.includes('--discogs');
const SIN_AUDIO = process.argv.includes('--sin-audio');
const rutaDatos = process.argv.slice(2).find(a => !a.startsWith('--'))
  || join(dirname(fileURLToPath(import.meta.url)), 'data', 'syncrophone-I0687747.json');
const DATOS = JSON.parse(readFileSync(rutaDatos, 'utf8'));

// Misma regla que stock-csv y stock-add en el worker (src/lib/stock-add.ts).
if (!/^[A-Z0-9][A-Z0-9._-]{2,40}$/.test(DATOS.invoice || '')) {
  console.error(`ERROR: numero de factura no valido para el libro de stock: "${DATOS.invoice}".`);
  process.exit(1);
}
if (DATOS.source !== 'syncrophone' || !/^https:\/\/play\.syncrophone\.fr\//.test(DATOS.audio_base || '')) {
  console.error('ERROR: el JSON no es de Syncrophone (source / audio_base).');
  process.exit(1);
}

const CID = process.env.SHOPIFY_ADMIN_CLIENT_ID;
const CS = process.env.SHOPIFY_ADMIN_CLIENT_SECRET;
const BS = process.env.PROD_BS;
if (!CID || !CS) { console.error('ERROR: faltan SHOPIFY_ADMIN_CLIENT_ID / SHOPIFY_ADMIN_CLIENT_SECRET.'); process.exit(1); }
if (!BS) { console.error('ERROR: falta PROD_BS.'); process.exit(1); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const safeKey = (s) => String(s).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
export const claveAudio = (sku, i, nombre) =>
  `audio/${safeKey(sku)}/${String(i + 1).padStart(2, '0')}-${safeKey(nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '')) || 'track'}.mp3`;
export const soloProsa = (html) =>
  String(html || '').replace(/<script[^>]*id="tracks"[^>]*>[\s\S]*?<\/script>/gi, '').trim();
export const scriptDePistas = (pistas) =>
  `<script type="application/json" id="tracks">${JSON.stringify(pistas.map(p => ({ name: p.name, d: '', url: p.url }))).replace(/<\//g, '<\\/')}</script>`;

/** Entrada de productSet de un disco nuevo. Probada a mano el 2026-12-17 con PHONOGRAMME77. */
export function entradaProducto(rel) {
  return {
    title: rel.title,
    vendor: rel.vendor,
    status: 'DRAFT',
    descriptionHtml: rel.descriptionHtml || '',
    tags: rel.tags,
    category: CATEGORY,
    productOptions: [{ name: 'Title', values: [{ name: 'Default Title' }] }],
    files: rel.cover ? [{ originalSource: rel.cover, contentType: 'IMAGE', alt: `${rel.vendor} - ${rel.title}` }] : [],
    variants: [{
      optionValues: [{ optionName: 'Title', name: 'Default Title' }],
      sku: rel.sku,
      price: String(rel.price),
      inventoryPolicy: 'CONTINUE',
      inventoryItem: { cost: String(rel.cost), tracked: true, measurement: { weight: { value: Number(rel.weight) || 0.5, unit: 'KILOGRAMS' } } },
      inventoryQuantities: [{ locationId: LOCATION, name: 'available', quantity: rel.qty }],
    }],
  };
}

async function mintToken() {
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: CID, client_secret: CS });
  const r = await fetch(`https://${SHOPIFY_DOMAIN}/admin/oauth/access_token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
  });
  if (!r.ok) throw new Error(`Token endpoint ${r.status}: ${await r.text()}`);
  const d = await r.json();
  if (!d.access_token) throw new Error('Shopify no devolvio access_token');
  return d.access_token;
}
async function gql(token, query, variables) {
  for (let intento = 0; ; intento++) {
    const r = await fetch(`https://${SHOPIFY_DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query, variables }),
    });
    if (r.status === 429 && intento < 3) { await sleep(2000); continue; }
    if (!r.ok) throw new Error(`GraphQL ${r.status}: ${await r.text()}`);
    const d = await r.json();
    if (d.errors?.some(e => e.extensions?.code === 'THROTTLED') && intento < 3) { await sleep(2000); continue; }
    if (d.errors) throw new Error(`GraphQL: ${JSON.stringify(d.errors)}`);
    return d.data;
  }
}
async function worker(action, body) {
  const r = await fetch(`${PROD_BASE}/?action=${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BS}` },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, d };
}
async function espeja(url, key) {
  let res = await worker('mirror-audio', { url, key });
  if (!res.ok && (res.status >= 500 || res.status === 429)) { await sleep(1500); res = await worker('mirror-audio', { url, key }); }
  return res;
}

const Q_SKU = `query($q: String!) { productVariants(first: 10, query: $q) { nodes { id sku price product { id title vendor status tags descriptionHtml } } } }`;
const M_SET = `mutation($input: ProductSetInput!) { productSet(synchronous: true, input: $input) { product { id title vendor status tags descriptionHtml variants(first: 1) { nodes { id sku price } } } userErrors { field message code } } }`;
const M_PUB = `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`;
const M_UPD = `mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id } userErrors { field message } } }`;

async function buscaPorSku(token, sku) {
  const d = await gql(token, Q_SKU, { q: `sku:"${sku.replace(/"/g, '\\"')}"` });
  const v = d.productVariants.nodes.find(n => (n.sku || '').toLowerCase() === sku.toLowerCase());
  return v ? { ...v.product, variante: { id: v.id, sku: v.sku, price: v.price } } : null;
}

(async () => {
  const rels = DATOS.releases;
  const total = rels.reduce((n, r) => n + r.tracks.length, 0);
  const uds = rels.reduce((n, r) => n + r.qty, 0);
  const coste = rels.reduce((n, r) => n + r.qty * Number(r.cost), 0);
  console.log(`\n=== Syncrophone · ${DATOS.invoice} · ${rels.length} discos, ${uds} uds, ${coste.toFixed(2)} € de coste, ${total} pistas ===`);
  console.log(APPLY ? 'MODO: APPLY\n' : 'MODO: DRY RUN (añade --apply para escribir)\n');
  const skus = rels.map(r => r.sku.toLowerCase());
  const repes = skus.filter((s, i) => skus.indexOf(s) !== i);
  if (repes.length) { console.error(`ERROR: SKU repetidos en el JSON: ${[...new Set(repes)].join(', ')}`); process.exit(1); }

  const token = await mintToken();
  const fallos = [];
  const otros = [];
  let audioOk = true;
  let puedePublicar = true;

  // 0. Prueba de audio antes de crear nada: una pista por el worker.
  if (APPLY) {
    const r0 = rels.find(r => r.tracks.length);
    if (r0) {
      const res = await espeja(DATOS.audio_base + r0.tracks[0].src, claveAudio(r0.sku, 0, r0.tracks[0].name));
      if (!(res.ok && res.d.url)) {
        audioOk = false;
        const msg = `prueba de audio (${r0.sku}): mirror-audio ${res.status} ${res.d.error || ''}`;
        if (!SIN_AUDIO) {
          console.error(`ERROR: ${msg}\nNo se ha tocado Shopify. ¿Worker sin desplegar (host no permitido) o el audio pide sesion? Con --sin-audio se crean los borradores igualmente.`);
          process.exit(1);
        }
        console.log(`AVISO: ${msg} — se sigue sin audio (--sin-audio).\n`);
      } else console.log(`Prueba de audio: ok (${res.d.url})\n`);
    }
  }

  // 1 + 2 + 3. Alta, audio y ficha
  for (const rel of rels) {
    let p = await buscaPorSku(token, rel.sku);
    if (p && !p.tags.includes(SOURCE_TAG)) {
      otros.push(`${rel.sku} (${p.vendor} - ${p.title}, ${p.status}, ${p.tags.filter(t => t.startsWith('source:')).join(' ') || 'sin source'})`);
      console.log(`– ${rel.sku.padEnd(17)} ya existe con otro origen: no se toca`);
      continue;
    }
    let creado = false;
    if (!p) {
      if (!APPLY) {
        console.log(`+ ${rel.sku.padEnd(17)} se crearía · ${rel.vendor} - ${rel.title} · ${rel.price} € (coste ${rel.cost}) · ${rel.qty} uds · ${rel.tracks.length} pistas`);
        continue;
      }
      const s = await gql(token, M_SET, { input: entradaProducto(rel) });
      const errs = s.productSet.userErrors;
      if (errs.length || !s.productSet.product) {
        fallos.push(`${rel.sku}: productSet ${JSON.stringify(errs)}`);
        console.log(`✗ ${rel.sku.padEnd(17)} no se pudo crear: ${JSON.stringify(errs)}`);
        continue;
      }
      const np = s.productSet.product;
      p = { ...np, variante: np.variants.nodes[0] };
      creado = true;
      // La app no tiene write_publications (2026-12-17): sin ese permiso el disco
      // se queda sin Online Store (Headless lo asigna Shopify solo) y se avisa al
      // final. Es un borrador: no para la carga.
      if (puedePublicar) {
        try {
          const pub = await gql(token, M_PUB, { id: p.id, input: PUBLICATIONS.map(publicationId => ({ publicationId })) });
          if (pub.publishablePublish.userErrors.length) fallos.push(`${rel.sku}: publishablePublish ${JSON.stringify(pub.publishablePublish.userErrors)}`);
        } catch (e) {
          if (!/ACCESS_DENIED/.test(e.message)) throw e;
          puedePublicar = false;
        }
      }
      await sleep(300);
    }
    rel._p = p;

    const pistas = [];
    for (let i = 0; i < rel.tracks.length; i++) {
      const t = rel.tracks[i];
      const key = claveAudio(rel.sku, i, t.name);
      if (!APPLY) { pistas.push({ name: t.name, url: `(R2)/${key}` }); continue; }
      if (!audioOk) continue;
      const res = await espeja(DATOS.audio_base + t.src, key);
      if (res.ok && res.d.url) pistas.push({ name: t.name, url: res.d.url });
      else fallos.push(`${rel.sku} · ${t.name}: mirror-audio ${res.status} ${res.d.error || ''}`);
      await sleep(150);
    }
    const prosa = rel.descriptionHtml || soloProsa(p.descriptionHtml);
    if (!APPLY) { console.log(`· ${rel.sku.padEnd(17)} ya creado (${p.status}) · ${rel.tracks.length} pistas → audio/${safeKey(rel.sku)}/ · ficha: prosa ${prosa.length} car. + reproductor`); continue; }
    if (!pistas.length) { console.log(`${creado ? '+' : '·'} ${rel.sku.padEnd(17)} ${creado ? 'creado' : 'ya estaba'} — sin pistas espejadas, la ficha se queda con la prosa`); continue; }
    const u = await gql(token, M_UPD, { product: { id: p.id, descriptionHtml: prosa + scriptDePistas(pistas) } });
    const errs = u.productUpdate.userErrors;
    if (errs.length) fallos.push(`${rel.sku}: productUpdate ${JSON.stringify(errs)}`);
    console.log(`${errs.length ? '✗' : '✓'} ${rel.sku.padEnd(17)} ${creado ? 'creado' : 'ya estaba'} · ${pistas.length}/${rel.tracks.length} pistas en R2, ficha actualizada`);
  }

  // 4. Libro de stock: la factura ya dio cantidad a los productos de esta factura
  const items = rels.filter(r => r._p).map(r => ({ sku: r.sku, delta: r.qty }));
  if (APPLY) {
    if (items.length) {
      const r = await worker('stock-csv', { invoice: DATOS.invoice, source: DATOS.source, items });
      console.log(`\nLibro de stock (${items.length} SKU): ${r.ok ? 'anotado' : `ERROR ${r.status} ${r.d.error || ''}`}`);
      if (!r.ok) fallos.push(`stock-csv ${r.status}`);
    }
  } else console.log(`\nLibro de stock: anotaría los SKU de ${DATOS.invoice} que queden creados`);

  // 5. Llegada de lo que ya estaba en la tienda
  if (DATOS.ya_en_tienda?.length) {
    const r = await worker('stock-add', { invoice: DATOS.invoice, source: DATOS.source, dry: !APPLY, items: DATOS.ya_en_tienda });
    console.log(`Add stock (${DATOS.ya_en_tienda.map(i => `${i.sku} +${i.delta}`).join(', ')}): ${r.ok ? JSON.stringify(r.d.resultados || r.d) : `ERROR ${r.status} ${r.d.error || ''}`}`);
    if (!r.ok) fallos.push(`stock-add ${r.status}`);
  }

  // 6. Cola de revision de Discogs
  if (DISCOGS) {
    console.log('\nDiscogs — reenvío al webhook products/create (&sync=1):');
    for (const rel of rels) {
      const p = rel._p; if (!p) continue;
      const v = p.variante;
      const raw = JSON.stringify({ id: p.id, title: p.title, vendor: p.vendor, tags: p.tags.join(', '), variants: [{ id: v.id, sku: v.sku, price: String(v.price), barcode: '' }] });
      if (!APPLY) { console.log(`· ${rel.sku} se reenviaría`); continue; }
      const hmac = createHmac('sha256', CS).update(raw, 'utf8').digest('base64');
      const r = await fetch(`${PROD_BASE}/?action=webhook-shopify-product&sync=1`, {
        method: 'POST', body: raw,
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-SHA256': hmac, 'X-Shopify-Topic': 'products/create' },
      });
      const d = await r.json().catch(() => ({}));
      console.log(`  ${rel.sku.padEnd(17)} ${d.queued ? 'en cola' : (d.reason || `http ${r.status}`)}`);
      if (d.reason === 'no recognized source tag') fallos.push(`${rel.sku}: el worker desplegado aun no acepta ${SOURCE_TAG}`);
      await sleep(250);
    }
  }

  if (otros.length) console.log(`\n${otros.length} SKU ya en la tienda con otro origen (no tocados — decidir si suman stock):\n  ${otros.join('\n  ')}`);
  if (!puedePublicar) console.log(`\nAVISO: la app no tiene el permiso write_publications. Falta asignar el canal Online Store a los discos con ${SOURCE_TAG} antes de activarlos.`);
  console.log(fallos.length ? `\n${fallos.length} FALLO(S):\n  ${fallos.join('\n  ')}` : '\nSin fallos.');
  process.exit(fallos.length ? 1 : 0);
})();
