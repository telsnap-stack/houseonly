// ── SHOPIFY SIN CUPO ("Throttled"): ESPERAR Y REINTENTAR ───────────
//
// El Admin API tiene un cupo de puntos por app que se rellena a un ritmo fijo.
// Si no llega para una llamada, Shopify la rechaza ENTERA antes de ejecutarla
// ("Throttled") y se puede repetir tal cual. La espera sale de su respuesta:
//
//   (coste pedido − puntos que quedan) / puntos por segundo
//
// o de Retry-After si contesta 429. Si no dice nada: 1 s (lo que recomienda
// su documentacion), doblando en cada intento.
//
// Con tope de intentos por llamada y de espera total por pasada (un cron tiene
// 15 minutos). Agotados, devuelve o lanza el error de Shopify, como sin esto.

import { shopifyAdminGraphQL, type ShopifyAdminEnv } from './shopify-admin';

export const INTENTOS = 5;
const ESPERA_MAX_MS = 30_000;
const ESPERA_TOTAL_MS = 5 * 60_000;

export type Consulta = (env: ShopifyAdminEnv, query: string, vars?: any) => Promise<any>;

const sinCupo = (json: any): boolean => Array.isArray(json?.errors) && json.errors.some((e: any) =>
  e?.extensions?.code === 'THROTTLED' || /^throttled$/i.test(String(e?.message || '').trim()));

/** Milisegundos que hay que esperar antes del reintento numero `n` (1, 2…). */
export function esperaDeShopify(json: any, retryAfter: unknown, n: number): number {
  const coste = json?.extensions?.cost;
  const t = coste?.throttleStatus;
  const segundos = Number(retryAfter) > 0
    ? Number(retryAfter)
    : (Number(coste?.requestedQueryCost) - Number(t?.currentlyAvailable)) / Number(t?.restoreRate);
  // Medio segundo de margen. Otra tarea puede gastar el mismo cupo mientras
  // tanto: si vuelve a faltar, el siguiente intento recalcula.
  const ms = Number.isFinite(segundos) && segundos > 0 ? segundos * 1000 + 500 : 1000 * 2 ** (n - 1);
  return Math.min(Math.ceil(ms), ESPERA_MAX_MS);
}

/** `shopifyAdminGraphQL` con reintentos; una instancia por pasada (comparte la espera total). */
export function conReintentos(esperar: (ms: number) => Promise<unknown> = ms => new Promise(r => setTimeout(r, ms))): Consulta {
  let esperado = 0;
  return async (env, query, vars) => {
    for (let n = 1; ; n++) {
      let json: any, error: any;
      try {
        json = await shopifyAdminGraphQL(env, query, vars);
        if (!sinCupo(json)) return json;
      } catch (e: any) {
        if (e?.status !== 429) throw e;
        error = e;
      }
      const ms = esperaDeShopify(json, error?.retryAfter, n);
      if (n >= INTENTOS || esperado + ms > ESPERA_TOTAL_MS) {
        if (error) throw error;
        return json;
      }
      esperado += ms;
      await esperar(ms);
    }
  };
}
