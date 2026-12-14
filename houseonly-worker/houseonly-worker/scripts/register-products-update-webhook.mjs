#!/usr/bin/env node
/**
 * Suscribe `products/update` al worker (?action=webhook-shopify-product-update),
 * que mantiene el precio fijo de la UE cuando cambia el precio base.
 * Ver src/lib/eu-prices.ts. Ejecutar DESPUES de desplegar el worker con esa ruta
 * (8 fallos seguidos y Shopify borra la suscripcion).
 *
 * includeFields deja el aviso en id + precio de las variantes: Shopify descarta
 * los avisos identicos seguidos, asi que los cambios de stock hacen menos ruido.
 *
 *   node scripts/register-products-update-webhook.mjs             dry: solo lista
 *   node scripts/register-products-update-webhook.mjs --commit    la crea en prod
 *   ... --staging                                                 apunta a staging
 *   ... --delete --commit                                         la quita
 *
 * Credenciales: SHOPIFY_ADMIN_CLIENT_ID / SHOPIFY_ADMIN_CLIENT_SECRET (.dev.vars).
 */
import './lib/dev-vars.mjs';
const SHOP = 'https://house-only-2.myshopify.com/admin';
const COMMIT = process.argv.includes('--commit');
const BORRAR = process.argv.includes('--delete');
const HOST = process.argv.includes('--staging') ? 'houseonly-worker-staging' : 'houseonly-worker';
const URI = `https://${HOST}.emontagut.workers.dev/?action=webhook-shopify-product-update`;
const { SHOPIFY_ADMIN_CLIENT_ID: client_id, SHOPIFY_ADMIN_CLIENT_SECRET: client_secret } = process.env;
if (!client_id || !client_secret) { console.error('Faltan SHOPIFY_ADMIN_CLIENT_ID / SHOPIFY_ADMIN_CLIENT_SECRET'); process.exit(1); }

const rt = await fetch(`${SHOP}/oauth/access_token`, {
  method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id, client_secret }),
});
if (!rt.ok) throw new Error(`token ${rt.status}`);
const { access_token } = await rt.json();

async function gql(query, variables) {
  const r = await fetch(`${SHOP}/api/2026-04/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': access_token },
    body: JSON.stringify({ query, variables }),
  });
  const d = await r.json();
  if (!r.ok || d.errors) throw new Error(JSON.stringify(d.errors || r.status));
  return d.data;
}

const subs = (await gql(`{ webhookSubscriptions(first: 100, topics: [PRODUCTS_UPDATE]) { nodes { id uri includeFields } } }`)).webhookSubscriptions.nodes;
console.log(`products/update suscritos: ${subs.length}`);
for (const s of subs) console.log(`  ${s.id} → ${s.uri} [${s.includeFields.join(', ')}]`);
const ya = subs.find(s => s.uri === URI);

if (BORRAR ? !ya : ya) console.log(BORRAR ? 'No hay nada que quitar.' : 'Ya esta suscrito a este worker.');
else if (!COMMIT) console.log(`[dry] ${BORRAR ? 'quitaria' : 'crearia'} la suscripcion → ${URI}\nAplicar con --commit`);
else {
  const r = BORRAR
    ? (await gql(`mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } } }`, { id: ya.id })).webhookSubscriptionDelete
    : (await gql(`mutation($sub: WebhookSubscriptionInput!) {
        webhookSubscriptionCreate(topic: PRODUCTS_UPDATE, webhookSubscription: $sub) {
          webhookSubscription { id uri includeFields } userErrors { field message }
        } }`, { sub: { uri: URI, format: 'JSON', includeFields: ['id', 'variants.id', 'variants.price'] } })).webhookSubscriptionCreate;
  console.log(JSON.stringify(r, null, 2));
  if (r.userErrors.length) process.exit(1);
}
