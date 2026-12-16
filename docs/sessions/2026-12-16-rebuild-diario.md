# 2026-12-16 — Rebuild diario de la web

El HTML servido y el JSON-LD llevan el precio y el stock del último build. El
cron diario (06:00 UTC) pide uno a Pages cuando ya están puestos los precios de
la UE y las URL repetidas (`lib/pages-rebuild.ts`, PR #251).

- Deploy Hook "rebuild-diario" de Pages, rama `main`. Lo creó Eduardo en el
  panel: la API de Cloudflare solo documenta cómo dispararlo, no cómo crearlo.
- La URL es el secreto `PAGES_DEPLOY_HOOK` del worker de producción. Staging no
  lo tiene y no pide nada.
- Resultado en `meta:pages_rebuild_last_run`: dice si Pages aceptó el encargo,
  no si el build acabó bien. Si falla, la web sigue con el build anterior.

Deshacer: borrar el hook en Pages → Settings → Build. El cron apuntará un error
cada día hasta quitar también el secreto.
