// El carrito que abre el checkout, en el pais del selector "Ship to".
//
// Sin `countryCode` Shopify elige el pais por la IP: con "Ship to: United
// States" desde España el checkout abria en Croacia con precio de la UE
// (2026-12-16). Lo usan los dos caminos: el invitado (src/App.jsx) y el cliente
// con sesion (?action=create-checkout).
//
// No todo codigo vale. "Other country" (ZZ) no es un pais, y donde no se vende
// Shopify acepta el carrito pero lo deja a 0 y el checkout dice "Out of stock".
// Un codigo que su lista no conoce tumba la peticion entera. En esos casos el
// carrito se crea sin pais, como antes: nadie se queda sin checkout.

export const CART_CREATE = `mutation cartCreate($input: CartInput!) {
  cartCreate(input: $input) {
    cart { checkoutUrl cost { totalAmount { amount } } }
    userErrors { field message }
  }
}`;

/** 'us' -> 'US'; '' si no es un pais que se pueda mandar a Shopify. @param {any} pais */
export function paisDeCarrito(pais) {
  const c = String(pais || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'ZZ' && c !== 'XX' ? c : '';
}

/**
 * @param {(query: string, variables: object) => Promise<any>} pide
 *   hace la peticion y devuelve el `data` de Shopify; lanza si viene con errores
 * @param {object} input CartInput sin pais
 * @param {any} pais el del selector
 * @returns {Promise<{ checkoutUrl: string, error: string }>}
 */
export async function creaCarrito(pide, input, pais) {
  const crea = async (/** @type {any} */ i) => {
    const r = (await pide(CART_CREATE, { input: i }))?.cartCreate;
    return {
      checkoutUrl: r?.cart?.checkoutUrl || '',
      error: (r?.userErrors || []).map((/** @type {any} */ e) => e.message).join(', '),
      total: Number(r?.cart?.cost?.totalAmount?.amount) || 0,
    };
  };
  const countryCode = paisDeCarrito(pais);
  if (countryCode) {
    const con = await crea({ ...input, buyerIdentity: { .../** @type {any} */ (input).buyerIdentity, countryCode } }).catch(() => null);
    if (con?.checkoutUrl && !con.error && con.total > 0) return { checkoutUrl: con.checkoutUrl, error: '' };
  }
  const { checkoutUrl, error } = await crea(input);
  return { checkoutUrl, error };
}
