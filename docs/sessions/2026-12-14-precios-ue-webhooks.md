# 2026-12-14 — Precio fijo de la UE al crear un producto o cambiar su precio

## Por qué

Los 8 discos de la factura Subwax F264893 entraron a las 14:47 UTC y salieron en
la tienda a base × 1,21 sin redondear (14,99 → 18,14). A DSS001 y GABUWAX04 se
les cambió el precio base y el de la UE se quedó con el valor viejo. La pasada
diaria del PR #236 funcionaba (06:00 UTC de hoy: 1.884 variantes, 0 pendientes);
el hueco era **todo lo que pasa entre una pasada y la siguiente**.

## Qué cambia (worker)

La regla es la misma función, `precioUE()` de `lib/eu-prices.ts`.

- **Alta**: `products/create` (la suscripción que ya existía) pone también el
  precio de la UE, antes de los filtros de Discogs: vale para cualquier origen.
- **Cambio de precio**: ruta nueva `?action=webhook-shopify-product-update`. La
  suscripción a `products/update` **no existía**; se crea con
  `scripts/register-products-update-webhook.mjs --commit`, DESPUÉS de desplegar.
  Discogs y eBay no pasan por esta ruta.
- **Avisos que no son del precio** (venta, stock, tags): `products/update` sale
  sin llamar a Shopify. Compara el precio del aviso con el último ya resuelto,
  guardado en KV: `eu_prices:base` (mapa entero, lo escribe cada pasada, también
  en dry) y `eu_prices:base:{productId}` (lo escribe el webhook). Si el disco aún
  no está en ninguno, cuesta una lectura, una vez. **Hay que correr
  `eu-prices-sync` antes de suscribir**, para que el mapa exista.
- **Sin bucle**: escribir en la lista de precios no toca el `updatedAt` del
  producto (el 10-12 se escribieron 1.880 precios tras las 16:38 y 1.873
  productos seguían con fecha anterior a las 16:40). Y si algún día disparase un
  aviso, traería el mismo precio base y saldría por el punto anterior, también
  cuando el precio de la UE no llega a cuadrar.
- Límite conocido: KV tarda hasta ~60 s en verse en otra ubicación. Un precio
  cambiado y devuelto al valor anterior en menos de ese rato puede quedarse con
  el de la UE intermedio hasta la pasada diaria.
- Los dos releen el precio base en Shopify (los webhooks pueden llegar
  desordenados) y solo escriben si el precio de la UE es distinto.
- **Pasada diaria**: compara contra los precios FIJOS de la lista (antes, contra
  el precio que ve el comprador), distingue `sin_fijo` / `desfasados` y escribe
  500 como mucho por pasada, primero los activos. `eu-prices-sync` a mano no
  tiene tope; en dry devuelve la lista entera en `cambios`.
- **Staging** comparte tienda con prod: `EU_PRICES_DRY=1` le impide escribir.

Fallos: `meta:eu_prices_last_run` (diaria) y `meta:eu_prices_webhook_error`
(último fallo de un webhook; lo corrige la diaria).

## De la documentación de Shopify (2026-04)

- `priceListFixedPricesAdd` sustituye el precio fijo que hubiera; 250 por llamada.
- `products/update` salta cuando un producto "is updated, ordered, or variants
  are added, removed or updated": también con ventas. `includeFields` (id y
  precio) ayuda: descarta avisos idénticos seguidos.
- Respuesta en menos de 5 s; 8 reintentos en 4 h y, tras 8 fallos seguidos,
  **Shopify borra la suscripción**. Por eso se contesta 200 y se trabaja aparte.

## Dry-run sobre el catálogo real (14-12, solo lectura)

1.892 variantes: 1.888 entran, **0 sin precio fijo y 0 desfasadas**. Fuera: 3 de
la tarjeta regalo y PFR36 (no gravado). No había nada que aplicar.

## Cierre

#241 en producción (versión `8051ccc9`, HEAD `f93f766`; la anterior, `439f6c08`).
Mapa `eu_prices:base` creado y comprobado contra la tienda: 1.892 de 1.892, sin
diferencias. Después, suscripción a `products/update` creada
(`gid://shopify/WebhookSubscription/2447793324416`; campos id y precio).

## Pendiente

1. Comprobar el primer cambio de precio real.
2. El HTML prerenderizado sigue llevando el precio del último build de Pages.
