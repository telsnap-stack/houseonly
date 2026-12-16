# 2026-12-16 — Selector "Ship to"

## Por qué

La simulacion de Googlebot desde EE. UU. (misma jornada) mostro que la URL
normal de una ficha pinta el precio base a quien entra desde fuera de la UE
mientras el HTML servido y el JSON-LD llevan el de la UE. Google pide no
cambiar el precio de la pagina de destino por IP. La alternativa "mismo precio
con IVA para todos" se descarto: Eduardo prioriza ser competitivo fuera de la
UE sobre Merchant Center y quiere hacer lo que hacen las tiendas grandes.

## Que hacen las tiendas grandes (mirado el 16-12 desde EE. UU.)

- **Deejay.de**: precios netos (14,71 € = 17,50 € / 1,19) y selector "Shop for"
  con el pais detectado por defecto y los de la UE marcados "(EU)".
- **HHV**: selector "Versand nach" (pais de envio) y de moneda; precios con IVA
  aleman segun sus condiciones.
- **Juno**: "My Currency" por defecto segun el visitante; quita el IVA
  britanico al pedir para entregas fuera del Reino Unido.
- Hardwax, Decks.de y Rush Hour: la portada no dice nada del IVA.

Conclusion: precio segun el pais del visitante, con un selector de pais a la
vista. Lo primero ya lo hacia la tienda; faltaba el selector.

## Que cambia

- `src/pais.mjs`: el pais sale, por orden, de `?country=` (enlaces del feed),
  del pais elegido en el selector (`localStorage`, `ho_ship_to`), del trace de
  Cloudflare y, si nada responde, España.
- `ShipTo` (App.jsx): selector "Ship to" en el pie y en el carrito, con la nota
  "Prices include VAT" / "Prices without VAT". Al cambiarlo guarda el pais,
  quita `?country=` de la URL y recarga.
- Fuera de la UE, el JSON-LD de la ficha ya montada lleva el precio que se
  pinta (`jsonLdConPrecio`). El HTML servido no cambia: sigue con el precio de
  la UE, que es el del feed.
- No cambian los precios, el feed, el carrito ni el checkout.

## Comprobado en staging

- Desde EE. UU.: selector en "United States · Prices without VAT".
- Eligiendo Spain: se recuerda tras recargar y MB012 pasa a 23,99 € (19,99 €
  sin IVA).

## Queda abierto

- Merchant Center: la URL normal sigue dependiendo del pais del visitante
  (ahora con selector visible). El enlace del feed (`?country=ES`) muestra
  siempre el precio de la UE. Decision asumida por Eduardo.
