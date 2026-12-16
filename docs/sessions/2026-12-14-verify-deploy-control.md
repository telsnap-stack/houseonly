# 2026-12-14 — verify-deploy: el control de rutas daba un falso fallo

Tras desplegar el #241, `verify-deploy.sh` acabó con "faltan 1" sin que faltase
ninguna ruta: lo que fallaba era la acción de control.

Un GET con una acción desconocida cae en el buscador de portadas (final de
`fetch` en `src/index.ts`) con título y artista vacíos. El script contaba con
que esa búsqueda no diera nada, y hoy Deezer devuelve un disco cualquiera ("- (Deluxe)", de Ed Sheeran).
El script esperaba exactamente `{"imageUrl":""}`, así que daba la ruta falsa por
existente, y **tampoco habría visto una ruta real ausente**.

Arreglado: vale como fallback cualquier respuesta cuya única clave sea
`imageUrl`. El mensaje ya no dice "faltan N" cuando lo que falla es el control.

## Pendiente para el PR semanal (worker, no urgente)

- **Un GET con acción desconocida no debe caer en el buscador de portadas con
  título y artista vacíos**: que devuelva `{"imageUrl":""}` sin llamar a Deezer
  (ni a Spotify ni a iTunes). Hoy cada acción mal escrita gasta llamadas externas
  y contesta con la portada de otro disco. Con `ean` sí hay que seguir buscando.
  Con test. `verify-deploy.sh` ya acepta las dos respuestas.
