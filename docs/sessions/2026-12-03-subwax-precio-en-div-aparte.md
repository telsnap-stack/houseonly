# 2026-12-03 — Subwax: artista "Price: 8,29€ / Audio clips / Download files --> …"

## Qué pasó

Dos pre-orders de Subwax cargados hoy salían en la tienda con el vendor
`Price: 8,29€ / Audio clips / Download files --> Various Artists` (GABUWAX04) y
`Price: 8,69€ / … --> In Doubt` (DSS001). Corregidos a mano en Shopify
(`Various Artists`, `In Doubt`; en DSS001 además el sello, que la coma había
partido en tres tags: ahora `label:Dance Shake Swing!`).

## Causa

`parseSubwaxEmail` esperaba la línea "Price:" dentro del `<div>` de la ficha.
Subwax la manda a veces en un `<div>` propio detrás, y ese `<div>` empieza igual
que una ficha (`<div><span><strong>`): el patrón arrancaba ahí y la cabecera se
tragaba todo hasta la ficha siguiente (comentario HTML `-->` incluido). Efecto
doble: la ficha del precio aparte **se perdía** y la siguiente salía con el
artista contaminado. Lo mismo si la prosa va en `<div>` anidados.

Reproducido con el correo real de la semana 49: salían 9 de 13 fichas (faltaban
MOD001, RPL001, SHR011 y SQZ001) y MTHRA005 con el artista roto. Con el arreglo,
13 de 13 y limpias.

## Cambio

`houseonly-worker/.../src/lib/distributor-email.mjs`: el patrón solo casa
cabecera + línea de catálogo (sin cruzar un `<div>`); el cuerpo es lo que sigue
hasta el final de su celda o la ficha siguiente. Test nuevo en
`test/listen.spec.ts`.

El módulo lo comparten el worker (bandeja de escucha) y el tab Pre-order: hace
falta desplegar los dos.

## Pendiente

- Las fichas de Subwax que la bandeja se saltó estas semanas no entran solas:
  la ingesta no vuelve a abrir correos ya vistos.
- Un sello con coma ("Dance, Shake, Swing!") se parte en varios tags al generar
  el CSV. Sin tocar.
