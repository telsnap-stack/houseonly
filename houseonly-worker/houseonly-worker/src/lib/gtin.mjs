// EAN-13 / UPC-A que manda un distribuidor en su linea de factura, correo o
// SALESPAPER, listo para el barcode de la variante de Shopify.
//
// Devuelve el codigo limpio (12 o 13 digitos) o '' si no vale. '' tambien para
// lo que no es un barcode aunque venga en esa columna: el ID interno de Rush
// Hour (6 digitos), el codigo de articulo de Triple Vision (10), un "NaN".
//
// Solo 12 y 13 digitos: es lo que llevan los discos. EAN-8 y GTIN-14 los acepta
// `gtinValido` (google-feed.ts) porque Google los admite, pero en un vinilo un
// numero de 8 o 14 cifras es casi siempre otra cosa.
//
// Un numero (celda de Excel, sheet_to_json) que llega con 11 cifras es un UPC-A
// al que Excel le comio el 0 de delante: se le devuelve antes de validar. En
// texto no se rellena nada: un 11 escrito tal cual no es un barcode.
export function eanDeDistribuidor(raw) {
  if (raw == null || raw === '') return '';
  let s;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return '';
    s = String(raw);
    if (s.length === 11) s = '0' + s;
  } else {
    s = String(raw).trim().replace(/\.0+$/, '').replace(/[\s\-–]/g, '');
  }
  return /^\d{12,13}$/.test(s) && digitoControlOk(s) ? s : '';
}

function digitoControlOk(s) {
  const d = s.split('').map(Number);
  const control = d.pop();
  let suma = 0;
  // Desde la derecha (sin el de control): pesos 3, 1, 3, 1…
  for (let i = d.length - 1, w = 3; i >= 0; i--, w = w === 3 ? 1 : 3) suma += d[i] * w;
  return (10 - (suma % 10)) % 10 === control;
}
