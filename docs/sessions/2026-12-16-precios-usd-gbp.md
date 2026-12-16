# 2026-12-16 — Precios fijos a ,99 en USD y GBP

## Hecho en Shopify Markets (con el sí de Eduardo)

Fuera de "Rest of the World" los 13 países de la UE duplicados (BG, CY, CZ, DK,
EE, FI, GR, LT, LV, MT, RO, SI, SK). Los 27 ven 16,99 EUR en HOUSEWAX040, con
2,95 € de IVA (DK, GR y DE con `draftOrderCalculate`). Ningún otro país cambió.

## Módulo `lib/precios-divisa.ts` (rama `claude/precios-usd-gbp`)

- Precio fijo = base × cambio de Shopify, al ,99 más cercano, en dos listas de
  precios, "USD (,99)" y "GBP (,99)". Se buscan por nombre: mientras no existan,
  el módulo no escribe nada.
- El cambio sale de la tarjeta regalo (Shopify no la redondea): hoy 1,0887 USD y
  0,8544 GBP por euro, con la comisión dentro. Se renueva si se mueve un 1 % o
  más; un salto de más del 15 % no se aplica y queda como error.
- Pasada diaria tras la de la UE, y webhooks de alta y cambio de precio.
- `POST ?action=precios-divisa-sync` (Bearer): sin `&apply=1` solo calcula.
  Última pasada en `meta:precios_divisa_last_run`. Staging no escribe nunca.

## Precio fijo y moneda local en el mismo mercado

- La documentación no lo aclara. Comprobado con la lista de la UE (EUR) y
  `draftOrderCalculate` a Dinamarca en USD: salen 19,00 USD, es decir, los
  16,99 € fijos convertidos y redondeados a la unidad, no el precio base.
- Así que conviven, y la conversión parte del precio fijo. El ,99 solo lo ve
  quien paga en la moneda de la lista. Falta verlo con una lista que no esté en
  la moneda de la tienda: no se puede sin tocar Markets.

## Para activar (espera el sí de Eduardo)

1. Crear los catálogos en DRAFT: USD para US/Canadá, Australia/NZ y Rest of the
   World; GBP para Reino Unido. Sin publicación, ajuste 0 %.
2. Pasada con `&apply=1`, comprobar, y pasar los catálogos a ACTIVE.
3. `localCurrencies: true` primero en Australia/NZ, comprobar, y luego el resto.

Vuelta atrás: catálogo a DRAFT y `localCurrencies: false`.
