import test from 'node:test';
import assert from 'node:assert/strict';
import { lineaDeVariante, guardaCarrito, sacaCarrito } from './carrito.mjs';

const almacen = () => { const o = {}; return { getItem: k => o[k] ?? null, setItem: (k, v) => { o[k] = v; }, removeItem: k => { delete o[k]; } }; };

test('una variante lleva su precio y su moneda; sin variante, el registro tal cual', () => {
  const rec = { id: 'p', title: 'T', catalog: 'C', price: 16, currency: 'USD' };
  assert.equal(lineaDeVariante(rec, null), rec);
  const l = lineaDeVariante(rec, { id: 'v2', option: 'Coloured', price: 2500, currency: 'JPY', stock: 1, sku: '' });
  assert.deepEqual([l.id, l.shopifyVariantId, l.title, l.price, l.currency, l.catalog], ['p::v2', 'v2', 'T (Coloured)', 2500, 'JPY', 'C']);
});

test('el carrito cruza un cambio de pais una sola vez y sin precios', () => {
  const a = almacen();
  guardaCarrito(a, [{ handle: 'h', shopifyVariantId: 'v', qty: 2, price: 16.99 }, { title: 'sin handle', qty: 1 }]);
  assert.deepEqual(sacaCarrito(a), [{ handle: 'h', variantId: 'v', qty: 2 }]);
  assert.deepEqual(sacaCarrito(a), []);
  const roto = { getItem() { throw new Error('x'); }, setItem() { throw new Error('x'); } };
  guardaCarrito(roto, [{ handle: 'h', shopifyVariantId: 'v', qty: 1 }]);
  assert.deepEqual(sacaCarrito(roto), []);
});
