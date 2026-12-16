import test from 'node:test';
import assert from 'node:assert/strict';
import { creaCarrito, paisDeCarrito } from '../houseonly-worker/houseonly-worker/src/lib/carrito.mjs';

const ok = (url, amount = '16.0') => ({ cartCreate: { cart: { checkoutUrl: url, cost: { totalAmount: { amount } } }, userErrors: [] } });
// Un Shopify de mentira: `segun(pais)` decide la respuesta de cada peticion.
const tienda = (segun) => {
  const inputs = [];
  return { inputs, pide: async (_q, { input }) => { inputs.push(input); return segun(input.buyerIdentity?.countryCode); } };
};
const lines = [{ merchandiseId: 'v', quantity: 1 }];

test('el carrito lleva el pais, de la UE o no', async () => {
  for (const c of ['ES', 'US', 'gb', 'MX']) {
    const t = tienda(() => ok('u'));
    assert.deepEqual(await creaCarrito(t.pide, { lines }, c), { checkoutUrl: 'u', error: '' });
    assert.deepEqual(t.inputs, [{ lines, buyerIdentity: { countryCode: c.toUpperCase() } }]);
  }
});

test('"Other country" y lo que no es un pais: sin pais, a la primera', async () => {
  for (const c of ['ZZ', 'XX', '', null, 'T1', { a: 1 }]) {
    assert.equal(paisDeCarrito(c), '');
    const t = tienda(() => ok('u'));
    await creaCarrito(t.pide, { lines }, c);
    assert.deepEqual(t.inputs, [{ lines }]);
  }
});

test('pais que Shopify no admite: se repite sin pais', async () => {
  const casos = [
    () => ok('a-cero', '0.0'),                                                      // Cuba: no se vende
    () => { throw new Error('invalid value for buyerIdentity.countryCode'); },      // AQ: no esta en su lista
    () => undefined,                                                                // el worker no lanza: sin data
    () => ({ cartCreate: { cart: null, userErrors: [{ message: 'no' }] } }),
  ];
  for (const malo of casos) {
    const t = tienda(c => (c ? malo() : ok('sin-pais')));
    assert.deepEqual(await creaCarrito(t.pide, { lines }, 'CU'), { checkoutUrl: 'sin-pais', error: '' });
    assert.equal(t.inputs.length, 2);
  }
});

test('con sesion, el pais se suma al token y el reintento no lo pierde', async () => {
  const t = tienda(c => ok('u', c ? '0.0' : '16.0'));
  await creaCarrito(t.pide, { lines, buyerIdentity: { customerAccessToken: 'tok' } }, 'CU');
  assert.deepEqual(t.inputs.map(i => i.buyerIdentity), [{ customerAccessToken: 'tok', countryCode: 'CU' }, { customerAccessToken: 'tok' }]);
});

test('un error de verdad llega a quien compra', async () => {
  const t = tienda(() => ({ cartCreate: { cart: null, userErrors: [{ message: 'sold out' }] } }));
  assert.deepEqual(await creaCarrito(t.pide, { lines }, 'ES'), { checkoutUrl: '', error: 'sold out' });
});
