// ── REBUILD DIARIO DE LA WEB ────────────────────────────────────────
//
// El HTML estatico y el JSON-LD de las fichas llevan el precio y el stock del
// momento del build de Pages (scripts/prerender.mjs). Sin un push a main, un
// cambio de precio no llega a lo que lee Google. El cron diario pide un build
// justo despues de la pasada de precios de la UE (lib/eu-prices.ts).
//
// El build lo arranca un Deploy Hook de Pages (rama main): un POST sin cuerpo ni
// credenciales, asi que la URL ES el secreto (`wrangler secret put
// PAGES_DEPLOY_HOOK`). No se escribe nunca en logs ni en KV. Sin ella no se hace
// nada, que es como queda staging.
//
// Cada POST es un build: uno al dia (~30 al mes de los 500 gratis), sin
// reintentos. Si el build falla, Pages sigue sirviendo el anterior.

export interface PagesRebuildEnv {
  SYNC_STATE: KVNamespace;
  PAGES_DEPLOY_HOOK?: string;
}

export const PAGES_REBUILD_LAST_RUN_KEY = 'meta:pages_rebuild_last_run';

export interface PagesRebuild { ok: boolean; status?: number; error?: string }

/** Pide el build y apunta el resultado. Nunca lanza: no puede parar el resto del cron. */
export async function pideRebuild(env: PagesRebuildEnv): Promise<PagesRebuild | null> {
  if (!env.PAGES_DEPLOY_HOOK) return null;
  let out: PagesRebuild;
  try {
    const r = await fetch(env.PAGES_DEPLOY_HOOK, { method: 'POST', signal: AbortSignal.timeout(20000) });
    out = { ok: r.ok, status: r.status };
  } catch (e: any) {
    // Solo el nombre: el mensaje de un fetch fallido puede llevar la URL.
    out = { ok: false, error: e?.name || 'Error' };
  }
  await env.SYNC_STATE.put(PAGES_REBUILD_LAST_RUN_KEY, JSON.stringify({ at: new Date().toISOString(), ...out })).catch(() => {});
  return out;
}
