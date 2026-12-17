# 2026-12-17 — Syncrophone, distribuidor nuevo (factura I0687747)

Primera factura de Syncrophone (SOLDINO SASU, París; syncrophone.fr): 115
referencias, 224 uds, 1 536,88 € de discos + 118,54 € de envío − 25 € de
descuento = 1 630,42 €, entrega intracomunitaria sin IVA, a nombre de Telsnap
S.L. El pedido se hizo desde el carrito B2B de su web (cuenta HOUSEONLY).

## De dónde salen los assets

Todo está en su web, pero **solo con la sesión de Eduardo**: la ficha B2B
(`/1-…-aNNNN.html`, REF `<catno>_B2B` en las novedades) trae título, sello,
formato (con el color del vinilo), fecha, estilo, prosa y las pistas
(`a.piste-mp3` con `data-url`, `data-title`, `data-image`). Sin sesión la misma
URL devuelve la página del artista, así que un script no puede leerla.

Sí son públicos, sin sesión:

- portadas: `https://www.syncrophone.fr/upload/image/…-image-<id>-grande.jpg`
- audio: `https://play.syncrophone.fr/syncro/<catno><cara>.mp3` (recortes de ~90 s)

Cuidado al leer una ficha: lleva también las pistas de los discos relacionados.
Las del disco son las que comparten `data-image` con su portada (`image-<id>-`).
Las páginas van en windows-1252.

Por eso el flujo es: los datos se sacan en el Chrome de Eduardo (desde claude.ai)
a un JSON, y `scripts/syncrophone-factura.mjs` lo carga.

## Reglas de esta carga

- SKU = la REF de la web sin `_B2B` (MDY1, WBTTU04, ROBSOULCLASSIC03…), no el
  código abreviado de la factura (MOOGLY1, WBTTU4, ROBSOULCLA).
- Precio = coste de factura × 1,75, ceil − 0,01. El envío no entra en el coste.
- Peso 500 g; 900 g los dobles (SPC11T, RUTI001LP, PG9); 1 350 g el triple (PG8).
- Tags: `vinyl`, `source:syncrophone`, `label:<sello>`, año, y el género como en
  Inch By Inch: el primer estilo de la web da `genre:`, el resto van tal cual.
- El color del vinilo va entre corchetes en el título (`[orange marbled vinyl]`),
  como en el resto del catálogo.
- Borrador hasta que lleguen las cajas (primer envío del distribuidor).
- JNR001 ya estaba en la tienda (W&S, 0 uds): no se duplica, +1 por `stock-add`.

## Casos raros de la I0687747

- **TEL055**: la factura dice "Post Office 6 Part 2" y la ficha de la web con
  esa REF es la Part 1. Cargado con los datos de la web; comprobar al llegar.
- **LAXCS2**: su ficha enseña el audio de LAXCS3. Los suyos existen
  (`laxcs2a1/a2/b1/b2.mp3`) pero sin títulos: pistas "A1", "A2", "B1", "B2".
- **PHONOGRAMME22** y **REVE001**: ficha rota en la web; pistas y portada
  salieron de la fila del carrito. Sin año. REVE001 con sello "Reve" (sin
  confirmar).
- **RUTI031**: sin sello ni estilo en la web → Rutilance, House, 2026.
- TTJ6975 y LAXCS1 figuraban como pre-order el 17-12: si no vienen en las cajas,
  tag `forthcoming`.
- Fuera de la factura (pedidos y no servidos): SYNCRO66, IL006, R01, LAXC10,
  DM002Z, TNX037, EKLO014, DPU1480, DPU1335, CYN091-2. A 1 copia en vez de 2:
  REVE001, VKMP3-1, VISIO017, VISIO015, ROBSOUL52.

## Qué trae este PR

- `sync.ts`: `source:syncrophone` en `ACCEPTED_SOURCE_TAGS`.
- `index.ts`: `play.syncrophone.fr` y `www.syncrophone.fr` en
  `MIRROR_ALLOWED_HOSTS`.
- `scripts/syncrophone-factura.mjs`: crea los borradores que falten
  (`productSet`, probado a mano con PHONOGRAMME77, que ya existe), audio a R2,
  ficha con reproductor, libro de stock, `stock-add` y `--discogs`. Antes de
  crear nada espeja una pista de prueba: si el worker no llega al audio, para
  sin tocar Shopify.

## Para cerrar la factura

1. Merge + `npm run deploy` del worker.
2. `node scripts/syncrophone-factura.mjs <json>` (dry) → `--apply`.
3. Al llegar las cajas: revisar TEL055, activar los borradores. Antes de
   activar, mirar el cupo de anuncios de la Tienda de eBay (114 anuncios más).

## Pendiente

- Tab "Syncrophone" en el importer del admin. El obstáculo es la sesión: haría
  falta un bookmarklet como el de W&S que corra en syncrophone.fr.
