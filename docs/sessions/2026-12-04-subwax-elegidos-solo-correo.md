# 2026-12-04 — Subwax Player: elegidos que solo llegaron por correo

## Problema

Eduardo tenía discos de Subwax elegidos en la bandeja del tab Pre-order
(RRTRX01, SLUMP009) que no aparecían en el Subwax Player, así que no había
forma de meterlos en el Pre-order Form.

Causa: el player solo pintaba la Google Sheet de Subwax. Los correos semanales
de Subwax anuncian pre-orders que la hoja no lista (comprobado ese día: la
pestaña PRE-ORDERS tenía 54 referencias y ninguna de las dos). El enlace
STOCKLIST del correo apunta a la misma hoja que lee el worker
(`SUBWAX_SHEET_ID`); la actualización funcionaba bien.

## Cambio

- Worker: `subwax-stock` devuelve además `solo_correo`: fichas de la bandeja de
  Subwax con decisión `preorder` o `cargado` cuyo catno no está en la hoja
  (`soloCorreo` en `subwax.ts`, `releasesBandeja` en `listen.ts`; tope 80). Los
  datos y el precio salen del correo (`dealerPrice`).
- Player (`public/subwax/index.html`): esas fichas van al final de la pestaña
  Pre-orders con la marca «solo en correo»; «Traer elegidos de la bandeja» las
  incluye y salen en el Pre-order Form. No tienen SoundCloud: el audio está en
  la bandeja.
- Las líneas de un pedido llevan ahora sello, artista, título y precio desde el
  player (el worker ya los aceptaba), porque estos discos no están en
  `subwax:stock`.
- Carrito: se guarda por catno (`subwax_carts_v2`), no por posición. Antes, si
  la stocklist ganaba o perdía una fila, un carrito guardado pasaba a apuntar a
  otros discos. El carrito viejo se lee una vez por posición y se migra.

## Verificación

- `npx vitest run`: 665 tests en verde (2 nuevos en `test/subwax.spec.ts`);
  `tsc --noEmit` limpio.
- Player probado en Chromium con el worker simulado: el disco de correo se
  lista, entra con «Traer elegidos», sobrevive a un refresco que desplaza las
  filas y a una recarga, y el pedido se anota con sus datos.
- Sin probar contra staging ni producción.

## Pendiente

- Los correos de Subwax llegan a `emontagut@houseonly.store` y Eduardo los
  reenvía a mano a Telsnap; el último en Gmail era el de la semana 47.
