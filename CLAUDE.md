# CLAUDE.md — HOUSE ONLY

Memoria de proyecto para Claude Code. Se lee automáticamente al inicio de cada
sesión. Mantener **conciso y estable**; el detalle del día a día va en
`docs/sessions/`.

## Qué es esto

Tienda **HOUSE ONLY** (vinilos / música). Dos partes en el repo:

- **Frontend** (raíz): app React + Vite. Build con `npm run build`.
- **Worker** (`houseonly-worker/houseonly-worker/`): Cloudflare Worker que
  conecta Shopify ↔ Discogs y sirve la API de la tienda.
  - Prod: `https://houseonly-worker.emontagut.workers.dev`
  - Tienda Shopify: `house-only-2.myshopify.com` · Admin API `2026-04`

## Despliegue del frontend (Cloudflare Pages)

No hay config de despliegue en el repo (ni `wrangler.toml` de frontend, ni
`netlify.toml`, ni workflow de CI): **todo está en el dashboard de Cloudflare**.

- **Proyecto Pages**: `houseonly` — cuenta `Emontagut@telsnap.com`
  (`5a3afbf5a56a1f377bf73413a299c0fc`).
- **Origen**: GitHub `telsnap-stack/houseonly`, con Git provider conectado —
  cada push despliega solo.
  - `main` → **producción**: `houseonly.pages.dev` + `houseonly.store`
  - `staging` → **preview**: `staging.houseonly.pages.dev`
    (más una URL `<id>.houseonly.pages.dev` por despliegue)
- **Build**: `npm run build` = `vite build && node scripts/prerender.mjs` → `dist/`
  (`dist/` no se versiona; Pages construye desde el código).
- **Dominio**: `houseonly.store` va como custom domain del proyecto Pages; el
  ápex se sirve con registros A aplanados. `www` → ápex por Redirect Rule de
  Cloudflare, que crea `scripts/houseonly-redirect-allinone.sh`.

### Si houseonly.store no carga

Antes de tocar nada, comprobar si el problema es de red y no del sitio. Se ha
dado ya (2026-08-26): Movistar/Telefónica bloqueó por null-route las dos IPs de
borde del ápex y la tienda quedó inalcanzable **solo desde España**, sin error,
solo timeout. Se resolvió sola en unas horas.

- El ápex está fijado a `188.114.96.5` / `188.114.97.5`. Las zonas del plan free
  llevan un par de IPs fijo: **cambiar de DNS no sirve de nada**.
- Diagnóstico rápido: si `houseonly.pages.dev` (rango `172.66.x`, distinto)
  responde 200 pero el ápex no conecta por TCP, el sitio está bien y el corte
  está en la ruta del ISP. `traceroute` a la IP de borde lo confirma.
- Comprobar desde fuera (móvil con datos, proxy externo) antes de concluir.

## Conceptos clave del Worker

- **Tags de origen (`source:*`)** marcan de qué importador viene cada producto:
  `source:dbh` (DBH), `source:tv` (Triple Vision), `source:subwax` (Subwax), `source:phantom` (Phantom), `source:inchbyinch` (Inch By Inch), `source:syncrophone` (Syncrophone), etc. Reemplazan a los tags
  legacy sin prefijo.
- **Sync Discogs (Fase 3.5)**: al crear un producto en Shopify, el webhook
  `webhook-shopify-product` corre el matcher de Discogs. Matches altos/por
  barcode se listan como Draft (en modo live); el resto va a la **cola de
  revisión** (pending-review).
- **Modos** (Bearer `BOOTSTRAP_AUTH_SECRET`): `sync35-mode` controla dry/live.

### Endpoints relevantes (`?action=...`)

| Action | Método | Notas |
|---|---|---|
| `webhook-shopify-product` | POST | Webhook `products/create`. Firmado HMAC. `&sync=1` fuerza proceso síncrono. |
| `pending-review-list` | GET | Cola de revisión Discogs. Bearer `BOOTSTRAP_AUTH_SECRET`. |
| `pending-review-approve` | POST | `{sku, release_id}` → crea listing. |
| `pending-review-reject` | POST | `{sku}` → descarta. |
| `sync35-mode` | GET/POST | dry/live del auto-list. |
| `listen-list` · `listen-run` · `listen-file` · `listen-decide` · `listen-promote` · `listen-upload` · `listen-repair` | GET/POST/GET/POST/POST/POST/POST | Bandeja de escucha (Pre-order): ingesta de audio RD/TV/DBH/SUBWAX (DBH: todas las fichas, `parseDbhEmail`; TV: pre-order = fecha futura o "Release date: TBA" (entra sin fecha; al cargarlo, regla de 60 días); Subwax: `parseSubwaxEmail`, euros sin FX, sin género ni fecha, ZIP de subwax.es; RD: se abre todo menos sus listas masivas, `RD_MASIVAS`; lo que no se abre por el asunto sale en `descartados_asunto` del resumen). DBH y RD (desde 2026-11-10): lo que ya se envía entra con `preorder: false` (RD: sin "Please pre-order"; abre "New Releases Shipping This/Next Week", no "Imports Shipping Today"; sus fichas, y las de las newsletters de DBH, van después de los correos de un disco y solo si estos están al día, con tope de 20 por pasada frente a 6); no va al Pre-order sino a "Para pedir" (pedir → pedido, 2 uds por defecto, audio 60 días), y el importer de factura de DBH copia su audio y portada con `listen-promote` y lo marca cargado al bucket privado `houseonly-listen` (binding `LISTEN_R2`, sin r2.dev; `houseonly-audio` es público entero), cron :41 con `meta:listen_mode`=live; lo que ya existe en Shopify (no archivado; misma edición: un sufijo como P o Y es otro disco, `buscaMismaEdicion`, más estricto que el de Cargar elegidos) no entra; `listen-file` solo con URL firmada; `listen-decide` = preorder/pendiente/rechazado (filtro del 20-10), y pedir/pedido (con `cantidad`) para lo ya disponible; `listen-list` pagina con `vista=` (por_decidir/pendientes/elegidos/para_pedir/rechazados/cargados), `limit` y `cursor`. `listen-promote` (interruptor `meta:listen_promote`=on) copia el audio de un elegido a `audio/`/`covers/` (staging: `staging-audio/`/`staging-covers/`) al hacer Process y lo marca cargado. Limpieza: rechazados y cargados a 7 días; sin decidir, audio a los 30 y fuera 30 después. Los enlaces de Mailchimp se siguen mientras sigan siendo tracker (hasta 3 saltos, `destinoDeTracker`; también `resolve-links`). `listen-repair` reintenta una vez los `sin_zip` cuyo correo lleva Mailchimp, conservando la decisión (6 por llamada, `&despues=` entre tandas). Sin promopack, el detalle dice por qué; los MP3 sueltos por pista entran de fett-distro.com y groovedis.com (alojan el audio de discos de Rubadub; los correos propios de Groovedis no son fuente). Dropbox 404/410 o página = estado `caducado`. Promopacks de más de 50 MB: bajan a R2 por partes y se extraen por rangos (`zip-r2.ts`, tope 400 MB). La descarga manual (`listen-upload`) sube fichero a fichero (`&parte=fichero`, 45 MB por fichero; `&parte=fin` sustituye el audio anterior), porque Cloudflare corta las peticiones de más de 100 MB. Los `descarga_manual` por «ZIP demasiado grande» de antes (hasta el 10-11) los reintenta el cron :41 tras la ingesta, 2 por pasada, una sola vez y sin los rechazados (`reintentaGrandes`, resumen en `meta:listen_grandes_last`); si falla, el motivo queda en el detalle. Ver `src/lib/listen.ts`. |
| `generos-extra` · `generos-extra-rebuild` | GET/POST | Píldoras extra del desplegable de la rejilla: tags `genre:<x>` fuera de `genres.mjs` con 10+ discos activos, recalculados a diario (cron 0 6) en `meta:generos_extra`. GET público (1 h de caché); rebuild con Bearer. Ver `src/lib/generos-extra.ts`. |
| `subwax-stock` · `subwax-refresh` · `subwax-order` | GET/POST/POST | Subwax Player (`/subwax/`): stocklist de la Google Sheet de Subwax (xlsx, `first_seen`, agotados), SoundCloud por oembed (30 por pasada), cruce con SKU de Shopify, libro de Order/Pre-order Forms; un Pre-order Form deja sus catnos como elegidos en la bandeja. `subwax-stock` trae en `solo_correo` los elegidos de la bandeja que la hoja no lista (2026-12-04). Refresco diario en `DAILY_CRON`. Ver `src/lib/subwax.ts` y `docs/sessions/2026-11-05-subwax-player.md`. |
| `eu-prices-sync` · `webhook-shopify-product-update` | POST | Precio fijo del mercado UE (base × 1,21 al ,99 más cercano, `precioUE`). Lo ponen `products/create`, `products/update` (solo toca este precio) y la pasada diaria (tope 500). `eu-prices-sync`: Bearer, dry sin `&apply=1`. Staging nunca escribe (`EU_PRICES_DRY`). Ver `src/lib/eu-prices.ts`. |
| `precios-divisa-sync` | POST | Precios fijos en USD y GBP al ,99 más cercano (base × cambio de Shopify, leído de la tarjeta regalo). Los ponen la pasada diaria (cron propio, 06:30 UTC; si falta cupo de Shopify espera y reintenta, `shopify-cupo.ts`) y los webhooks de alta/cambio de precio; sin las listas "USD (,99)" y "GBP (,99)" en Shopify no hace nada. Bearer, calcula sin `&apply=1`; staging nunca escribe. Si la pasada falla o lleva 48 h sin correr, correo desde alerts@ (`precios-divisa-aviso.ts`, cron :41). No cambiar el nombre de las listas. Ver `src/lib/precios-divisa.ts` y `docs/sessions/2026-12-16-shopify-markets.md`. |
| `ebay-mode` · `ebay-items` · `ebay-exclude` · `ebay-include` · `ebay-backfill` · `ebay-run` · `ebay-notify` | — | eBay, tercer canal: entrada automatica por `products/create`, interruptores propios, independientes de Discogs. Ver `docs/ebay.md`. |

## Scripts de operación (`houseonly-worker/houseonly-worker/scripts/`)

Scripts Node de un solo uso (backfills, migraciones, diagnóstico). Convención:
ejecutar **dry-run por defecto**, flag explícito para aplicar.

| Script | Qué hace | Aplicar con |
|---|---|---|
| `backfill-tv-auto.mjs` | Reenvía productos `source:tv` al webhook para meterlos en la cola de revisión Discogs. Reintenta en varias pasadas hasta que todos los SKU estén en cola. | `--send` |
| `backfill-dj-auto.mjs` | Ídem para `source:dj` (pedido Deep Jungle 2026-07). Ejecutar tras desplegar el worker con `source:dj` en `ACCEPTED_SOURCE_TAGS`. | `--send` |
| `inchbyinch-factura.mjs` | Completa una factura de Inch By Inch ya creada en Shopify: audio a R2 (`mirror-audio`), ficha con reproductor, libro de stock, llegada de lo ya en tienda y, con `--discogs`, cola de Discogs. Datos en `scripts/data/`. | `--apply` |
| `syncrophone-factura.mjs` | Carga una factura de Syncrophone desde un JSON sacado de su web con la sesión de Eduardo (`scripts/data/syncrophone-*.json`): crea los borradores que falten (`productSet`), audio a R2 (`mirror-audio`), ficha con reproductor, libro de stock, llegada de lo ya en tienda y, con `--discogs`, cola de Discogs. | `--apply` |
| `backfill-dbh-tag.mjs` | Renombra el tag legacy `dbh` → `source:dbh`. | `--commit` |
| `migrate-*.mjs`, `register-products-create-webhook.mjs`, `diagnose-webhooks.mjs`, `test-product-webhook-signed.mjs` | Migración/registro/diagnóstico de webhooks. | ver cabecera |

### Variables de entorno (nunca commitear sus valores)

- `SHOPIFY_ADMIN_CLIENT_ID` / `SHOPIFY_ADMIN_CLIENT_SECRET` — Custom App
  `houseonly-backorder` (client credentials). El secret también firma el HMAC
  de los webhooks.
- `PROD_BS` — `BOOTSTRAP_AUTH_SECRET` de prod (Bearer para endpoints admin).

## Scraping Bandcamp (entorno Claude Code remoto)

Bandcamp sirve un "Client Challenge" JS de Fastly (curl no pasa; afecta a
páginas Y APIs). Receta que funciona (detalle: sesión 2026-07-23):

- Navegador real: Chromium de Playwright con `--no-sandbox` y
  `--ssl-version-max=tls1.2` (el proxy de egreso resetea el ClientHello
  TLS 1.3 de Chrome) + CA del proxy importada al NSS store
  (`certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -i /root/.ccr/agent-proxy-ca.crt`).
- Con las cookies exportadas del navegador + UA de Chrome, `yt-dlp` extrae
  metadatos y streams mp3-128 de las páginas de álbum.
- El CDN `*.bcbits.com` (streams `mp3-128` y artwork `…_0.jpg` = resolución
  original) acepta curl directo con UA de navegador, sin challenge.

## Convenciones

- Rama de trabajo por tarea (p. ej. `claude/...`); PR a `main`.
- Antes de tocar Cloudflare/Workers, ver `houseonly-worker/houseonly-worker/AGENTS.md`.
- Cada jornada de trabajo se documenta en `docs/sessions/AAAA-MM-DD-*.md`.

## Bitácora (jornadas)

Ver `docs/sessions/`. Última: `docs/sessions/2026-12-18-discogs-relist.md`.
