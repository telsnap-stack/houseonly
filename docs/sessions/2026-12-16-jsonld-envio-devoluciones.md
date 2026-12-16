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

## Decidido (Eduardo, 16-12)

- España: el envío de 7,87 € va **con tracking, 3–7 días hábiles**, como dice
  `/shipping`. El JSON-LD lo anuncia así.

## Hecho después del PR #245 (16-12)

- Shopify: los cinco tramos de la tarifa barata de España se llaman ahora
  "Correos de España con tracking (3-7 días)" (antes "no Tracking (5-15
  días)"). Precios y tramos de peso, sin cambios.
- Canarias: línea nueva en la política de envío de Shopify ("Canary Islands —
  from €40 · 2–4 business days plus customs"). Se editó desde el admin: la API
  no tiene el scope `write_legal_policies`.
- Canarias no va en el JSON-LD y no se puede poner: Google solo admite regiones
  dentro de un país (`addressRegion`) en EE. UU., Australia y Japón, y códigos
  postales en Australia, Canadá y EE. UU. El marcado anuncia 7,87 € para todo
  ES; el checkout cobra 40 € en Las Palmas y Santa Cruz de Tenerife.

## Auditoría para Merchant Center (16-12, tras el segundo rechazo)

Google mantuvo la suspensión por Misrepresentation (revisión pedida el 10-12).
Siguiente revisión posible: 23-12.

- Merchant Center: envíos corregidos con las tarifas y plazos de Shopify
  (Europe pasó de 16–33 a 4–8 días; política nueva "Rest of Europe" para NO, CH
  y GB). Devoluciones ya cuadraban. Cerrada la cuenta duplicada "Telsnap S.L."
  (5808794393), vacía y con la misma web.
- Caso abierto con soporte de Google por el formulario de contacto.
- Teléfono verificado en Merchant Center: Google lo pide; Eduardo no quiere su
  móvil público. Sin hacer.
- Recorrido de compra (ES): feed 14,99 = ficha 14,99 = checkout 14,99; envío
  7,87 "Correos de España con tracking (3-7 días)"; IVA incluido. Cuadra.
- La wishlist guardaba el precio del día en que se añadió el disco (11,99
  donde la ficha dice 14,99). Ahora pide el precio de hoy al abrirse
  (`fetchPreciosWishlist`); los discos sin `shopifyHandle` no se refrescan.
- El carrito decía "CARD · PAYPAL · CRYPTO" y el checkout no acepta cripto
  (tarjeta, Apple Pay, PayPal, Bizum, Klarna). Corregido en este PR.

- El checkout decía "Ships next business day" y /shipping "1–3 business days".
  En Shopify (Settings → Shipping and delivery → Delivery estimates) el
  Fulfillment time pasó de "Next business day" a Custom, 3 business days.
