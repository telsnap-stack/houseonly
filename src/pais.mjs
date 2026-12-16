// Pais del visitante y precio que le toca.
//
// Shopify guarda un precio base (sin IVA) y el mercado "European Union" lleva
// los suyos: con el IVA español dentro (microempresa UE: 21 % para los 27).
// La Storefront API devuelve el precio de un mercado solo si la consulta lleva
// `@inContext(country: XX)`; sin la directiva devuelve el precio base.
//
// Toda consulta la lleva, dentro y fuera de la UE: la tienda enseña el importe y
// la moneda que cobra el checkout (src/precio.mjs los escribe).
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
//
// Un pais al que no se vende (Cuba, Bolivia…) no vale en ninguno de los tres
// pasos. Si es el detectado, los precios son los de España —es lo que responde
// Shopify y donde abre el checkout— y el selector lo dice.

import { importeLd } from './precio.mjs';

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
 * Añade `@inContext(country: XX)` a una operacion de la Storefront API. Admite
 * las tres formas que usa la tienda: `{ … }`, `query(...) { … }` /
 * `query Nombre(...) { … }` y `mutation …`. No toca una consulta que ya lleve la
 * directiva. El pais tiene que ser uno de los de Shopify: uno que no conozca
 * tumba la consulta entera (resuelvePais ya lo garantiza).
 */
export function conContexto(query, pais) {
  const c = limpia(pais);
  const q = String(query || '');
  if (!c || /@inContext\s*\(/.test(q)) return q;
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
/** Los paises a los que vende la tienda, segun Shopify (cache de un dia). */
export const PAISES_KEY = 'ho_paises';
const PAISES_TTL = 24 * 60 * 60 * 1000;
export const CONSULTA_PAISES = '{ localization { availableCountries { isoCode } } }';

/**
 * `availableCountries` de Shopify el 2026-12-16. Solo para la primera visita:
 * asi la primera consulta no espera a otra. El selector pide la lista de hoy y
 * la deja en la cache.
 */
export const PAISES_SHOPIFY = (
  'AC AD AE AF AG AI AL AM AO AR AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM ' +
  'BN BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CV CW CX CY CZ ' +
  'DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FO FR GA GB GD GE GF GG GH GL ' +
  'GM GN GP GQ GR GS GT GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IS IT JE JM JO ' +
  'JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME ' +
  'MF MG MK ML MM MN MO MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP ' +
  'NR NU NZ OM PA PE PF PG PH PK PL PM PN PS PT PY QA RE RO RS RU RW SA SB SC SD ' +
  'SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SZ TA TC TD TF TG TH TJ TK TL TM ' +
  'TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VN VU WF WS XK YE YT ZA ZM ' +
  'ZW'
).split(' ');

/** { lista, fresca }: la cache si vale; si no, la copia de arriba. */
export function paisesDeShopify(almacen, ahora = Date.now()) {
  try {
    const c = JSON.parse(almacen?.getItem(PAISES_KEY) || 'null');
    if (Array.isArray(c?.lista) && c.lista.length) return { lista: c.lista, fresca: ahora - c.at < PAISES_TTL };
  } catch { /* cache ilegible o almacen cerrado */ }
  return { lista: PAISES_SHOPIFY, fresca: false };
}

/** Guarda la respuesta de CONSULTA_PAISES y devuelve los codigos; null si no trae paises. */
export function guardaPaises(almacen, data, ahora = Date.now()) {
  const lista = (data?.localization?.availableCountries || []).map(c => limpia(c?.isoCode)).filter(Boolean);
  if (!lista.length) return null;
  try { almacen?.setItem(PAISES_KEY, JSON.stringify({ at: ahora, lista })); } catch { /* modo privado */ }
  return lista;
}

// Territorios con codigo ISO propio que para Shopify son estados de EE. UU.
const COMO_EEUU = new Set(['PR', 'GU', 'VI', 'AS', 'MP', 'FM', 'MH', 'PW']);

export const seVendeEn = (codigo, lista) => lista.includes(limpia(codigo));

/**
 * El pais con el que se piden los precios. Devuelve `{ pais, sinVenta }`:
 * `sinVenta` es el codigo recibido cuando alli no se vende, y entonces `pais`
 * es España.
 */
export function resuelvePais(codigo, lista) {
  const c = limpia(codigo);
  const real = COMO_EEUU.has(c) ? 'US' : c;
  if (seVendeEn(real, lista)) return { pais: real, sinVenta: '' };
  return { pais: PAIS_POR_DEFECTO, sinVenta: /^(XX|ZZ|T1)?$/.test(c) ? '' : c };
}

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
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(c) || c;
  } catch {
    return c;
  }
}

/** Las opciones del selector: los paises de Shopify en dos grupos, por nombre. */
export function opcionesDePais(lista) {
  const de = (c) => ({ codigo: c, nombre: nombreDePais(c) });
  const todos = [...new Set(lista)].map(de).sort((x, y) => x.nombre.localeCompare(y.nombre, 'en'));
  return { ue: todos.filter(p => esUE(p.codigo)), fuera: todos.filter(p => !esUE(p.codigo)) };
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
 * El JSON-LD de una ficha con el importe y la moneda que ve el visitante. El
 * HTML servido lleva el precio de la UE en euros (el del feed de Google, cuyos
 * enlaces traen `?country=ES`); la pagina ya montada no debe decir otro que el
 * que pinta. Solo si el JSON-LD es del disco abierto (`sku`): al pasar de una
 * ficha a otra sin recargar, el de la pagina sigue siendo el de la primera.
 * Devuelve el JSON nuevo, o null si no hay nada que cambiar.
 */
export function jsonLdConPrecio(texto, precio, moneda, sku) {
  if (!(Number(precio) > 0)) return null;
  try {
    const json = JSON.parse(texto || '{}');
    if (json?.['@type'] !== 'Product' || !json.offers || Array.isArray(json.offers)) return null;
    if (String(json.sku || '').trim() !== String(sku || '').trim()) return null;
    const price = importeLd(precio, moneda);
    if (json.offers.price === price && json.offers.priceCurrency === moneda) return null;
    json.offers.price = price;
    json.offers.priceCurrency = moneda;
    return JSON.stringify(json);
  } catch {
    return null;
  }
}
