// Pais del visitante y precio que le toca.
//
// Shopify guarda un precio base (sin IVA) y el mercado "European Union" lleva
// los suyos: con el IVA español dentro (microempresa UE: 21 % para los 27).
// La Storefront API devuelve el precio de un mercado solo si la consulta lleva
// `@inContext(country: XX)`; sin la directiva devuelve el precio base.
//
//   - Visitante de la UE  -> @inContext(country: <su pais>): precio con IVA.
//   - Resto del mundo     -> sin directiva: el precio base en euros, como
//     siempre. No se pide su mercado porque esos mercados van en USD/GBP y toda
//     la tienda pinta "€".
//
// De donde sale el pais, por orden:
//   1. `?country=XX` en la URL. Es lo que llevan los enlaces del feed de Google
//     (`?country=ES`): Googlebot rastrea desde EE. UU. y, sin esto, veria el
//     precio base en una ficha cuyo feed anuncia el precio con IVA.
//   2. `/cdn-cgi/trace` de Cloudflare (`loc=XX`), que existe en cualquier
//      dominio servido por Cloudflare, sin pasar por el worker.
//   3. Si nada responde: España. Ante la duda se enseña el precio mas alto que
//      alguien puede pagar, nunca uno mas bajo que el del checkout.

export const PAISES_UE = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DE', 'DK', 'EE', 'FI', 'FR', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'SE', 'ES',
]);

export const PAIS_POR_DEFECTO = 'ES';
/** El parametro de los enlaces del feed de Google. */
export const PARAM_PAIS = 'country';

const limpia = (c) => {
  const s = String(c || '').trim().toUpperCase();
  return /^[A-Z]{2}$/.test(s) ? s : '';
};

export const esUE = (pais) => PAISES_UE.has(limpia(pais));

/** `?country=es` -> 'ES'; '' si no viene o no es un codigo de dos letras. */
export function paisDeUrl(search) {
  try {
    return limpia(new URLSearchParams(search || '').get(PARAM_PAIS));
  } catch {
    return '';
  }
}

/** El cuerpo de /cdn-cgi/trace ("…\nloc=ES\n…") -> 'ES'; '' si no trae loc. */
export function paisDeTraza(texto) {
  const m = /^loc=([A-Za-z]{2})\s*$/m.exec(String(texto || ''));
  // Cloudflare usa XX (desconocido) y T1 (Tor): no son paises.
  const c = m ? limpia(m[1]) : '';
  return c === 'XX' ? '' : c;
}

/**
 * Añade `@inContext(country: XX)` a una operacion de la Storefront API si el
 * pais es de la UE; si no, la devuelve igual. Admite las tres formas que usa
 * la tienda: `{ … }`, `query(...) { … }` / `query Nombre(...) { … }` y
 * `mutation …`. No toca una consulta que ya lleve la directiva.
 */
export function conContexto(query, pais) {
  const c = limpia(pais);
  const q = String(query || '');
  if (!esUE(c) || /@inContext\s*\(/.test(q)) return q;
  const directiva = `@inContext(country: ${c})`;
  const inicio = q.match(/^\s*/)[0].length;
  const resto = q.slice(inicio);
  // Anonima: "{ products… }" -> "query @inContext(...) { products… }"
  if (resto.startsWith('{')) return `${q.slice(0, inicio)}query ${directiva} ${resto}`;
  // Con palabra clave: la directiva va justo antes de la primera llave de
  // seleccion, que es la primera "{" fuera de los parentesis de las variables.
  if (!/^(query|mutation)\b/.test(resto)) return q;
  let hondo = 0;
  for (let i = 0; i < resto.length; i++) {
    const ch = resto[i];
    if (ch === '(') hondo++;
    else if (ch === ')') hondo--;
    else if (ch === '{' && hondo === 0) {
      return `${q.slice(0, inicio)}${resto.slice(0, i)}${directiva} ${resto.slice(i)}`;
    }
  }
  return q;
}

/** La linea bajo el total del carrito. */
export function notaDelCarrito(pais) {
  return esUE(pais)
    ? 'Includes VAT. Shipping is shown at checkout before you pay.'
    : 'Excludes shipping, shown at checkout before you pay. No VAT is charged on orders shipped outside the EU.';
}
