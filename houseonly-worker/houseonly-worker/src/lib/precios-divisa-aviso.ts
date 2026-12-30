// Aviso por correo si la pasada diaria de precios en USD y GBP
// (lib/precios-divisa.ts) falla o lleva mas de 48 h sin correr.
//
// Se mira cada hora desde el cron de la bandeja de escucha (:41) y NO desde el
// cron diario: si el diario deja de correr, desde alli no avisaria nadie.
//
// Motivos:
//   - la ultima pasada acabo con error;
//   - lleva mas de 48 h sin correr (o se corto a medias: no deja resultado);
//   - una lista que ya tenia precios no aparece en Shopify (borrada o con otro
//     nombre): la pasada la salta sin error y los precios se quedarian viejos.
//
// De 06:30 a 07:30 UTC no se mira: la pasada (DIVISA_CRON, 15 minutos como
// mucho) puede estar en marcha y en KV seguiria el resultado de la anterior. La
// primera comprobacion tras cada pasada es la de las 07:41.
//
// Un correo al dia mientras siga mal, y otro si falla una pasada nueva. Va al mismo destinatario que los avisos
// de Discogs (KV meta:sync_alert_to). La marca se pone DESPUES de que Resend
// acepte el correo: si falla el envio, se reintenta a la hora siguiente.

import type { EuPricesEnv } from './eu-prices';
import { CAMBIO_KEY, PRECIOS_DIVISA_LAST_RUN_KEY } from './precios-divisa';

export const SIN_CORRER_MS = 48 * 60 * 60 * 1000;
export const AVISO_MARCA_KEY = 'alerted:precios-divisa';
/** Desde cuando se vigila, por si todavia no ha corrido nunca. */
export const VIGILADO_DESDE_KEY = 'precios_divisa:vigilado_desde';
const MARCA_TTL = 24 * 60 * 60 - 10 * 60; // algo menos de un dia: el cron no es exacto
const FROM = 'House Only <alerts@houseonly.store>';
const REPLY_TO = 'no-reply@houseonly.store';

/** ¿Puede estar la pasada en marcha? Va con DIVISA_CRON ('30 6 * * *'). */
const enMarcha = (ahora: number) => { const d = new Date(ahora); const m = d.getUTCHours() * 60 + d.getUTCMinutes(); return m >= 390 && m < 450; };

type AvisoEnv = EuPricesEnv & { RESEND_API_KEY?: string };

/** Que va mal, en frases para el correo; [] si todo va bien. */
export function motivosDeAviso(last: any, cambios: Record<string, number> | null, desde: string, ahora: number): string[] {
  const m: string[] = [];
  const ultima = Date.parse(last?.at ?? desde);
  if (!(ahora - ultima <= SIN_CORRER_MS)) {
    m.push(last?.at ? `Lleva más de 48 horas sin correr. Última pasada: ${last.at}.` : 'No ha corrido nunca en las últimas 48 horas.');
  }
  if (last && last.ok === false) {
    // Por lista, cuantos precios se han quedado sin escribir y por que.
    const errores: string[] = (last.errores || []).map(String);
    for (const [divisa, l] of Object.entries<any>(last.listas || {})) {
      const faltan = (l?.pendientes || 0) - (l?.escritos || 0);
      if (!(faltan > 0)) continue;
      const suyos = errores.filter(e => e.startsWith(`${divisa}: `));
      for (const e of suyos) errores.splice(errores.indexOf(e), 1);
      const causas = [...new Set(suyos.map(e => e.slice(divisa.length + 2)))].join('; ').slice(0, 300);
      m.push(`Lista "${divisa} (,99)": faltan ${faltan} de ${l.pendientes} precios por escribir${causas ? ` (error de Shopify: ${causas})` : ''}.`);
    }
    m.push(...errores.slice(0, 5).map(e => `La última pasada falló: ${e.slice(0, 300)}`));
    if (last.error) m.push(`La última pasada se paró antes de terminar y no se sabe cuántos precios faltan: ${String(last.error).slice(0, 300)}`);
    if (!m.length) m.push('La última pasada falló.');
  }
  if (last?.ok) for (const divisa of Object.keys(cambios || {})) {
    if (!last.listas?.[divisa]?.existe) m.push(`No encuentro en Shopify la lista de precios "${divisa} (,99)": sus precios no se actualizan.`);
  }
  return m;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Nunca lanza. */
export async function avisaPreciosDivisa(env: AvisoEnv, ahora = Date.now()): Promise<{ motivos: string[]; enviado: boolean; error?: string }> {
  const out = { motivos: [] as string[], enviado: false } as { motivos: string[]; enviado: boolean; error?: string };
  if (env.EU_PRICES_DRY === '1') return out; // staging no escribe precios
  if (enMarcha(ahora)) return out;
  try {
    const [last, cambios, marca] = await Promise.all([
      env.SYNC_STATE.get<any>(PRECIOS_DIVISA_LAST_RUN_KEY, 'json'),
      env.SYNC_STATE.get<Record<string, number>>(CAMBIO_KEY, 'json'),
      env.SYNC_STATE.get(AVISO_MARCA_KEY),
    ]);
    let desde = new Date(ahora).toISOString();
    if (!last) {
      const guardado = await env.SYNC_STATE.get(VIGILADO_DESDE_KEY);
      if (guardado) desde = guardado;
      else await env.SYNC_STATE.put(VIGILADO_DESDE_KEY, desde);
    }
    out.motivos = motivosDeAviso(last, cambios, desde, ahora);
    if (!out.motivos.length) {
      if (marca) await env.SYNC_STATE.delete(AVISO_MARCA_KEY); // arreglado: el proximo fallo avisa enseguida
      return out;
    }
    // Ya avisado, salvo que desde aquel correo haya fallado otra pasada.
    if (marca && !(Date.parse(last?.at) > Date.parse(marca))) return out;
    const to = ((await env.SYNC_STATE.get('meta:sync_alert_to')) || '').trim();
    if (!to || !env.RESEND_API_KEY) throw new Error(to ? 'falta RESEND_API_KEY' : 'falta meta:sync_alert_to');
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.RESEND_API_KEY}` },
      body: JSON.stringify({
        from: FROM, to, reply_to: REPLY_TO,
        subject: 'Precios USD/GBP: la pasada diaria no va bien',
        html: `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.45">`
          + `<ul>${out.motivos.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`
          + `<p>La tienda sigue vendiendo: los discos que faltan conservan su último precio fijo o, si no tenían, el convertido por Shopify. La pasada siguiente (06:30 UTC) vuelve a intentarlo. Un correo al día mientras siga así.</p></div>`,
      }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}: ${(await r.text()).slice(0, 160)}`);
    out.enviado = true;
    await env.SYNC_STATE.put(AVISO_MARCA_KEY, new Date(ahora).toISOString(), { expirationTtl: MARCA_TTL });
  } catch (e: any) {
    out.error = e?.message || String(e);
    console.error('aviso precios-divisa', JSON.stringify(out));
  }
  return out;
}
