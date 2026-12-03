/**
 * El mismo disco anunciado por dos distribuidores con el catno escrito distinto
 * (2026-12-03: Rubadub "MO50" con O y W&S "M050" con cero; Rubadub "WAIWO" y
 * W&S "WAIWO1"). Las reglas de catno de preorder-rechazos.mjs (buscaEnTienda)
 * no los igualan, asi que entraban dos fichas del mismo disco.
 *
 * Aqui se mira tambien titulo y artista. Es duplicado si coinciden LAS TRES:
 *   - mismo titulo (solo letras y numeros, sin acentos ni entidades HTML),
 *   - mismo artista ("Various", "Various Artists" y "V/A" son el mismo),
 *   - catno casi igual: lo mismo tras igualar O/0 e I/L/1, o a un caracter de
 *     distancia (uno de mas, uno de menos o uno cambiado).
 * Las tres a la vez para no confundir partes de una serie (mismo artista y
 * catno vecino, pero otro titulo) ni dos discos que se llamen igual.
 *
 * Prioridad entre distribuidores (Eduardo, 2026-12-03): Word & Sound manda
 * siempre sobre Rubadub. Sin dependencias: lo usa el tab Pre-order (App.jsx).
 */

const ENTIDADES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const sinEntidades = s => String(s || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTIDADES[n.toLowerCase()] ?? m);
const plano = s => sinEntidades(s).normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '');

export const claveTitulo = plano;
export const claveArtista = s => {
  const k = plano(s);
  return ['various', 'variousartists', 'va', 'variousartist'].includes(k) ? 'va' : k;
};

const claveCatno = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, '');
const sinConfundibles = k => k.replace(/O/g, '0').replace(/[IL]/g, '1');

/** Distancia de edicion <= 1 (un caracter de mas, de menos o cambiado). */
function aUnCaracter(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  const [largo, corto] = a.length > b.length ? [a, b] : [b, a];
  return largo.slice(i + 1) === corto.slice(i);
}

export function catnoCasiIgual(a, b) {
  const x = sinConfundibles(claveCatno(a)), y = sinConfundibles(claveCatno(b));
  if (!x || !y) return false;
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 4 && aUnCaracter(x, y);
}

export function esMismoDisco(a, b) {
  const t = claveTitulo(a?.title);
  if (!t || t !== claveTitulo(b?.title)) return false;
  const ar = claveArtista(a?.artist);
  if (!ar || ar !== claveArtista(b?.artist)) return false;
  return catnoCasiIgual(a?.catno, b?.catno);
}

/** Menor = manda. W&S siempre por delante de Rubadub; el resto, empatados. */
const PRIORIDAD = { ws: 0, rd: 2 };
export const prioridad = source => PRIORIDAD[String(source || '').toLowerCase()] ?? 1;

/** fichas de la tienda: [{ sku, handle, title, artist, source }] → indice por titulo. */
export function indiceFichas(fichas) {
  const porTitulo = new Map();
  for (const f of fichas || []) {
    const t = claveTitulo(f.title);
    if (!t) continue;
    if (!porTitulo.has(t)) porTitulo.set(t, []);
    porTitulo.get(t).push({ ...f, catno: f.catno || f.sku || f.handle });
  }
  return porTitulo;
}

/** La ficha de la tienda que es el mismo disco que la fila, o null. */
export function buscaDuplicado(indice, fila) {
  const cand = indice?.get(claveTitulo(fila?.title)) || [];
  return cand.find(f => claveCatno(f.catno) !== claveCatno(fila.catno) && esMismoDisco(f, fila)) || null;
}

/**
 * Duplicados dentro del mismo lote (dos distribuidores anuncian el disco a la
 * vez). Devuelve Map claveCatno(perdedor) → fila que manda. Manda la de mayor
 * prioridad; a igualdad, la primera.
 */
export function duplicadosEnLote(filas) {
  const out = new Map();
  const porTitulo = new Map();
  for (const f of filas || []) {
    const t = claveTitulo(f.title);
    if (!t) continue;
    if (!porTitulo.has(t)) porTitulo.set(t, []);
    porTitulo.get(t).push(f);
  }
  for (const grupo of porTitulo.values()) {
    if (grupo.length < 2) continue;
    const orden = [...grupo].sort((a, b) => prioridad(a.source) - prioridad(b.source));
    const mandan = [];
    for (const f of orden) {
      const jefe = mandan.find(m => esMismoDisco(m, f));
      if (jefe) out.set(claveCatno(f.catno), jefe); else mandan.push(f);
    }
  }
  return out;
}
