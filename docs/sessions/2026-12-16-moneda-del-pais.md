# 2026-12-16 — La tienda en la moneda del país elegido

Decisión de Eduardo: el precio depende del país del cliente, y la tienda enseña
la moneda de ese país, la misma que cobra el checkout.

## Cambios (rama `claude/moneda-del-pais`)

- Toda consulta a la Storefront API lleva `@inContext(country)`, también fuera
  de la UE. Importe y moneda se pintan tal como llegan (`src/precio.mjs`):
  rejilla, ficha, pre-orders, carrito, wishlist, tarjeta regalo y portal.
- "Ship to" sale de `availableCountries` de Shopify (235 países, UE agrupada,
  caché de un día). Desaparece "Other country". Si el país detectado no está
  (Cuba, Bolivia, Gibraltar…), el selector dice "Cuba (not available)" y los
  precios son los de España, que es donde abre el checkout.
- El JSON-LD de la página cargada lleva el mismo importe y moneda.
- Cambiar de país desde el carrito lo vaciaba (fallo del #252): ahora los discos
  siguen, con el precio del país nuevo (`src/carrito.mjs`).
- Siguen en euros: HTML servido, feed de Google y correos de avisos.

## Shopify Markets, pendiente del sí de Eduardo

- 13 países de la UE están también en "Rest of the World" y por eso van en USD:
  BG, CY, CZ, DK, EE, FI, GR, LT, LV, MT, RO, SI, SK. HOUSEWAX040 les sale a
  19,00 USD (16,99 € convertidos, IVA incluido). Con la web anterior a esta rama
  la tienda les pinta "€19.00".
- Moneda local: `localCurrencies` está en false en los cinco mercados; se
  activa por API (`marketUpdate`) o en el admin.
- Redondeo: Shopify solo deja activarlo o no (sube a la unidad en USD y GBP), no
  elegir ,99. Para ,99 hacen falta precios fijos por moneda, como los de la UE
  (`lib/eu-prices.ts`): una lista de precios y un mercado por moneda.
- Las tarjetas regalo no se redondean: su precio por país da el cambio exacto
  que aplica Shopify, con su 2 % incluido.
