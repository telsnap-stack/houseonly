# 2026-12-17 — La primera pasada USD/GBP dejó 250 precios sin escribir

A las 06:00 UTC Shopify rechazó un lote de GBP (`Throttled`, sin cupo de API).
El resto se escribió: USD 1.945 de 1.945, GBP 1.695 de 1.945. No hubo corte. Esos
250 discos salieron en Reino Unido con el redondeo de Shopify (0,01 £ o 1,01 £
más). La siguiente pasada completa sola lo que falte.

Cambios:

- **Reintento** (`lib/shopify-cupo.ts`): espera lo que indica Shopify (puntos que
  faltan / puntos por segundo, o `Retry-After`); sin dato, 1 s doblando. Hasta 5
  intentos por llamada, 30 s por espera y 5 minutos por pasada. Agotados, apunta
  el error y sigue con el lote siguiente. Los webhooks no esperan.
- **Cron propio a las 06:30 UTC** (`DIVISA_CRON`). Se descartó dejarla la última
  de las 06:00: compartiría sus 15 minutos y dependería de que acaben las demás.
- **Correo de aviso**: dice cuántos precios faltan, de cuántos y en qué lista. No
  se comprueba a las 06:41, con la pasada quizá en marcha: la primera
  comprobación es a las 07:41. Una pasada nueva que falle avisa siempre, aunque
  ya hubiera salido el correo de la anterior.
