# 2026-12-16 — Slug con catálogo y comprobación del "Ship to"

## Slug con catálogo

- Tag de Shopify `slug:catalogo`: el slug pasa a artista-título-catálogo. Puesto
  hoy en los 10 discos sin ficha propia (EB004T, HW007, TLM025, TLM029, TLM031,
  FOKUZLP013S, ECHOSPACEDETROIT 15-RE, FR004, RXT-05, RXT-08).
- Resultado del build: 1.913 fichas, 10 URL nuevas, 0 repetidas y ninguna URL
  existente cambia de disco.
- En adelante lo pone el cron diario (`lib/slug-repetidos.ts`) al disco que
  choque. La URL corta se queda en quien ya la tenga publicada. Tope de 25 por
  pasada; resultado en `meta:slug_repetidos_last_run`. Staging no escribe
  (`SLUG_TAGS_DRY`).
- No quitar el tag: cambia la URL del disco.
- Desplegar primero la web y después el worker.

## Feed (PR #250, en producción)

Feed regenerado: 1.430 discos, 0 con precio distinto al de su ficha.

## "Ship to" (PR #252) comprobado en producción

- Carrito con un disco, móvil y escritorio: el selector se ve entero.
- `?country=ES` manda sobre el país guardado (US, JP, "Other country").
- Fuera de la UE, el JSON-LD de la ficha montada lleva el precio que se ve.
- Checkout con HOUSEWAX040, sin pagar: envío a ES 16,99 € (IVA incluido), envío
  a US 16,00 $.

Dos flecos, sin tocar:

- El carrito de fuera de la UE nace sin país. Desde una IP española con "Ship
  to: United States", el checkout abre en Croacia a 16,99 € hasta que se elige
  el país. Desde una IP de EE. UU. no se ha podido probar.
- Al pasar de una ficha a otra sin recargar, desde fuera de la UE, el JSON-LD
  conserva el SKU de la primera con el precio de la segunda. Un rastreador que
  abre cada URL no lo ve.
