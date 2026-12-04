# 2026-12-04 — Importer de Triple Vision: lineas repetidas y abonos

Factura 202633372 (30 uds, 15 discos netos). El importer leia 20 uds:

- El mismo disco en dos lineas (JRV002 2 + 2, JUUZ006 1 + 2…) se pisaba: valia
  la ultima linea, no la suma.
- Los abonos en negativo (FOKUZCD013 y MNRVR007, 2 y -2) no casaban con el
  patron, asi que su linea positiva entraba como si el disco hubiera llegado.

## Cambios

- `src/tvInvoice.mjs` (nuevo, con test): las lineas de articulo salen de
  `parseTvInvoiceLines`, que suma por catno, admite cantidades negativas y
  deja fuera lo que queda a cero o menos. Probado contra el PDF real: 15
  discos, 30 uds.
- El tag `dnb` ya no va a todo lo de TV: solo si el genero es D&B/jungle
  (`tvEsDnb`). WAFFLESBXL002 es UK garage.
- Un catno facturado con "_" final (FOKUZ065.3_) casa tambien con el ZIP y la
  metadata sin el: el CDN lo sirve como `FOKUZ065.3.zip`.

Sin cambios en el worker.
