# 2026-12-16 — Falsa alarma del vigía, precios estáticos y "No records found."

## La alerta del 14-12 ("algo desapareció de houseonly.store")

Falsa alarma por cambio de ficha de muestra. No fue timing: las dos capturas
estaban hidratadas y con la rejilla cargada.

- 30-11: `various-artists-re-quest-vol-1-ep` (SQR026), en venta, con "More from
  Soul Quest Records". 14-12: `delian-sound-secrets` (WAFFLESBXL002), en venta,
  sin otros discos de su sello ni artista, así que sin bloque "More from".
  (El 7-12 no hubo captura: timeout en todas las tiendas.)
- `data-handle` y la ruta `/products` salen los dos de ese bloque
  (`bloqueFichaHtml`, `lib/ficha-seo.mjs`). Existen desde 69bf946 (8-11) y
  ningún commit los ha quitado.
- El vigía cogía el primer disco de la portada, que cambia con cada alta.

## Arreglo del vigía

- Ficha fija en `sites.json` (`flabaire-change-of-scenery-ep`, HOUSEWAX040).
- `lista`: la página vale cuando hay enlaces `/products/` en la rejilla, no sale
  "No records found." y el DOM lleva 2 s quieto. Si no, "No se dejaron ver" y se
  conserva la huella anterior. No se exige `data-handle`: si falta de verdad,
  tiene que salir como desaparecido.
- `compara()` no compara dos fichas de discos distintos.
- El carrito de la tienda propia también sale en "No se dejaron ver".

## Precio estático contra vivo (solo investigado)

- 1.903 fichas servidas contra la Storefront API: **0 desfasadas**. HTML, JSON-LD
  y Shopify (mercado ES) coinciden en todas, también la disponibilidad.
- `lawrence-poppies`: 17,99 con IVA (UE) y 14,99 sin IVA (fuera de la UE). Es el
  diseño del 10-12: quien ve 14,99 entra desde fuera de la UE.
- **Sí hay un fallo en el feed: slugs repetidos.** 10 discos comparten slug con
  otro y no tienen ficha propia; 9 están en el feed y su enlace abre el otro
  disco. En 7 el precio del feed no es el de la ficha: EB004T, HW007, TLM025,
  FOKUZLP013S, ECHOSPACEDETROIT 15-RE (además, ficha agotada), FR004, RXT-05.
  Con el mismo precio por casualidad: TLM029, TLM031. Fuera del feed: RXT-08.

## Pendiente de decisión

- Slugs repetidos (antes de la revisión de Merchant Center del 23-12).
- Reconstrucción diaria de Pages tras la pasada de precios.
