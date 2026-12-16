// npm test  (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  esUE, paisDeUrl, paisDeTraza, conContexto, notaDelCarrito, PAISES_UE,
  PAIS_KEY, PAIS_OTRO, paisGuardado, guardaPais, nombreDePais, opcionesDePais, urlSinPais, notaDelSelector, jsonLdConPrecio,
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

test('conContexto: fuera de la UE la consulta no cambia', () => {
  const q = '{ products(first: 1) { edges { node { id } } } }';
  for (const p of ['US', 'GB', 'MX', '', undefined]) assert.equal(conContexto(q, p), q);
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

test('selector: 27 de la UE, los de fuera y "Other country"; el actual siempre sale', () => {
  const o = opcionesDePais('ES');
  assert.equal(o.ue.length, 27);
  assert.ok(o.ue.some(p => p.codigo === 'ES' && p.nombre === 'Spain'));
  assert.equal(o.fuera.at(-1).codigo, PAIS_OTRO);
  assert.ok(o.fuera.some(p => p.codigo === 'US'));
  assert.ok(!o.fuera.some(p => p.codigo === 'PE'));
  assert.ok(opcionesDePais('pe').fuera.some(p => p.codigo === 'PE' && p.nombre === 'Peru'));
  // Ningun pais sale en los dos grupos.
  assert.ok(!o.fuera.some(p => esUE(p.codigo)));
  assert.equal(nombreDePais(PAIS_OTRO), 'Other country');
  assert.equal(esUE(PAIS_OTRO), false);
});

test('selector: al elegir pais se quita ?country= de la URL y se conserva el resto', () => {
  assert.equal(urlSinPais('https://houseonly.store/products/x/?country=ES'), '/products/x/');
  assert.equal(urlSinPais('https://houseonly.store/products/x/?utm=a&country=ES#t'), '/products/x/?utm=a#t');
  assert.equal(urlSinPais('https://houseonly.store/'), '/');
});

test('selector: la nota dice si el precio lleva IVA', () => {
  assert.equal(notaDelSelector('DE'), 'Prices include VAT');
  assert.equal(notaDelSelector('US'), 'Prices without VAT');
  assert.equal(notaDelSelector(PAIS_OTRO), 'Prices without VAT');
});

test('JSON-LD: el precio de la ficha montada es el que ve el visitante', () => {
  const ld = JSON.stringify({ '@type': 'Product', sku: 'X', offers: { '@type': 'Offer', price: '16.99', priceCurrency: 'EUR' } });
  const nuevo = JSON.parse(jsonLdConPrecio(ld, 13.99, 'X'));
  assert.equal(nuevo.offers.price, '13.99');
  assert.equal(nuevo.offers.priceCurrency, 'EUR');
  assert.equal(nuevo.sku, 'X');
  // Mismo precio, otro tipo o precio invalido: no se toca.
  assert.equal(jsonLdConPrecio(ld, '16.99', 'X'), null);
  assert.equal(jsonLdConPrecio(JSON.stringify({ '@type': 'Organization' }), 13.99), null);
  assert.equal(jsonLdConPrecio(ld, 0, 'X'), null);
  assert.equal(jsonLdConPrecio('no es json', 13.99), null);
  // El JSON-LD es de otro disco (se paso de ficha sin recargar).
  assert.equal(jsonLdConPrecio(ld, 13.99, 'Y'), null);
  assert.equal(jsonLdConPrecio(ld, 13.99), null);
});
