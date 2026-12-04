// Lineas de articulo de una factura de Triple Vision (texto ya agrupado por
// linea, como lo deja pdf.js en el navegador):
//   {codigo 10 digitos} {catno} {TOTAL} IL {QTY} {descripcion} {pct} {PRICE}
//
// Una factura que junta varios pedidos repite el mismo disco en varias lineas
// (JRV002 2 + 2) y trae abonos en negativo (FOKUZCD013 2 y -2). Las cantidades
// se SUMAN por catno; lo que queda a cero o menos no ha llegado y no sale.

// Space-normalized join key. "FOKUZ 016.2" -> "FOKUZ016.2"; upper-cased.
export function tvKey(catno) {
  return String(catno || '').replace(/\s+/g, '').toUpperCase().trim();
}

const LINE_RE = /^\d{10}\s+(.+?)\s+(-?[\d.,]+)\s+IL\s+(-?\d+)\s+(.+?)\s+\d+\s+([\d.,]+)$/;
// cat-no = leading token(s); TV cat-nos can contain a space ("FOKUZ 016.2",
// "FOKUZLP 003"), a dot (".1"/".2"), a hyphen suffix ("-2024"), or trailing "_".
const CAT_RE = /^([A-Z0-9]+(?:\.\d+)?(?:LP)?(?:[\s-][0-9][\w.]*)?[A-Z0-9]*_?)/i;
const eu = (s) => parseFloat(String(s).replace(/\./g, '').replace(',', '.')); // "8,89" / "1.234,56"

/** texto -> { key: {catno, qty, cost} }, con las cantidades netas por catno. */
export function parseTvInvoiceLines(text) {
  const out = {};
  for (const raw of String(text || '').split('\n')) {
    const m = LINE_RE.exec(raw.trim());
    if (!m) continue;
    const head = m[1];                 // catno (+ maybe leading desc tokens)
    const qty  = parseInt(m[3], 10);   // QTY (negativa en un abono)
    const cost = eu(m[5]);             // PRICE (per item) — last column
    const cm = CAT_RE.exec(head);
    const catno = (cm ? cm[1] : head.split(/\s+/)[0]).trim();
    const key = tvKey(catno);
    if (!key) continue;
    const previo = out[key];
    out[key] = {
      catno,
      qty: (previo ? previo.qty : 0) + (Number.isFinite(qty) ? qty : 1),
      cost: !isNaN(cost) ? cost : (previo ? previo.cost : null),
    };
  }
  for (const key of Object.keys(out)) if (out[key].qty <= 0) delete out[key];
  return out;
}

// Solo lo que es D&B/jungle lleva el tag `dnb` del storefront: Triple Vision
// tambien distribuye garage, dubstep o house, que no van a esa seccion.
export function tvEsDnb(genre) {
  return /drum\s*(&|n|and)?\s*bass|dnb|d&b|jungle|liquid/i.test(String(genre || ''));
}
