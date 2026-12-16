// ── URL REPETIDAS: EL SEGUNDO DISCO LLEVA EL CATALOGO EN EL SLUG ────
//
// El slug es artista-titulo, y dos ediciones del mismo disco daban la misma URL:
// solo una tenia pagina. La que llega despues recibe el tag `slug:catalogo`, y
// con el su slug acaba en el numero de catalogo (makeSlug, lib/ficha-seo.mjs).
//
// Se guarda en un tag, y no se calcula al vuelo, por dos motivos: la app pinta
// cada disco sin conocer el resto del catalogo, y una URL que dependa de la otra
// edicion cambiaria el dia que esa se archive. Una vez puesto no se quita.
//
// La URL corta se la queda quien ya la tiene publicada (/fichas.json); si no se
// sabe, el id de Shopify mas bajo: el que llego primero.
//
// Corre en el cron diario, antes del feed, del rebuild y de los avisos.
// STAGING ESCRIBE EN LA MISMA TIENDA QUE PROD: alli SLUG_TAGS_DRY=1.

import { shopifyAdminGraphQL, type ShopifyAdminEnv } from './shopify-admin';
import { makeReleaseSlug, repartoDeFichas, TAG_SLUG_CATALOGO, llevaCatalogoEnSlug } from './slug';
import { leeFichas } from './google-feed';

export interface SlugRepetidosEnv extends ShopifyAdminEnv {
  SYNC_STATE: KVNamespace;
  FICHAS_ORIGIN?: string;
  /** '1' = no escribir nunca (staging comparte tienda con prod). */
  SLUG_TAGS_DRY?: string;
}

export const SLUG_REPETIDOS_LAST_RUN_KEY = 'meta:slug_repetidos_last_run';
/** Lo normal son 0 o 1 al dia. Mas que esto es un fallo, no un catalogo: no se escribe nada. */
export const MAX_TAGS_POR_PASADA = 25;

export interface DiscoConSlug { id: string; handle: string; sku: string; slug: string; tags: string[] }

/** Los discos que necesitan el tag: todos los del grupo menos el que se queda la URL corta. */
export function discosPorMarcar(discos: DiscoConSlug[], publicadas: Map<string, string> | null): DiscoConSlug[] {
  return repartoDeFichas(discos).repetidas.flatMap(({ slug, ficha, sinFicha }) => {
    const grupo = [ficha, ...sinFicha];
    const duena = grupo.find(d => d.handle === publicadas?.get(slug)) || ficha;
    // Sin catalogo el tag no cambiaria nada; con el ya puesto, tampoco.
    return grupo.filter(d => d !== duena && d.sku && !llevaCatalogoEnSlug(d.tags));
  });
}

const QUERY = `
  query slugsRepetidos($cursor: String) {
    products(first: 250, after: $cursor, query: "status:active") {
      pageInfo { hasNextPage endCursor }
      nodes { id handle title vendor tags isGiftCard variants(first: 1) { nodes { sku } } }
    }
  }
`;

const TAGS_ADD = `
  mutation slugCatalogo($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
  }
`;

export interface SlugRepetidosResumen {
  ok: boolean; dry: boolean; activos: number; marcados: string[]; pendientes: string[]; errores: string[];
}

async function marca(env: SlugRepetidosEnv): Promise<SlugRepetidosResumen> {
  const discos: DiscoConSlug[] = [];
  let cursor: string | null = null;
  do {
    const r: any = await shopifyAdminGraphQL(env, QUERY, { cursor });
    if (r.errors?.length) throw new Error(`Admin API: ${r.errors[0].message}`);
    for (const n of r.data.products.nodes) {
      if (n.isGiftCard) continue;
      const sku = (n.variants?.nodes?.[0]?.sku || '').trim();
      discos.push({ id: n.id, handle: n.handle, sku, tags: n.tags || [], slug: makeReleaseSlug(n.vendor, n.title, sku, n.tags) });
    }
    cursor = r.data.products.pageInfo.hasNextPage ? r.data.products.pageInfo.endCursor : null;
  } while (cursor);

  const dry = env.SLUG_TAGS_DRY === '1';
  const porMarcar = discosPorMarcar(discos, await leeFichas(env, discos.length));
  const nombres = porMarcar.map(d => d.sku);
  const out: SlugRepetidosResumen = { ok: true, dry, activos: discos.length, marcados: [], pendientes: nombres.slice(0, 50), errores: [] };
  if (porMarcar.length > MAX_TAGS_POR_PASADA) {
    return { ...out, ok: false, errores: [`${porMarcar.length} discos por marcar, mas de ${MAX_TAGS_POR_PASADA}: no se escribe nada`] };
  }
  if (dry) return out;
  for (const d of porMarcar) {
    const r: any = await shopifyAdminGraphQL(env, TAGS_ADD, { id: d.id, tags: [TAG_SLUG_CATALOGO] });
    const err = r.errors?.[0]?.message || r.data?.tagsAdd?.userErrors?.[0]?.message;
    if (err) out.errores.push(`${d.sku}: ${err}`);
    else out.marcados.push(d.sku);
  }
  out.pendientes = nombres.filter(n => !out.marcados.includes(n));
  out.ok = !out.errores.length;
  return out;
}

/** La pasada del cron, con el resultado en KV. Nunca lanza: no puede parar el feed ni los avisos. */
export async function marcaSlugsRepetidos(env: SlugRepetidosEnv): Promise<SlugRepetidosResumen | null> {
  let resumen: SlugRepetidosResumen | null = null;
  let error = '';
  try { resumen = await marca(env); } catch (e: any) { error = e?.message || String(e); }
  await env.SYNC_STATE.put(SLUG_REPETIDOS_LAST_RUN_KEY,
    JSON.stringify({ at: new Date().toISOString(), ...(resumen || { ok: false, error }) })).catch(() => {});
  return resumen;
}
