# 2026-12-10 — Precios con IVA para la UE (Merchant Center, segunda revisión)

## Por qué

- Merchant Center sigue suspendido por "Misrepresentation". La segunda revisión
  ya se puede pedir, pero el diálogo avisa: si no se aprueba **queda 1 intento**.
- Lo único que incumple de forma comprobable: el feed manda a España y 20
  países de la UE el precio **sin IVA** (TEMPA133: 17,99 €) y el checkout cobra
  21,77 €. Google exige precio con IVA en feed, ficha y checkout para todos los
  países salvo EE. UU. y Canadá. La ley de consumidores pide lo mismo (precio
  final completo desde la primera oferta).
- Eduardo decide (cambia la decisión del 19-nov): en la UE el precio se ve con
  IVA y **terminado en ,99**; fuera de la UE nadie paga más que hoy. eBay no se
  toca. La mayoría de las ventas siguen entrando por Discogs.

## Lo que se comprobó antes de tocar nada

- Shopify: `shop.taxesIncluded = false`, `taxShipping = true`. Impuestos de la
  UE como **microempresa**: IVA español (21 %) para los 27 países → un solo
  precio para toda la UE.
- Mercados: European Union (EUR, "Include duties and taxes at checkout", tax
  display "Show as line item"), UK (GBP), US+CA, AU+NZ y Rest of the World
  (USD, FX dinámico). Ninguno tiene catálogo propio.
- El mercado admite tres "Tax display": *Dynamic tax display*, *Show as
  included* y *Show as line item*.
- **El precio base de Shopify alimenta a Discogs y a eBay**:
  - Discogs: precio del anuncio = precio Shopify × 1,18 (`sync.ts`,
    `DISCOGS_PRICE_MULTIPLIER`), al crear el producto.
  - eBay: sale del anuncio de Discogs; si no hay, coste × multiplicador; y en
    último caso precio Shopify × 1,3.
  - Los seis importers calculan `coste × margen → ,99` como precio base.
  - Por eso **no se suben los precios base** (habría encarecido un 21 % los
    anuncios nuevos de Discogs y obligado a tocar importers y eBay). Los
    precios de la UE van en el **mercado European Union**; el base no cambia.
- Los pedidos de Discogs/eBay se copian a Shopify como draft `taxExempt` al
  precio de catálogo, con la dirección del comprador. **Pendiente de comprobar**
  qué precio coge ese draft para un comprador de la UE cuando el mercado tenga
  precios propios (la factura sale de ahí). Ver "Pendiente".

## Qué cambia este PR (no cambia ningún precio por sí solo)

El código pide a Shopify el precio del mercado del visitante. Mientras el
mercado de la UE no tenga precios propios, Shopify devuelve el mismo 17,99 de
hoy: **el PR es inocuo hasta que se cambie Shopify**, salvo el texto del aviso
de impuestos, que ya dice "con IVA" (desplegar a prod junto con el cambio).

- `src/pais.mjs` (+ tests): país del visitante (`?country=XX` → trace de
  Cloudflare → España) y `conContexto()`, que añade `@inContext(country: XX)` a
  las consultas de la Storefront API **solo para países de la UE**. Fuera de la
  UE la consulta va como siempre (precio base en euros).
- `src/App.jsx`: `shopifyQuery` espera el país y aplica el contexto; el carrito
  de invitado nace con `buyerIdentity.countryCode` en la UE; la nota bajo el
  total dice "Includes VAT" en la UE.
- `src/policies.mjs`: `TAX_NOTE` nuevo (pie, /about).
- `scripts/prerender.mjs`: el HTML estático y el JSON-LD llevan el precio del
  mercado de España.
- Worker `google-feed.ts` (+ tests): `g:price` = `contextualPricing(country:
  ES)` (comprobado contra la tienda: hoy devuelve 17,99 EUR; US devuelve USD),
  con el precio base como respaldo; `g:link` lleva `?country=ES` para que
  Googlebot (que rastrea desde EE. UU.) vea el precio del feed.

No se ha podido probar la Storefront API desde el entorno remoto (el proxy no
deja salir a `myshopify.com`): `@inContext` hay que verlo en staging.

## Pendiente (en este orden)

1. Eduardo: redondeo **hacia arriba** al siguiente ,99 (12,09 → 12,99) o **al
   más cercano** (12,09 → 11,99).
2. Shopify, mercado European Union: catálogo con precios propios (base × 1,21 →
   ,99) y tax display "Show as included". Comprobar que el plan (Grow) lo
   permite y que vale también para España, que es el país de la tienda.
3. Que los productos nuevos reciban su precio de la UE solos (cron o webhook del
   worker); sin eso un disco nuevo se vería en la UE al precio base.
4. Envíos: con impuestos incluidos, las tarifas de la UE pasan a llevar el IVA
   dentro. Subir × 1,21 las de las zonas UE y partir la zona "Europa" (mezcla
   UE y no UE) para que nadie pague distinto.
5. Pedidos de Discogs/eBay → Shopify: comprobar con `draftOrderCalculate` el
   precio de un draft `taxExempt` a una dirección de la UE; si deja de ser el
   precio base, fijarlo con `priceOverride`.
6. Términos de Shopify (Settings → Policies): hoy dicen que los precios no
   incluyen IVA.
7. Verificar: carrito de España, Alemania y EE. UU.; feed regenerado; y pedir
   la revisión en Merchant Center.
