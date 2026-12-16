// npm test  (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  esUE, paisDeUrl, paisDeTraza, conContexto, notaDelCarrito, PAISES_UE,
  PAIS_KEY, paisGuardado, guardaPais, opcionesDePais, urlSinPais, notaDelSelector, jsonLdConPrecio,
  PAISES_SHOPIFY, paisesDeShopify, guardaPaises, resuelvePais, seVendeEn,
} from './pais.mjs';

test('la UE son 27 paises, con España y sin Reino Unido, Suiza ni Noruega', () => {
  assert.equal(PAISES_UE.size, 27);
  assert.ok(esUE('ES') && esUE('de') && esUE(' fr '));
  for (const fuera of ['GB', 'CH', 'NO', 'US', 'MX', '', null, 'ESP']) assert.equal(esUE(fuera), false, String(fuera));
});

test('paisDeUrl lee ?country= y descarta lo que no es un codigo', () => {
  assert.equal(paisDeUrl('?country=ES'), 'ES');
  assert.equal(paisDeUrl('?utm_source=google&country=de'), 'DE');
  assert.equal(paisDeUrl('?country=Spain'), '');
  assert.equal(paisDeUrl('?c=ES'), '');
  assert.equal(paisDeUrl(''), '');
});

test('paisDeTraza saca loc= del trace de Cloudflare', () => {
  const traza = 'fl=123\nh=houseonly.store\nip=1.2.3.4\nts=1\nvisit_scheme=https\nuag=x\ncolo=MAD\nloc=ES\ntls=TLSv1.3\n';
  assert.equal(paisDeTraza(traza), 'ES');
  assert.equal(paisDeTraza('colo=DFW\nloc=MX\n'), 'MX');
  assert.equal(paisDeTraza('colo=DFW\nloc=XX\n'), '');
  assert.equal(paisDeTraza('<html>404</html>'), '');
  assert.equal(paisDeTraza('colo=loc=ES'), '');
});

test('conContexto: consulta anonima', () => {
  assert.equal(
    conContexto('{ products(first: 1) { edges { node { id } } } }', 'ES'),
    'query @inContext(country: ES) { products(first: 1) { edges { node { id } } } }',
  );
  // Conserva el espacio inicial de las plantillas multilinea.
  assert.equal(conContexto('\n  { shop { name } }', 'fr'), '\n  query @inContext(country: FR) { shop { name } }');
});

test('conContexto: query y mutation con variables', () => {
  assert.equal(
    conContexto('query($a: ID!, $b: ID!) { a: node(id: $a) { id } }', 'DE'),
    'query($a: ID!, $b: ID!) @inContext(country: DE) { a: node(id: $a) { id } }',
  );
  assert.equal(
    conContexto('mutation cartCreate($input: CartInput!) {\n cartCreate(input: $input) { cart { checkoutUrl } } }', 'IT'),
    'mutation cartCreate($input: CartInput!) @inContext(country: IT) {\n cartCreate(input: $input) { cart { checkoutUrl } } }',
  );
  // Un valor por defecto con llaves dentro de los parentesis no confunde.
  assert.equal(
    conContexto('query Q($f: F = {a: 1}) { x }', 'ES'),
    'query Q($f: F = {a: 1}) @inContext(country: ES) { x }',
  );
});

test('conContexto: fuera de la UE tambien lleva el pais; sin pais no cambia', () => {
  const q = '{ products(first: 1) { edges { node { id } } } }';
  for (const p of ['US', 'GB', 'MX']) assert.equal(conContexto(q, p), `query @inContext(country: ${p}) ${q}`);
  for (const p of ['', undefined, 'Spain']) assert.equal(conContexto(q, p), q);
});

test('conContexto: no duplica la directiva ni toca lo que no entiende', () => {
  const ya = 'query @inContext(country: ES) { shop { name } }';
  assert.equal(conContexto(ya, 'FR'), ya);
  assert.equal(conContexto('fragment F on Product { id }', 'ES'), 'fragment F on Product { id }');
});

test('notaDelCarrito dice con IVA en la UE y sin IVA fuera', () => {
  assert.match(notaDelCarrito('ES'), /^Includes VAT/);
  assert.match(notaDelCarrito('US'), /No VAT/);
});

const almacen = (o = {}) => ({ getItem: (k) => (k in o ? o[k] : null), setItem: (k, v) => { o[k] = String(v); } });

test('selector: el pais elegido se guarda y se lee limpio', () => {
  const a = almacen();
  assert.equal(paisGuardado(a), '');
  assert.equal(guardaPais(a, 'us'), true);
  assert.equal(paisGuardado(a), 'US');
  assert.equal(guardaPais(a, 'Spain'), false);
  assert.equal(paisGuardado(almacen({ [PAIS_KEY]: 'nope' })), '');
  // Modo privado: el almacen lanza y no se rompe nada.
  const roto = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  assert.equal(paisGuardado(roto), '');
  assert.equal(guardaPais(roto, 'ES'), false);
  assert.equal(paisGuardado(null), '');
});

test('selector: los paises de Shopify en dos grupos, sin "Other country"', () => {
  const o = opcionesDePais(PAISES_SHOPIFY);
  assert.equal(PAISES_SHOPIFY.length, 235);
  assert.equal(o.ue.length, 27);
  assert.equal(o.ue.length + o.fuera.length, 235);
  assert.ok(o.ue.some(p => p.codigo === 'ES' && p.nombre === 'Spain'));
  assert.ok(o.fuera.some(p => p.codigo === 'PE' && p.nombre === 'Peru'));
  assert.ok(![...o.ue, ...o.fuera].some(p => ['ZZ', 'CU'].includes(p.codigo)));
  // Si Shopify deja de vender a un pais, deja de salir, tambien en la UE.
  assert.deepEqual(opcionesDePais(['US', 'DE', 'US']), { ue: [{ codigo: 'DE', nombre: 'Germany' }], fuera: [{ codigo: 'US', nombre: 'United States' }] });
});

test('la lista de paises: cache de un dia, y la copia si no hay', () => {
  const a = almacen();
  assert.deepEqual(paisesDeShopify(a), { lista: PAISES_SHOPIFY, fresca: false });
  assert.deepEqual(guardaPaises(a, { localization: { availableCountries: [{ isoCode: 'ES' }, { isoCode: 'US' }] } }, 1000), ['ES', 'US']);
  assert.deepEqual(paisesDeShopify(a, 2000), { lista: ['ES', 'US'], fresca: true });
  assert.deepEqual(paisesDeShopify(a, 1000 + 25 * 3600 * 1000), { lista: ['ES', 'US'], fresca: false });
  // Una respuesta vacia no borra la buena.
  assert.equal(guardaPaises(a, { localization: { availableCountries: [] } }), null);
  assert.equal(guardaPaises(a, null), null);
  assert.deepEqual(paisesDeShopify(a, 2000).lista, ['ES', 'US']);
  assert.equal(paisesDeShopify({ getItem() { throw new Error('x'); } }).lista, PAISES_SHOPIFY);
});

test('resuelvePais: donde no se vende, España y el selector lo dice', () => {
  const r = c => resuelvePais(c, PAISES_SHOPIFY);
  assert.deepEqual(r('mx'), { pais: 'MX', sinVenta: '' });
  assert.deepEqual(r('CU'), { pais: 'ES', sinVenta: 'CU' });
  // Puerto Rico y demas son EE. UU. para Shopify.
  for (const c of ['PR', 'GU', 'VI']) assert.deepEqual(r(c), { pais: 'US', sinVenta: '' });
  // Sin pais: España, sin decir que no se vende.
  for (const c of ['', null, 'XX', 'ZZ', 'T1']) assert.deepEqual(r(c), { pais: 'ES', sinVenta: '' });
  // El "Other country" que alguien tenga guardado ya no cuenta.
  assert.equal(seVendeEn('ZZ', PAISES_SHOPIFY), false);
});

test('selector: al elegir pais se quita ?country= de la URL y se conserva el resto', () => {
  assert.equal(urlSinPais('https://houseonly.store/products/x/?country=ES'), '/products/x/');
  assert.equal(urlSinPais('https://houseonly.store/products/x/?utm=a&country=ES#t'), '/products/x/?utm=a#t');
  assert.equal(urlSinPais('https://houseonly.store/'), '/');
});

test('selector: la nota dice si el precio lleva IVA', () => {
  assert.equal(notaDelSelector('DE'), 'Prices include VAT');
  assert.equal(notaDelSelector('US'), 'Prices without VAT');
});

test('JSON-LD: importe y moneda son los que ve el visitante', () => {
  const ld = JSON.stringify({ '@type': 'Product', sku: 'X', offers: { '@type': 'Offer', price: '16.99', priceCurrency: 'EUR' } });
  const con = (...a) => { const r = jsonLdConPrecio(ld, ...a); return r && JSON.parse(r).offers; };
  assert.deepEqual(con(16, 'USD', 'X'), { '@type': 'Offer', price: '16.00', priceCurrency: 'USD' });
  assert.deepEqual(con(2500, 'JPY', 'X'), { '@type': 'Offer', price: '2500', priceCurrency: 'JPY' });
  // Mismo numero en otra moneda: si cambia.
  assert.equal(con(16.99, 'USD', 'X').priceCurrency, 'USD');
  // Mismo precio y moneda, otro disco, otro tipo o precio invalido: no se toca.
  assert.equal(con('16.99', 'EUR', 'X'), null);
  assert.equal(con(16, 'USD', 'Y'), null);
  assert.equal(con(16, 'USD'), null);
  assert.equal(con(0, 'USD', 'X'), null);
  assert.equal(jsonLdConPrecio(JSON.stringify({ '@type': 'Organization' }), 16, 'USD', 'X'), null);
  assert.equal(jsonLdConPrecio('no es json', 16, 'USD', 'X'), null);
});
