#!/usr/bin/env node
// Inch By Inch (source:inchbyinch) — completar una factura cuyos productos ya
// se crearon en Shopify como borrador (portada, texto, precio, coste, stock).
// Lo que falta para que queden como los de cualquier otro importer:
//
//   1. AUDIO    snippets mp3 de la ficha del distribuidor → R2 por el worker
//               (?action=mirror-audio, clave audio/{SKU}/NN-nombre.mp3).
//   2. FICHA    descripcion = prosa del distribuidor + <script id="tracks">
//               (el reproductor ES la lista: se quita el <ol> provisional).
//   3. LIBRO    ?action=stock-csv: la factura ya dio cantidad a esos SKU, para
//               que un Add stock posterior con la misma factura no sume otra vez.
//   4. LLEGADA  ?action=stock-add para lo que ya estaba en la tienda (suma por
//               delta, con su registro en el libro).
//   5. DISCOGS  (solo con --discogs) reenvia cada producto al webhook
//               products/create con &sync=1 → cola de revision de Discogs.
//
// Ejecutar DESPUES de desplegar el worker con `couch.inchbyinch.eu` en
// MIRROR_ALLOWED_HOSTS y `source:inchbyinch` en ACCEPTED_SOURCE_TAGS.
//
//   node scripts/inchbyinch-factura.mjs                 dry-run (no escribe nada)
//   node scripts/inchbyinch-factura.mjs --apply         pasos 1-4
//   node scripts/inchbyinch-factura.mjs --apply --discogs   y ademas el 5
//   … [ruta/al/datos.json]   por defecto scripts/data/inchbyinch-7562.json
//
// Env: SHOPIFY_ADMIN_CLIENT_ID, SHOPIFY_ADMIN_CLIENT_SECRET (.dev.vars), PROD_BS.
// Se puede repetir: R2 se sobrescribe con lo mismo, la ficha se reescribe
// igual, y el libro de stock dice "ya aplicado".
import './lib/dev-vars.mjs';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SHOPIFY_DOMAIN = 'house-only-2.myshopify.com';
const API_VERSION = '2026-04';
const PROD_BASE = 'https://houseonly-worker.emontagut.workers.dev';
const APPLY = process.argv.includes('--apply');
const DISCOGS = process.argv.includes('--discogs');
const rutaDatos = process.argv.slice(2).find(a => !a.startsWith('--'))
  || join(dirname(fileURLToPath(import.meta.url)), 'data', 'inchbyinch-7562.json');
const DATOS = JSON.parse(readFileSync(rutaDatos, 'utf8'));

// Misma regla que stock-csv y stock-add en el worker (src/lib/stock-add.ts). Se
// mira antes de empezar, tambien en dry-run: si no, el audio y las fichas se
// suben y el libro de stock devuelve 400 al final. La barra de la factura va
// como guion: INVOICE-7562/2026 → INVOICE-7562-2026.
if (!/^[A-Z0-9][A-Z0-9._-]{2,40}$/.test(DATOS.invoice || '')) {
  console.error(`ERROR: numero de factura no valido para el libro de stock: "${DATOS.invoice}". Usa guion en lugar de barra (INVOICE-NNNN-AAAA).`);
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
  `audio/${safeKey(sku)}/${String(i + 1).padStart(2, '0')}-${safeKey(nombre.normalize('NFD').replace(/[̀-ͯ]/g, '')) || 'track'}.mp3`;

/** Prosa del distribuidor sin el <ol> provisional ni un <script id="tracks"> anterior. */
export function soloProsa(html) {
  let h = String(html || '').replace(/<script[^>]*id="tracks"[^>]*>[\s\S]*?<\/script>/gi, '');
  const i = h.indexOf('<p><strong>Tracklist</strong></p>');
  if (i >= 0) h = h.slice(0, i);
  return h.trim();
}
export const scriptDePistas = (pistas) =>
  `<script type="application/json" id="tracks">${JSON.stringify(pistas.map(p => ({ name: p.name, d: '', url: p.url }))).replace(/<\//g, '<\\/')}</script>`;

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
  const r = await fetch(`https://${SHOPIFY_DOMAIN}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  if (!r.ok) throw new Error(`GraphQL ${r.status}: ${await r.text()}`);
  const d = await r.json();
  if (d.errors) throw new Error(`GraphQL: ${JSON.stringify(d.errors)}`);
  return d.data;
}
async function worker(action, body) {
  const r = await fetch(`${PROD_BASE}/?action=${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${BS}` },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, d };
}

(async () => {
  const total = DATOS.releases.reduce((n, r) => n + r.tracks.length, 0);
  console.log(`\n=== Inch By Inch · ${DATOS.invoice} · ${DATOS.releases.length} discos, ${total} pistas ===`);
  console.log(APPLY ? 'MODO: APPLY\n' : 'MODO: DRY RUN (añade --apply para escribir)\n');
  const token = await mintToken();
  const fallos = [];

  // 1 + 2. Audio a R2 y ficha
  for (const rel of DATOS.releases) {
    const data = await gql(token, `query($id: ID!) { product(id: $id) { id title vendor status tags descriptionHtml variants(first: 1) { nodes { id sku price } } } }`, { id: rel.product });
    const p = data.product;
    if (!p) { fallos.push(`${rel.sku}: producto no encontrado`); console.log(`✗ ${rel.sku} — no existe ${rel.product}`); continue; }
    if ((p.variants.nodes[0]?.sku || '') !== rel.sku) { fallos.push(`${rel.sku}: el SKU del producto no coincide`); console.log(`✗ ${rel.sku} — el producto lleva SKU "${p.variants.nodes[0]?.sku}"`); continue; }
    rel._p = p;
    const pistas = [];
    for (let i = 0; i < rel.tracks.length; i++) {
      const t = rel.tracks[i];
      const key = claveAudio(rel.sku, i, t.name);
      if (!APPLY) { pistas.push({ name: t.name, url: `(R2)/${key}` }); continue; }
      let res = await worker('mirror-audio', { url: DATOS.base + t.src, key });
      if (!res.ok && (res.status >= 500 || res.status === 429)) { await sleep(1500); res = await worker('mirror-audio', { url: DATOS.base + t.src, key }); }
      if (res.ok && res.d.url) pistas.push({ name: t.name, url: res.d.url });
      else fallos.push(`${rel.sku} · ${t.name}: mirror-audio ${res.status} ${res.d.error || ''}`);
      await sleep(150);
    }
    const html = soloProsa(p.descriptionHtml) + (pistas.length ? scriptDePistas(pistas) : '');
    if (!APPLY) { console.log(`· ${rel.sku.padEnd(13)} ${String(rel.tracks.length).padStart(2)} pistas → audio/${safeKey(rel.sku)}/ · ficha: prosa ${soloProsa(p.descriptionHtml).length} car. + reproductor`); continue; }
    if (!pistas.length) { console.log(`✗ ${rel.sku} — ninguna pista espejada, la ficha no se toca`); continue; }
    const u = await gql(token, `mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id } userErrors { field message } } }`, { product: { id: p.id, descriptionHtml: html } });
    const errs = u.productUpdate.userErrors;
    if (errs.length) fallos.push(`${rel.sku}: productUpdate ${JSON.stringify(errs)}`);
    console.log(`${errs.length ? '✗' : '✓'} ${rel.sku.padEnd(13)} ${pistas.length}/${rel.tracks.length} pistas en R2, ficha actualizada`);
  }

  // 3. Libro de stock: la factura ya dio cantidad a los productos nuevos
  const items = DATOS.releases.map(r => ({ sku: r.sku, delta: r.qty }));
  if (APPLY) {
    const r = await worker('stock-csv', { invoice: DATOS.invoice, source: DATOS.source, items });
    console.log(`\nLibro de stock (${items.length} SKU): ${r.ok ? 'anotado' : `ERROR ${r.status} ${r.d.error || ''}`}`);
    if (!r.ok) fallos.push(`stock-csv ${r.status}`);
  } else console.log(`\nLibro de stock: anotaría ${items.length} SKU de ${DATOS.invoice}`);

  // 4. Llegada de lo que ya estaba en la tienda
  if (DATOS.ya_en_tienda?.length) {
    const r = await worker('stock-add', { invoice: DATOS.invoice, source: DATOS.source, dry: !APPLY, items: DATOS.ya_en_tienda });
    console.log(`Add stock (${DATOS.ya_en_tienda.map(i => `${i.sku} +${i.delta}`).join(', ')}): ${r.ok ? JSON.stringify(r.d.resultados || r.d) : `ERROR ${r.status} ${r.d.error || ''}`}`);
    if (!r.ok) fallos.push(`stock-add ${r.status}`);
  }

  // 5. Cola de revision de Discogs
  if (DISCOGS) {
    console.log('\nDiscogs — reenvío al webhook products/create (&sync=1):');
    for (const rel of DATOS.releases) {
      const p = rel._p; if (!p) continue;
      const v = p.variants.nodes[0];
      const raw = JSON.stringify({ id: p.id, title: p.title, vendor: p.vendor, tags: p.tags.join(', '), variants: [{ id: v.id, sku: v.sku, price: String(v.price), barcode: '' }] });
      if (!APPLY) { console.log(`· ${rel.sku} se reenviaría`); continue; }
      const hmac = createHmac('sha256', CS).update(raw, 'utf8').digest('base64');
      const r = await fetch(`${PROD_BASE}/?action=webhook-shopify-product&sync=1`, {
        method: 'POST', body: raw,
        headers: { 'Content-Type': 'application/json', 'X-Shopify-Hmac-SHA256': hmac, 'X-Shopify-Topic': 'products/create' },
      });
      const d = await r.json().catch(() => ({}));
      console.log(`  ${rel.sku.padEnd(13)} ${d.queued ? 'en cola' : (d.reason || `http ${r.status}`)}`);
      if (d.reason === 'no recognized source tag') fallos.push(`${rel.sku}: el worker desplegado aun no acepta source:inchbyinch`);
      await sleep(250);
    }
  }

  console.log(fallos.length ? `\n${fallos.length} FALLO(S):\n  ${fallos.join('\n  ')}` : '\nSin fallos.');
  process.exit(fallos.length ? 1 : 0);
})();
