# 2026-12-16 — Tarjeta regalo fuera del euro

Rama `claude/tarjeta-regalo-divisa`, solo web. Cuando se paga en otra moneda:

- En el carrito, el nombre pierde "(€25)": quedaba junto a "$27.22".
- Ficha y carrito añaden "Balance held in euros: €25.00". Shopify guarda el saldo
  en la moneda de la tienda y lo convierte al gastarlo.

En euros no cambia nada. No hay que poner precio fijo a la tarjeta: Shopify lo
desaconseja (se puede perder dinero con el cambio) y `lib/precios-divisa.ts` lee
de ella el cambio. La página del checkout es de Shopify y ahí sigue "€25" como
variante.
