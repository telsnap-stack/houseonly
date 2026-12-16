// Como se escribe un precio. Importe y moneda vienen siempre juntos de Shopify
// (la consulta lleva el pais, src/pais.mjs) y son los que cobra el checkout:
// aqui no se convierte ni se redondea nada.

/** Decimales de la moneda: 2 en EUR o USD, 0 en JPY, KRW o CLP. */
function decimalesDe(moneda) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: moneda }).resolvedOptions().maximumFractionDigits;
  } catch {
    return 2;
  }
}

/**
 * 16.99 EUR -> "€16.99"; 304 MXN -> "MX$304.00"; 2500 JPY -> "¥2,500".
 * El dolar de EE. UU. lleva solo "$" para quien esta alli; para el resto es
 * "US$", porque en Mexico o Colombia "$" es su propia moneda.
 * '' si no hay importe.
 */
export function formatoPrecio(importe, moneda = 'EUR', pais = '') {
  const n = Number(importe);
  if (importe === '' || importe == null || !Number.isFinite(n)) return '';
  const m = moneda || 'EUR';
  let s;
  try {
    s = new Intl.NumberFormat('en-US', { style: 'currency', currency: m }).format(n);
  } catch {
    s = `${m} ${n.toFixed(2)}`;
  }
  return m === 'USD' && pais !== 'US' ? `US${s}` : s;
}

/** El importe para el JSON-LD: "13.99", "2500". */
export const importeLd = (importe, moneda = 'EUR') => Number(importe).toFixed(decimalesDe(moneda));
