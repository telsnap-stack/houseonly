# 2026-12-18 — Relistado en Discogs y enlaces SKU → anuncio

## Qué se hizo (sin código, sin deploy)

- 82 SKU vendidos en Discogs con stock en Shopify (lista de Eduardo, más SJU12R24).
  Se empezó con el job `discogs-relist` en dry; a mitad, Eduardo pidió trabajar
  directamente entre la API de Discogs y la de Shopify. Cola del job vaciada
  (`meta:discogs_relist_queue = []`, modo `dry`).
- Comprobado contra el inventario For Sale + Draft de Discogs (por release,
  catno, external_id/location):
  - 19 creados como copia del anuncio vendido (release, estado, precio), con
    external_id y location = SKU.
  - 62 ya estaban en venta (39 con el mismo anuncio, 9 con otro anuncio del
    mismo release, 13 resubidos a mano el 2026-11-26 sin external_id, RV-06B →
    4429037742 azul).
  - RXT-08Y: sin anuncio vendido ni vivo; Eduardo lo sube a mano.
- 16 Draft con producto ACTIVE y stock > 0 pasados a For Sale (15 + SJU12R24).
- Duplicados borrados (1 en stock): DES133 4228077405, ARC1974V 4387680345,
  IARC0112LP 4373538600.
- 41 `sku:` apuntaban a un anuncio vendido o borrado: una venta en la web no
  habría retirado el anuncio vivo de Discogs. Re-apuntados a mano; los 94 SKU
  del día verificados.

## Cambio de código (PR, pendiente de "aprobado deploy")

`relinkPage` (cron de relink, cada pasada del cron de eBay) ya no deja en
`conflict` un SKU enlazado a un anuncio que en Discogs está Sold o borrado
(404): si el anuncio de la página es For Sale, el SKU pasa a él. Hasta 5
comprobaciones por página (una llamada a Discogs cada una); con 429 o
cualquier fallo, el enlace viejo se queda. Un Draft nunca se queda el SKU por
esta vía. Tests en `sync-guards.spec.ts` y `ebay.spec.ts`.
