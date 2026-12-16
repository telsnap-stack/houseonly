# 2026-12-16 — Shopify Markets: todo lo que cambió y cómo deshacerlo

Todo con el sí de Eduardo. Se deshace en el admin (Configuración → Markets) o por
Admin API con las mutaciones de abajo. Nada de esto depende de un deploy.

| Mercado | ID | Moneda base | Moneda local | Lista de precios |
|---|---|---|---|---|
| European Union | 109266403712 | EUR | no | UE - IVA incluido (,99) (no se tocó) |
| United States and Canada | 109266370944 | USD | no | USD (,99) |
| Australia and New Zealand | 109266469248 | USD | **sí** | ninguna |
| Rest of the World | 109303136640 | USD | no | USD (,99) |
| United Kingdom | 109266436480 | GBP | no | GBP (,99) |

## 1. Región de respaldo: Croacia → España

Se cambió desde otra sesión. Un carrito sin país abre ahora el checkout en
España (antes, en Croacia).

Deshacer: `backupRegionUpdate(region: { countryCode: HR })`.

## 2. 13 países de la UE fuera de "Rest of the World"

BG, CY, CZ, DK, EE, FI, GR, LT, LV, MT, RO, SI y SK estaban en dos mercados y
pagaban 19,00 USD en vez de 16,99 €. Siguen en "European Union".

Deshacer: `marketUpdate(id: "gid://shopify/Market/109303136640", input:
{ conditions: { conditionsToAdd: { regionsCondition: { regions: [{ countryCode:
BG }, …] } } } })`. Volvería el problema.

## 3. Listas de precios USD y GBP

| | Catálogo (MarketCatalog) | Lista (PriceList) |
|---|---|---|
| USD (,99) | 203651056000 | 52358218112 |
| GBP (,99) | 203651088768 | 52358250880 |

Catálogos activos, sin publicación (no esconden ningún disco) y con ajuste 0 %.
Un disco sin precio fijo se vende como antes, convertido y redondeado a la unidad.

El 16-12 se pusieron a mano solo HOUSEWAX040 (14,99 / 11,99), FAT072 (12,99 /
9,99) y WAFFLESBXL002 (18,99 / 14,99). El resto lo escribe la pasada diaria de
las 06:00 UTC (`lib/precios-divisa.ts`, #257), la primera el 17-12. Resultado en
`meta:precios_divisa_last_run`.

Deshacer: `catalogUpdate(id: "gid://shopify/MarketCatalog/203651056000", input:
{ status: DRAFT })`, e igual con el de GBP. Vuelven los precios convertidos
(16,00 USD). No hace falta borrar las listas. **No cambiarles el nombre**: el
worker las busca por "USD (,99)" y "GBP (,99)".

Australia/NZ estuvo unas horas en el catálogo USD y salió el mismo día: con la
moneda local nadie ve ahí el ,99 y solo añadía un segundo 2 % (ver 4). Deshacer:
`catalogContextUpdate(catalogId: "gid://shopify/MarketCatalog/203651056000",
contextsToAdd: { marketIds: ["gid://shopify/Market/109266469248"] })`.

## 4. Moneda local en Australia/NZ

`marketUpdate(id: "gid://shopify/Market/109266469248", input: {
currencySettings: { localCurrencies: true } })`. Deshacer: lo mismo con `false`
(vuelven a USD).

| | Con la lista USD (AUD / NZD) | Sin ella, como queda |
|---|---|---|
| HOUSEWAX040 | 24 / 29 | 24 / 29 |
| FAT072 | 21 / 25 | 21 / 25 |
| WAFFLESBXL002 | 31 / 37 | 29 / 35 |

- **Redondeo**: siempre hacia arriba, a la unidad entera (53 precios base
  distintos, en AUD, NZD y USD).
- **La comisión del 2 % se suma otra vez.** El precio fijo en USD ya la lleva, y
  Shopify la añade al convertirlo: WAFFLESBXL002 daría 30 AUD y 36 NZD con una
  comisión, y sale a 31 y 37. Sin precio fijo, solo una: 29 y 35.

Decidido por Eduardo: US/Canadá se queda sin moneda local, con la lista USD a ,99
para los dos países. Rest of the World saldrá de la lista USD y tendrá moneda
local si la primera pasada (17-12, 06:00 UTC) sale bien.

## Aviso por correo (`lib/precios-divisa-aviso.ts`)

Cada hora (:41) se mira la última pasada de precios USD/GBP. Si falló, lleva más
de 48 h sin correr o falta una lista en Shopify, sale un correo desde
alerts@houseonly.store al destinatario de los avisos de Discogs
(`meta:sync_alert_to`), uno al día mientras siga así. Staging no avisa.
