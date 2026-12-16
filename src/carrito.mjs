// Las lineas del carrito de la tienda (vive en memoria, src/App.jsx).
import { saldoEnEuros } from './giftcard.mjs';

/**
 * El registro que va al carrito. Con varias variantes (Black / Coloured, o los
 * importes de la tarjeta regalo) cada una es su linea, con su precio y moneda;
 * con una sola (`v` null) va el registro tal cual.
 */
export function lineaDeVariante(rec, v) {
  if (!v) return rec;
  // Tarjeta regalo fuera del euro: "(€25)" junto a "$27.22" confunde.
  const nota = saldoEnEuros(rec, v);
  return {
    ...rec, id: `${rec.id}::${v.id}`, shopifyVariantId: v.id,
    price: v.price, currency: v.currency, stock: v.stock,
    title: nota ? rec.title : `${rec.title} (${v.option})`, catalog: v.sku || rec.catalog,
    ...(nota && { nota }),
  };
}

// Cambiar de pais recarga la pagina, porque los precios salen de consultas ya
// hechas. El carrito cruza la recarga sin precios: se vuelven a pedir.
const CARRITO_KEY = 'ho_carrito_pais';

export function guardaCarrito(almacen, cart) {
  try {
    almacen.setItem(CARRITO_KEY, JSON.stringify(cart
      .filter(i => i.handle && i.shopifyVariantId)
      .map(i => ({ handle: i.handle, variantId: i.shopifyVariantId, qty: i.qty }))));
  } catch { /* modo privado: se pierde, como antes */ }
}

/** Lo guardado, una sola vez; [] si no hay nada. */
export function sacaCarrito(almacen) {
  try {
    const l = JSON.parse(almacen.getItem(CARRITO_KEY) || '[]');
    almacen.removeItem(CARRITO_KEY);
    return Array.isArray(l) ? l.filter(i => i?.handle && i?.variantId && i.qty > 0) : [];
  } catch {
    return [];
  }
}
