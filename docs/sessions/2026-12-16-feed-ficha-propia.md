# 2026-12-16 — El feed de Google, solo con discos que tienen ficha propia

Sigue a `2026-12-16-vigia-falsa-alarma.md` (PR #248 y #249, en producción).

## Protección (este PR)

- 8 URL compartidas por dos o más ediciones; 10 discos sin ficha propia, 9 de
  ellos en el feed y 7 con un precio distinto al de la ficha que abren.
- `repartoDeFichas()` (`lib/ficha-seo.mjs`): la página es del id de Shopify más
  alto, que es quien ya la tenía. No cambia ninguna URL ni ninguna ficha.
- El prerender avisa en el log de Pages y escribe `/fichas.json` (slug → handle,
  y las repetidas).
- El feed solo admite discos que `/fichas.json` da como dueños de su página. Si no
  puede leerlo, aplica la misma regla. Quedan en `saltados.sin_ficha` y, con
  nombre, en `sin_ficha` (`meta:google_feed_last_run`).
- Un disco nuevo no entra en el feed hasta que un build le hace su página: antes
  se anunciaba con una URL que servía la portada.
- Despliegue: primero la web (para que exista `/fichas.json`), luego el worker.

## Slug con catálogo (propuesto, sin hacer)

Viable. El slug no se puede calcular solo con los datos del disco, porque la app
no conoce el catálogo entero y el resultado cambiaría al archivar el otro disco.
Propuesta: guardar la decisión en un tag de Shopify (`slug:catalogo`) que leen la
app, el prerender y el worker. Cambio de URL: ninguna existente; 10 nuevas.

## Qué ve Googlebot desde EE. UU. (solo investigado)

Simulado con el trace de Cloudflare en `loc=US`, en tres discos en venta:

- URL del feed (`?country=ES`): precio visible = JSON-LD = feed.
- URL canónica, sin parámetro: HTML y JSON-LD con el precio de España, pero al
  ejecutar JavaScript se ve el precio sin IVA (HOUSEWAX040: 13,99 contra 16,99).
- La ayuda de Merchant Center (answer/6324371) dice: "Don't change the price of
  your product on your landing page based on a user's location. IP detection is
  against our guidelines". Decisión de Eduardo: el precio por país se queda, con
  el selector "Ship to" a la vista (PR #252, `2026-12-16-selector-ship-to.md`).
