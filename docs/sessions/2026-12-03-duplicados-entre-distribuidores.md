# 2026-12-03 — Duplicados entre distribuidores en Pre-order

## Qué pasó

En Forthcoming salían dos fichas del mismo disco. Revisados los 156 productos
`forthcoming`, había dos parejas, las dos por el mismo motivo: dos
distribuidores escriben distinto el catno y el importer solo compara catnos.

| Disco | Rubadub | W&S |
|---|---|---|
| Juan Atkins Presents The Future Sound EP (Metroplex) | `MO50` (letra O) | `M050` (cero) |
| Forum – Forum EP (2026 Repress) (WARNING) | `WAIWO` | `WAIWO1` |

Ninguna tenía pedidos. En Shopify se dejaron las de W&S (`M050`, `WAIWO1`),
pasándoles los tags que solo tenía la de Rubadub (`label:`, `release:`), y se
borraron `MO50` y `WAIWO`.

**Regla (Eduardo):** entre distribuidores, Word & Sound manda siempre sobre
Rubadub.

## Cambio

- `src/duplicados.mjs` (+ test): mismo disco = mismo título + mismo artista
  (`Various` = `Various Artists` = `V/A`) + catno casi igual (O/0, I/L/1, o un
  carácter de distancia). Las tres a la vez, para no confundir partes de una
  serie ni discos con el mismo título.
- `fetchLiveHandles` trae también título, vendor y tags (`live.fichas`).
- Tab Pre-order, al parsear el archivo de emails:
  - disco que ya está en la tienda desde otro distribuidor → cuenta como "ya en
    tienda" («en tienda como MO50»), no se puede marcar;
  - salvo que lo que llega mande (W&S sobre una ficha de Rubadub): entra, con
    aviso «duplica a MO50 (rd) — bórrala al cargar este». El borrado es a mano.
  - dos distribuidores en el mismo lote → la fila que no manda queda bloqueada
    («duplicado de M050 (ws)»).
- "Cargar elegidos" de la bandeja: mismo control contra la tienda.

No cubre los importers de factura (W&S, Rubadub, DBH…): esos siguen comparando
solo catno. No toca el worker.
