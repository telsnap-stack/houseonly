import test from 'node:test';
import assert from 'node:assert/strict';
import { formatoPrecio, importeLd } from './precio.mjs';

const f = (...a) => formatoPrecio(...a).replace(/ /g, ' ');

test('cada moneda con su simbolo y sus decimales', () => {
  assert.equal(f(16.99, 'EUR', 'ES'), '€16.99');
  assert.equal(f(12, 'GBP', 'GB'), '£12.00');
  assert.equal(f(304, 'MXN', 'MX'), 'MX$304.00');
  assert.equal(f(2500, 'JPY', 'JP'), '¥2,500');
  assert.equal(f(14, 'CHF', 'CH'), 'CHF 14.00');
  assert.equal(f(13000, 'CLP', 'CL'), 'CLP 13,000');
});

test('el dolar de EE. UU. solo va a secas alli', () => {
  assert.equal(f(16, 'USD', 'US'), '$16.00');
  for (const p of ['MX', 'CA', 'JP', 'FI', '']) assert.equal(f(16, 'USD', p), 'US$16.00');
});

test('sin importe no se pinta nada; sin moneda, euros', () => {
  for (const v of [undefined, null, '', 'x', NaN]) assert.equal(f(v, 'EUR'), '');
  assert.equal(f('14.99'), '€14.99');
  assert.equal(f(5, 'NOPE'), 'NOPE 5.00');
});

test('importe del JSON-LD', () => {
  assert.equal(importeLd(16, 'USD'), '16.00');
  assert.equal(importeLd(2500, 'JPY'), '2500');
});
