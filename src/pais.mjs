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
//   2. El pais que el visitante eligio en el selector "Ship to" del pie y del
//      carrito (localStorage, `PAIS_KEY`). Es lo que hacen las tiendas grandes
//      (Deejay.de "Shop for", HHV "Versand nach"): el pais detectado es solo
//      el valor por defecto de un selector que el cliente ve y puede cambiar.
//   3. `/cdn-cgi/trace` de Cloudflare (`loc=XX`), que existe en cualquier
//      dominio servido por Cloudflare, sin pasar por el worker.
//   4. Si nada responde: España. Ante la duda se enseña el precio mas alto que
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

// ── Selector "Ship to" ─────────────────────────────────────────

/** Donde se guarda el pais elegido en el selector. */
export const PAIS_KEY = 'ho_ship_to';
/** "Otro pais" del selector: no es de la UE, asi que lleva el precio base. */
export const PAIS_OTRO = 'ZZ';

/** Destinos de fuera de la UE que salen en el selector (el resto: "Other country"). */
export const PAISES_FUERA = [
  'US', 'GB', 'CH', 'NO', 'CA', 'MX', 'JP', 'AU', 'NZ', 'KR', 'SG', 'HK', 'TW', 'IL',
  'AE', 'ZA', 'BR', 'AR', 'CL', 'CO', 'TR', 'IS', 'UA', 'RS', 'IN', 'TH',
];

/** El pais guardado por el selector; '' si no hay o el almacen no responde. */
export function paisGuardado(almacen) {
  try {
    return limpia(almacen?.getItem(PAIS_KEY));
  } catch {
    return '';
  }
}

export function guardaPais(almacen, pais) {
  try {
    const c = limpia(pais);
    if (c) almacen?.setItem(PAIS_KEY, c);
    return !!c;
  } catch {
    return false;
  }
}

/** Nombre en ingles de un codigo ('DE' -> 'Germany'); el codigo si no se sabe. */
export function nombreDePais(codigo) {
  const c = limpia(codigo);
  if (c === PAIS_OTRO) return 'Other country';
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(c) || c;
  } catch {
    return c;
  }
}

/**
 * Las opciones del selector, en dos grupos y por orden alfabetico. El pais
 * actual siempre sale, aunque no este en la lista corta de fuera de la UE.
 */
export function opcionesDePais(actual) {
  const a = limpia(actual);
  const porNombre = (x, y) => x.nombre.localeCompare(y.nombre, 'en');
  const de = (c) => ({ codigo: c, nombre: nombreDePais(c) });
  const fuera = new Set(PAISES_FUERA);
  if (a && a !== PAIS_OTRO && !esUE(a)) fuera.add(a);
  return {
    ue: [...PAISES_UE].map(de).sort(porNombre),
    fuera: [...[...fuera].map(de).sort(porNombre), de(PAIS_OTRO)],
  };
}

/** La URL sin `?country=`: al elegir pais en el selector manda el selector. */
export function urlSinPais(href) {
  try {
    const u = new URL(href);
    u.searchParams.delete(PARAM_PAIS);
    return u.pathname + u.search + u.hash;
  } catch {
    return String(href || '');
  }
}

/** Lo que se lee junto al selector. */
export function notaDelSelector(pais) {
  return esUE(pais) ? 'Prices include VAT' : 'Prices without VAT';
}

/**
 * El precio del JSON-LD de una ficha, puesto al que ve el visitante. El HTML
 * servido lleva el precio de la UE (el del feed de Google, cuyos enlaces traen
 * `?country=ES`); a un visitante de fuera la app le pinta el precio base, y el
 * JSON-LD de la pagina ya montada no debe decir otro. Solo si el JSON-LD es del
 * disco abierto (`sku`): al pasar de una ficha a otra sin recargar, el de la
 * pagina sigue siendo el de la primera. Devuelve el JSON nuevo, o null si no hay
 * nada que cambiar.
 */
export function jsonLdConPrecio(texto, precio, sku) {
  const n = Number(precio);
  if (!(n > 0)) return null;
  try {
    const json = JSON.parse(texto || '{}');
    if (json?.['@type'] !== 'Product' || !json.offers || Array.isArray(json.offers)) return null;
    if (String(json.sku || '').trim() !== String(sku || '').trim()) return null;
    const nuevo = n.toFixed(2);
    if (json.offers.price === nuevo) return null;
    json.offers.price = nuevo;
    return JSON.stringify(json);
  } catch {
    return null;
  }
}
