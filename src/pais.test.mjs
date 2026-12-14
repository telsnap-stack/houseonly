// npm test  (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { esUE, paisDeUrl, paisDeTraza, conContexto, notaDelCarrito, PAISES_UE } from './pais.mjs';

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
