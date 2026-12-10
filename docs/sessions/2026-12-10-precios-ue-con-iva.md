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

## Mismo día, más tarde — hecho en Shopify (producción)

Eduardo elige el redondeo **al ,99 más cercano** y da vía libre para cambiar
Shopify a cualquier hora.

- **Mercado European Union → Tax display "Dynamic tax display"**
  (`INCLUDES_TAXES_IN_PRICE_BASED_ON_COUNTRY`; antes `ADD_TAXES_AT_CHECKOUT`).
  Con solo eso, comprobado con `draftOrderCalculate` y `contextualPricing`:
  - España y Alemania: TEMPA133 a **21,77 con el IVA dentro** (antes 17,99 +
    3,78). El comprador paga lo mismo que ayer por el disco.
  - EE. UU. (20 USD) y Reino Unido: sin cambios. Tarjeta regalo: 25, sin cambios.
  - Draft `taxExempt` a España (el camino de Discogs/eBay): sigue a **17,99**.
- **Lista de precios "UE - IVA incluido (,99)"** (`gid://shopify/PriceList/52283179392`,
  EUR, ajuste 0 %) y **catálogo "Unión Europea"**
  (`gid://shopify/MarketCatalog/201190506880`) sobre ese mercado. Vacía: no
  cambia ningún precio. Es donde el worker pondrá los precios fijos en ,99.
- Prueba con UN precio fijo (TEMPA133 a 21,99), ya **retirado**:
  - España/Alemania: 21,99 con IVA dentro; resto del mundo igual. Funciona.
  - **Draft `taxExempt` a España: 21,99** — el precio fijo se cuela en la
    factura de Discogs/eBay. Con `priceOverride` 17,99 vuelve a 17,99.
    → El redondeo NO se aplica a todo el catálogo hasta desplegar el worker de
    este PR, que fija el precio base en esos pedidos.

### Envíos: decisión pendiente de Eduardo

Con el IVA incluido, la tarifa de envío de la UE también lo lleva dentro: España
0–675 g pasa de 6,50 + IVA = 7,87 a **6,50** (Eduardo ingresa 5,37 en vez de
6,50). Merchant Center anuncia "desde 7 / 16 / 22 €": antes el checkout cobraba
MÁS que lo anunciado en España (7,87 > 7), que Google no admite; ahora cobra
menos. Subir las tarifas de la UE × 1,21 recupera el ingreso, pero obliga a
partir la zona "Europe" (mezcla UE y no UE) y a subir lo anunciado en Merchant
Center.

## Qué añade el PR al worker

- `lib/eu-prices.ts` (+ tests): `precioUE()` (base × 1,21 al ,99 más cercano) y
  una pasada que pone el precio fijo a cada variante gravada que no lo tenga
  bien. `POST ?action=eu-prices-sync` (dry; `&apply=1` escribe) y en el cron
  diario, justo antes de regenerar el feed. Tarjetas regalo y variantes no
  gravadas no entran. Hay un disco no gravado por error: PFR36.
- `createDiscogsOrder`: cada línea lleva `priceOverride` con el precio base. Si
  no se puede leer el precio, el pedido no se crea y se reintenta en el
  siguiente poll.

Sin coste nuevo: catálogos y listas de precios van incluidos en Markets; Shopify
Tax sigue igual (0,25 % solo a partir de 100.000 € de ventas al año).

## Cierre del día — desplegado y aplicado

- PR #236 mergeado (web en producción) y worker desplegado por Eduardo
  (`npm run deploy`, versión `439f6c08`, HEAD `a259b04`).
- `eu-prices-sync`: dry 1.884 variantes / 1.880 pendientes; `&apply=1` escribió
  las 1.880 (fuera quedan las 3 de la tarjeta regalo y PFR36, no gravado).
- Comprobado con `draftOrderCalculate`: España 21,99 con IVA dentro + envío
  7,87 = 29,86; Alemania 21,99; EE. UU. 20 USD; draft exento con
  `priceOverride` 17,99. Tarjeta regalo 25.
- Feed regenerado (1.356 ítems): precios en ,99 y enlaces con `?country=ES`.
- **Envíos (decisión de Eduardo: subir × 1,21 en la UE).** Shopify: las 15
  tarifas de "Spain" × 1,21 (6,50 → 7,87…); la zona "Europe" partida en
  "Europe (EU)" (25 países, tarifas × 1,21: 13 → 15,73…) y "Europe (non-EU)"
  (25 países, tarifas de antes). Canarias, North America y Rest of the World
  sin tocar. Merchant Center: la política de España igualada a Shopify
  (0,675 / 1,125 / 2,025 / 3,375 kg → 7,87 / 10,29 / 13,31 / 14,52 / 20,57);
  la de Europa ya anunciaba más de lo que se cobra (16 ≥ 15,73) y no se tocó.
- **Ojo, prerender:** el HTML estático de las fichas lleva el precio del momento
  del build. Tras cambiar precios de la UE hay que reconstruir Pages (cualquier
  push a `main`); este commit de bitácora lo hace para que las fichas pasen de
  21,77 a 21,99 y cuadren con el feed. Deuda: que un cambio de precio no
  dependa de un deploy para llegar al HTML estático.

## Textos que contradecían a la tienda (corregidos, aprobado por Eduardo)

Al comprobar la web antes de pedir la revisión:

- **Términos §4** (Shopify → Settings → Policies) decía "Prices … do not
  include VAT … VAT is added at checkout". Ahora: en la UE el precio que se ve
  incluye IVA; fuera se cobra sin IVA.
- **Política de envíos** anunciaba España desde 7 €, Europa 16 €, Norteamérica
  22 € y resto del mundo 22 €, y Shopify cobra desde 7,87 / 15,73 (UE) / 13
  (Europa fuera de la UE) / 33 / 40. Norteamérica y resto del mundo ya estaban
  mal antes de hoy. Corregida con los importes reales.
- La app de Shopify del conector no tiene `write_legal_policies`: las dos
  políticas se editaron en el admin, a mano.
- **Merchant Center**, política "Rest of the World" (Canadá, México, EE. UU.):
  anunciaba 22 / 28 / 32 / 40 / 46 y Shopify cobra 33 / 36 / 42 / 50 / 58.
  Igualada a Shopify, con sus tramos de peso.
- **Chipre** pasa de "Rest of the World" (40 €) a "Europe (EU)" en Shopify.
- Las páginas de políticas se prerenderizan: este commit reconstruye Pages para
  que /terms y /shipping salgan con el texto nuevo.

**Ojo, caché de políticas:** el worker guarda `shop:policies` 1 hora. El build
del PR #238 salió 5 min después de editar las políticas y horneó el texto
viejo (caché de las 19:17 UTC). Tras editar una política en Shopify hay que
esperar a que caduque esa hora (o a que `?action=shop-policies` devuelva un
`fetchedAt` posterior a la edición) ANTES de reconstruir. Este commit es esa
segunda reconstrucción.

**Plazos de entrega (decididos por Eduardo el 10-12):** Europa 3–5 días
hábiles; Norteamérica y resto del mundo 15–30 (estándar) y 5–7 (exprés).

- Política de envíos (Shopify): UE y resto de Europa pasan de "15–30" a
  "3–5 business days". Norteamérica y resto del mundo ya decían 15–30.
- Nombres de los envíos en el checkout (delivery profile): en North America y
  Rest of the World, "Estándar con tracking (3-5 días)" / "(4-8 días)" →
  "Estándar con tracking (15-30 días)", y "Exprés (1-3 días)" / "(2-4 días)" →
  "Exprés (5-7 días)". Las tarifas no cambian. Europa sigue en "3-5 días" y
  su exprés en "1-2 días".
- Este commit reconstruye Pages con la caché de políticas ya renovada
  (`fetchedAt` 21:20 UTC, posterior a la edición de las 21:16).

## Pendiente

1. PFR36 está como no gravado (se vende sin IVA).
2. Que Merchant Center relea el feed y pedir la segunda revisión.
3. Deuda: que un cambio de precio o de política no dependa de un deploy para
   llegar al HTML estático.
