# 2026-12-16 · JSON-LD de las fichas: envío y devoluciones

## Por qué

Search Console avisó el 16-12 de dos cosas, las dos no críticas:

- **Merchant listings**: a `offers` le faltan `shippingDetails` y
  `hasMerchantReturnPolicy`. Se arregla aquí.
- **Product snippets**: faltan `review` y `aggregateRating`. No se toca: la
  tienda no tiene reseñas y no se inventan.

## Qué cambia

- `src/policies.mjs`: `SHIPPING_ZONES`, `SHIPPING_HANDLING_DAYS`, `RETURN_DAYS`
  y las funciones `shippingDetailsLd(pesoKg)` y `returnPolicyLd()`.
- `scripts/prerender.mjs`: la consulta trae `weight` y `weightUnit` de la
  variante; el JSON-LD de cada ficha lleva la devolución siempre y el envío
  solo si el disco está en stock, no es pre-order y pesa hasta 0,675 kg.

Las cifras salen del perfil de envío de Shopify (tarifa más barata de cada
zona, primer tramo de peso) y de `/returns` (14 días, por correo, la vuelta la
paga el cliente). Zonas: España, UE (26), GB/CH/NO, US/CA. Resto del mundo no
se enumera.

**Son una copia a mano**: si cambian las tarifas en Shopify o las políticas,
hay que cambiar `SHIPPING_ZONES` a la vez.

## Pendiente de decidir (Eduardo)

- España: la tarifa de 7,87 € del checkout se llama "Correos de España no
  Tracking (5-15 días)". `/shipping` dice "Spain: €7.87, 3–7 business days" y
  "always with tracking". El JSON-LD usa lo del checkout (5–15 días). Hay que
  dejar las tres cosas diciendo lo mismo.
- Canarias tiene tarifa propia (40 €) y el JSON-LD anuncia 7,87 € para todo ES.
