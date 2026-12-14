/**
 * Señales de pedido de Triple Vision y DBH para el tab Pre-order (2026-12-03).
 *
 * Hasta hoy el tab solo sabia que algo estaba pedido a TV por el shelf list
 * semanal (TVORD__), y de DBH no sabia nada: sus confirmaciones se excluian del
 * archivo como "recibos". Resultado: SUBARC002 (TV, pedido el 30-11) y RV-05 /
 * RV-07 (DBH, pedido el 20-11) no salian en verde por ningun lado.
 *
 * Tres formatos, medidos contra los correos reales:
 *
 *  1. Confirmacion de pedido de TV ("Telsnap S.L. (House Only) Order #NNN").
 *     Llega al Gmail personal y Eduardo la reenvia: el HTML conserva la tabla
 *     original. Una fila por disco, con el catno en el enlace
 *     distribution.triplevision.nl/release/<CATNO>/ y "Artista - Titulo" en el
 *     title del enlace.
 *
 *  2. Shelf list de TV. Desde noviembre de 2026 se llama "Shelf-list,
 *     Backorders & Missing Titles" y trae DOS tablas: SHELF LIST (catno /
 *     descripcion / pedidos / listos / precio / total) y BACKORDER LIST (catno /
 *     descripcion / cantidad / precio). Los precios llevan "€ " delante, que es
 *     lo que dejaba a cero al parser anterior. El formato viejo (agosto, sin
 *     simbolo, una sola tabla) sigue entrando por el mismo camino.
 *
 *  3. "Your Order has been received" de DBH: tabla de cinco celdas por fila,
 *     "2 x" / catno / artista / titulo / formato. Sin precio: el dealer sale de
 *     la ficha del anuncio (parseDbhEmail), que el tab cruza despues.
 */
import { decodeHtmlEntities } from './distributor-email.mjs';

const texto = (h) => decodeHtmlEntities(String(h || '').replace(/<[^>]+>/g, ' '))
  .replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

/** Las filas de todas las tablas, cada una como lista de celdas en texto. */
function filas(html) {
  const out = [];
  // Las tablas de maquetacion anidan <tr> dentro de <td> (DBH): solo valen las
  // filas hoja, las que no abren otro <tr> antes de cerrarse.
  for (const tr of String(html || '').matchAll(/<tr\b[^>]*>((?:(?!<tr\b)[\s\S])*?)<\/tr>/gi)) {
    const celdas = [...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)];
    if (!celdas.length) continue;
    out.push({ celdas: celdas.map((c) => texto(c[1])), html: tr[1] });
  }
  return out;
}

const euros = (s) => {
  const m = String(s || '').match(/(\d+(?:[.,]\d+)?)/);
  return m ? Number(m[1].replace(',', '.')) : NaN;
};
const entero = (s) => (/^\d+$/.test(String(s || '').trim()) ? parseInt(s, 10) : NaN);
const CATNO = /^[A-Z0-9][A-Za-z0-9._#/-]{2,}$/;

/** "Artista - Titulo" → {artist, title}; sin artista (" - TBC") queda solo el titulo. */
function parteDescripcion(desc) {
  const limpio = String(desc || '').replace(/^\s*[-–]\s*/, '').trim();
  const [artist, ...resto] = limpio.split(/\s+-\s+/);
  return resto.length
    ? { artist: artist.trim(), title: resto.join(' - ').trim() }
    : { artist: '', title: limpio };
}

/** ¿Es una confirmacion de pedido de TV (y no un shelf list)? */
export const esPedidoTv = (html) => /OrderID:\s*\d+/i.test(String(html || ''));

// ── 1. Confirmacion de pedido de Triple Vision ─────────────────
export function parseTvOrder(rawHtml) {
  const html = String(rawHtml || '');
  const order = (html.match(/OrderID:\s*(\d+)/i) || [])[1] || '';
  const items = [];
  for (const f of filas(html)) {
    const a = f.html.match(/<a\b[^>]*href="[^"]*triplevision\.nl\/release\/([^/"]+)\/?"[^>]*>/i);
    if (!a) continue;
    const catno = decodeURIComponent(a[1]).trim();
    // Celdas: formato / titulo (enlace) / "12" - CATNO - Titulo..." / qty / precio / total
    const n = f.celdas.length;
    const qty = entero(f.celdas[n - 3]);
    const precio = euros(f.celdas[n - 2]);
    if (!catno || !Number.isFinite(qty)) continue;
    const title = (a[0].match(/\btitle="([^"]*)"/i) || [])[1];
    const d = parteDescripcion(decodeHtmlEntities(title || f.celdas[1] || ''));
    items.push({
      catno, artist: d.artist, title: d.title || f.celdas[1] || '',
      qty, dealerPrice: Number.isFinite(precio) ? precio : null,
    });
  }
  return { order, items };
}

// ── 2. Shelf list de Triple Vision ─────────────────────────────
// ACUMULATIVO: todo lo reservado hasta la fecha. "Ready" es lo que ya esta en
// su almacen listo para salir; un backorder es pedido y aun no llegado (0).
// El mismo catno puede venir en varias filas (un pedido por fila): se suman.
export function parseTvShelfList(rawHtml) {
  const html = String(rawHtml || '');
  const porCatno = new Map();
  const suma = (catno, desc, qty, ready, precio) => {
    const prev = porCatno.get(catno);
    if (prev) {
      prev.qty += qty; prev.ready += ready;
      if (prev.dealerPrice == null && Number.isFinite(precio)) prev.dealerPrice = precio;
      return;
    }
    porCatno.set(catno, { catno, ...parteDescripcion(desc), qty, ready,
      dealerPrice: Number.isFinite(precio) && precio > 0 ? precio : null });
  };

  for (const { celdas: c } of filas(html)) {
    if (!CATNO.test(c[0] || '')) continue;
    if (c.length >= 6 && Number.isFinite(entero(c[2])) && Number.isFinite(entero(c[3])) && Number.isFinite(euros(c[4]))) {
      suma(c[0], c[1], entero(c[2]), entero(c[3]), euros(c[4]));        // SHELF LIST
    } else if (c.length === 4 && Number.isFinite(entero(c[2])) && Number.isFinite(euros(c[3]))) {
      suma(c[0], c[1], entero(c[2]), 0, euros(c[3]));                   // BACKORDER LIST
    }
  }

  // Sin tablas (copia en texto plano, o el formato de agosto ya aplanado): una
  // celda por linea, catno / descripcion / pedidos / listos / precio / total.
  if (!porCatno.size) {
    const L = decodeHtmlEntities(html.replace(/<br\b[^>]*>|<\/(p|div|tr|td|th|li|h[1-6])\s*>/gi, '\n').replace(/<[^>]+>/g, ' '))
      .split('\n').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const num = (s) => /^(€\s*)?[\d.,]+$/.test(s);
    for (let i = 0; i < L.length - 3; i++) {
      if (!CATNO.test(L[i]) || /^\d+$/.test(L[i])) continue;
      if (Number.isFinite(entero(L[i + 2])) && Number.isFinite(entero(L[i + 3])) && num(L[i + 4] || '') && num(L[i + 5] || '')) {
        suma(L[i], L[i + 1], entero(L[i + 2]), entero(L[i + 3]), euros(L[i + 4])); i += 5;
      } else if (Number.isFinite(entero(L[i + 2])) && /^€/.test(L[i + 3] || '')) {
        suma(L[i], L[i + 1], entero(L[i + 2]), 0, euros(L[i + 3])); i += 3;
      }
    }
  }

  const total = html.match(/Total (?:amount of )?records(?: ready)?:\s*(?:<[^>]+>\s*)*(\d+)/i);
  return { total: total ? parseInt(total[1], 10) : null, items: [...porCatno.values()] };
}

/** Lo que haya en un TVORD__: confirmacion de pedido o shelf list. */
export function parseTvOrderSignal(rawHtml) {
  return esPedidoTv(rawHtml) ? parseTvOrder(rawHtml) : parseTvShelfList(rawHtml);
}

// ── 3. "Your Order has been received" de DBH ───────────────────
export function parseDbhOrder(rawHtml) {
  const html = String(rawHtml || '');
  const fecha = (html.match(/Order Date:\s*(\d{4}-\d{2}-\d{2})/i) || [])[1] || '';
  const items = [];
  for (const { celdas: c } of filas(html)) {
    const m = (c[0] || '').match(/^(\d+)\s*x$/i);
    if (!m || c.length < 4 || !c[1]) continue;
    items.push({ catno: c[1], artist: c[2] || '', title: c[3] || '', format: c[4] || '', qty: parseInt(m[1], 10) });
  }
  return { fecha, items };
}
