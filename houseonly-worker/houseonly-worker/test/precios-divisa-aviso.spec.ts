import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { avisaPreciosDivisa, AVISO_MARCA_KEY, VIGILADO_DESDE_KEY } from "../src/lib/precios-divisa-aviso";
import { CAMBIO_KEY, PRECIOS_DIVISA_LAST_RUN_KEY } from "../src/lib/precios-divisa";

const KV = (env as any).SYNC_STATE as KVNamespace;
const entorno = (over: any = {}) => ({ SYNC_STATE: KV, RESEND_API_KEY: "prueba", ...over }) as any;
const H = 3600e3, AHORA = Date.parse("2026-12-20T12:41:00Z");
const listas = { USD: { existe: true }, GBP: { existe: true } };
const pasada = (horas: number, over: any = { ok: true, listas }) =>
	KV.put(PRECIOS_DIVISA_LAST_RUN_KEY, JSON.stringify({ at: new Date(AHORA - horas * H).toISOString(), ...over }));

let correos: any[]; let estado: number;
beforeEach(async () => {
	correos = []; estado = 200;
	for (const k of [AVISO_MARCA_KEY, VIGILADO_DESDE_KEY, PRECIOS_DIVISA_LAST_RUN_KEY]) await KV.delete(k);
	await KV.put(CAMBIO_KEY, JSON.stringify({ USD: 1.08, GBP: 0.85 }));
	await KV.put("meta:sync_alert_to", "avisos@example.com");
	vi.stubGlobal("fetch", vi.fn(async (_u: string, i: any) => { correos.push(JSON.parse(i.body)); return new Response("{}", { status: estado }); }));
});
afterEach(() => vi.unstubAllGlobals());

describe("aviso de la pasada de precios USD/GBP", () => {
	it("si va bien, no hay correo, ni a las 47 h", async () => {
		await pasada(47);
		expect((await avisaPreciosDivisa(entorno(), AHORA)).motivos).toEqual([]);
		expect(correos).toEqual([]);
	});
	it("mas de 48 h sin correr: un correo desde alerts@, y solo uno al dia", async () => {
		await pasada(49);
		expect((await avisaPreciosDivisa(entorno(), AHORA)).enviado).toBe(true);
		expect((await avisaPreciosDivisa(entorno(), AHORA + H)).enviado).toBe(false);
		expect(correos).toHaveLength(1);
		expect(correos[0]).toMatchObject({ from: "House Only <alerts@houseonly.store>", to: "avisos@example.com" });
		expect(correos[0].html).toMatch(/48 horas/);
	});
	it("pasada con error, entera o de una lista", async () => {
		await pasada(1, { ok: false, error: "Admin API: <caida>" });
		await avisaPreciosDivisa(entorno(), AHORA);
		expect(correos[0].html).toContain("Admin API: &lt;caida&gt;");
		await KV.delete(AVISO_MARCA_KEY);
		await pasada(1, { ok: false, listas, errores: ["GBP: el cambio salta"] });
		await avisaPreciosDivisa(entorno(), AHORA);
		expect(correos[1].html).toContain("GBP: el cambio salta");
	});
	it("dice cuantos precios faltan y en que lista (el caso del 2026-12-17)", async () => {
		await pasada(1, { ok: false, errores: ["GBP: Throttled"], listas: {
			USD: { existe: true, pendientes: 1945, escritos: 1945 }, GBP: { existe: true, pendientes: 1945, escritos: 1695 } } });
		const { motivos } = await avisaPreciosDivisa(entorno(), AHORA);
		expect(motivos).toEqual(['Lista "GBP (,99)": faltan 250 de 1945 precios por escribir (error de Shopify: Throttled).']);
		expect(correos[0].html).toContain("faltan 250 de 1945");
	});
	it("con la pasada de las 06:30 en marcha no avisa; si luego falla, avisa a las 07:41", async () => {
		const d = (hhmm: string, dia = 20) => Date.parse(`2026-12-${dia}T${hhmm}:00Z`);
		const guarda = (at: number, over: any) => KV.put(PRECIOS_DIVISA_LAST_RUN_KEY, JSON.stringify({ at: new Date(at).toISOString(), listas, ...over }));
		// Ayer fallo y se aviso a media mañana: esa marca aun no ha caducado.
		await guarda(d("06:30", 19), { ok: false, errores: ["GBP: ayer"] });
		expect((await avisaPreciosDivisa(entorno(), d("09:41", 19))).enviado).toBe(true);
		// Hoy a las 06:41 en KV sigue lo de ayer: nada, ni aunque la marca no estuviera.
		const marca = (await KV.get(AVISO_MARCA_KEY))!;
		await KV.delete(AVISO_MARCA_KEY);
		expect((await avisaPreciosDivisa(entorno(), d("06:41"))).enviado).toBe(false);
		await KV.put(AVISO_MARCA_KEY, marca);
		// La de hoy acaba mal: correo en la comprobacion siguiente, y solo uno.
		await guarda(d("06:30"), { ok: false, errores: ["GBP: hoy"] });
		expect((await avisaPreciosDivisa(entorno(), d("07:41"))).enviado).toBe(true);
		expect((await avisaPreciosDivisa(entorno(), d("08:41"))).enviado).toBe(false);
		expect(correos).toHaveLength(2);
		expect(correos[1].html).toContain("GBP: hoy");
	});
	it("una lista que ya tenia precios desaparece de Shopify", async () => {
		await pasada(1, { ok: true, listas: { USD: { existe: true }, GBP: { existe: false } } });
		expect((await avisaPreciosDivisa(entorno(), AHORA)).motivos).toHaveLength(1);
		expect(correos[0].html).toContain("GBP (,99)");
	});
	it("sin ninguna pasada todavia, espera 48 h antes de avisar", async () => {
		expect((await avisaPreciosDivisa(entorno(), AHORA)).enviado).toBe(false);
		expect((await avisaPreciosDivisa(entorno(), AHORA + 49 * H)).enviado).toBe(true);
	});
	it("al arreglarse, el siguiente fallo vuelve a avisar; si Resend falla, reintenta", async () => {
		await pasada(49);
		estado = 500;
		expect((await avisaPreciosDivisa(entorno(), AHORA)).error).toMatch(/resend 500/);
		estado = 200;
		expect((await avisaPreciosDivisa(entorno(), AHORA + H)).enviado).toBe(true);
		await pasada(0);
		await avisaPreciosDivisa(entorno(), AHORA + 2 * H);
		expect(await KV.get(AVISO_MARCA_KEY)).toBeNull();
	});
	it("staging no avisa", async () => {
		await pasada(99);
		expect((await avisaPreciosDivisa(entorno({ EU_PRICES_DRY: "1" }), AHORA)).motivos).toEqual([]);
	});
});
