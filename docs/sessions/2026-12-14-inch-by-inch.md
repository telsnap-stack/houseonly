# 2026-12-14 — Inch By Inch, distribuidor nuevo (factura INVOICE-7562/2026)

Primera factura de Inch By Inch (Shite-Medien GmbH, Leipzig; inchbyinch.eu): 21
referencias, 270,45 € netos (22,49 € de envío incluidos), entrega
intracomunitaria sin IVA, a nombre de Telsnap S.L.

## De dónde salen los assets

Su web es una SPA sobre un catálogo en `couch.inchbyinch.eu/catalog/`. Cada
disco es un documento con id numérico (`/release/<id>` en la web) y trae todo:
`name` (catno), `text` ("Artista - Título"), `price` (dealer neto), `label`
(slug), `genre`/`genre2`/`genre3`, `description`, `format`, `releaseDate`,
`coverFront`, y `snippets[]` con `track`, `artist`, `title` y `filename`.
Portada y mp3 son adjuntos del documento:
`https://couch.inchbyinch.eu/catalog/<id>/<fichero>` — se sirven sin sesión
(Shopify bajó las 20 portadas directamente).

El catno → id se resolvió con el buscador de la web (sesión de Eduardo en su
Chrome). 21/21 encontrados, 21/21 con portada y snippets (91 pistas en los 20
nuevos).

## Qué se hizo hoy (desde claude.ai, por Admin API)

- 20 productos creados en **borrador** con `source:inchbyinch`: portada, prosa
  del distribuidor, precio (coste × 1,75, ceil − 0,01), coste por artículo, peso
  (500 g; 900 g el doble LTDBLBL025) y el stock de la factura.
- Tags: `vinyl`, `source:inchbyinch`, `label:<sello>` (con `tagSello`:
  "Ltd, W/Lbl" → `label:Ltd W/Lbl`) y año de edición.
- **Género = el de la web de Inch By Inch, por disco** (decisión de Eduardo,
  14-12): su género principal (`genre`) da el tag `genre:` y los otros dos
  (`genre2`, `genre3`) van como tags planos tal cual. NO se pasa la terna por
  la prioridad de `genres.mjs`: esa convertía "House/Deep House" en
  `genre:deephouse` y "House/Breaks" en `genre:drumandbass`.
- ROOT011 ya estaba en la tienda (W&S, 2 uds): no se duplicó; su llegada (+2)
  va por `stock-add`.

## Qué trae este PR

- `sync.ts`: `source:inchbyinch` en `ACCEPTED_SOURCE_TAGS`. Sin él el webhook
  `products/create` responde "no recognized source tag" y los discos no entran
  en la cola de revisión de Discogs. (eBay y el precio fijo de la UE van antes
  de ese filtro y no dependen del tag.)
- `index.ts`: `couch.inchbyinch.eu` en `MIRROR_ALLOWED_HOSTS`, para espejar sus
  snippets (y portadas) a R2 con `mirror-audio` / `mirror`.
- `scripts/inchbyinch-factura.mjs` + `scripts/data/inchbyinch-7562.json`:
  completa una factura ya creada en Shopify — audio a R2, ficha con
  `<script id="tracks">`, libro de stock (`stock-csv`), llegada de lo que ya
  estaba (`stock-add`) y, con `--discogs`, reenvío al webhook para la cola de
  Discogs. Dry-run por defecto.

## Número de factura en el libro de stock

Las facturas de Inch By Inch se registran en el libro **con guion en lugar de
barra**: `INVOICE-NNNN-AAAA` (la impresa `INVOICE-7562/2026` es
`INVOICE-7562-2026`). `stock-csv` y `stock-add` rechazan la barra con un 400. El
importer futuro tiene que usar este mismo formato: la clave del libro es
factura + SKU, y con otro formato la misma factura sumaría dos veces.
`inchbyinch-factura.mjs` valida el número antes de empezar, también en dry-run.

## Para cerrar la factura

1. Merge + `npm run deploy` del worker.
2. `node scripts/inchbyinch-factura.mjs` (dry) → `--apply` → `--apply --discogs`.
3. Activar los borradores (y sus canales: Online Store + House Only Headless).
   Al activarse con stock, el cron de eBay los recoge (hoy están retenidos como
   `no_activo`).

## Pendiente

- Tab "Inch By Inch" en el importer del admin (factura PDF → todo solo), con un
  `ibi-enrich` en el worker al estilo de `mt-enrich`. Falta decidir cómo
  resolver catno → id sin la sesión del navegador.
