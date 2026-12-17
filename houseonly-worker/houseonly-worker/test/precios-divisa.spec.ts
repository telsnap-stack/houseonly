import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import * as shopifyAdmin from "../src/lib/shopify-admin";
import { precioDivisa, eligeCambio, syncPreciosDivisa, DIVISA_CRON, fijaDivisasDeProducto, CAMBIO_KEY } from "../src/lib/precios-divisa";
import { conReintentos, esperaDeShopify, INTENTOS } from "../src/lib/shopify-cupo";
import wrangler from "../wrangler.jsonc?raw";

vi.mock("../src/lib/shopify-admin", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/shopify-admin")>();
	return { ...actual, shopifyAdminGraphQL: vi.fn() };
});

const kv = (over: any = {}) => ({ SYNC_STATE: (env as any).SYNC_STATE, ...over });
const V = (n: number, price: string, isGiftCard = false) => ({ id: `gid://shopify/ProductVariant/${n}`, sku: `S${n}`, price, product: { isGiftCard } });

/** Shopify de mentira: guarda lo que se escribe. */
function tienda(o: { conListas?: boolean; usd?: string; moneda?: string; fijos?: Record<string, string>; variantes?: any[] } = {}) {
	const escrito: any[] = [];
	vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockImplementation(async (_e: any, q: string, v: any) => {
		const pagina = { hasNextPage: false, endCursor: null };
		if (q.includes("listasDivisa")) return { data: { priceLists: { nodes: o.conListas === false ? [] : [
			{ id: "UE", name: "UE - IVA incluido (,99)", currency: "EUR" }, { id: "L-USD", name: "USD (,99)", currency: "USD" }, { id: "L-GBP", name: "GBP (,99)", currency: "GBP" }] } } };
		if (q.includes("cambioDivisa")) return { data: { productByIdentifier: { variants: { nodes: [
			{ price: "25.00", USD: { price: { amount: "27.22", currencyCode: "USD" } }, GBP: { price: { amount: "21.36", currencyCode: "GBP" } } },
			{ price: "100.00", USD: { price: { amount: o.usd ?? "108.87", currencyCode: o.moneda ?? "USD" } }, GBP: { price: { amount: "85.44", currencyCode: "GBP" } } }] } } } };
		if (q.includes("variantesDivisa")) return { data: { productVariants: { pageInfo: pagina, nodes: o.variantes ?? [V(1, "13.99"), V(2, "11.99"), V(3, "16.99"), V(9, "25.00", true)] } } };
		if (q.includes("fijosDivisa")) return { data: { priceList: { prices: { pageInfo: pagina, nodes: Object.entries(v.id === "L-USD" ? o.fijos ?? {} : {}).map(([n, amount]) => ({ price: { amount }, variant: { id: `gid://shopify/ProductVariant/${n}` } })) } } } };
		if (q.includes("productoDivisa")) return { data: { product: { isGiftCard: false, variants: { nodes: [V(1, "13.99")] } } } };
		if (q.includes("divisaAdd")) { escrito.push(...v.prices.map((p: any) => `${v.priceListId} ${p.variantId.split("/").pop()} ${p.price.amount} ${p.price.currencyCode}`)); return { data: { priceListFixedPricesAdd: { userErrors: [] } } }; }
		throw new Error("consulta no esperada: " + q);
	});
	return escrito;
}

beforeEach(async () => { await (env as any).SYNC_STATE.delete(CAMBIO_KEY); });

describe("precioDivisa", () => {
	it("base x cambio al ,99 mas cercano", () => {
		expect(precioDivisa("13.99", 1.0887)).toBe(14.99); // 15,23
		expect(precioDivisa("11.99", 1.0887)).toBe(12.99); // 13,05
		expect(precioDivisa("16.99", 1.0887)).toBe(18.99); // 18,50
		expect(precioDivisa("13.99", 0.8544)).toBe(11.99); // 11,95
		expect(precioDivisa("0.40", 1)).toBe(0.99);
	});
	it("sin base o sin cambio, null", () => {
		expect(precioDivisa("0", 1.1)).toBeNull();
		expect(precioDivisa("13.99", NaN)).toBeNull();
	});
});

describe("eligeCambio", () => {
	it("menos de un 1 % no mueve los precios; un 1 % o mas, si", () => {
		expect(eligeCambio(undefined, 1.08)).toEqual({ cambio: 1.08 });
		expect(eligeCambio(1.08, 1.085)).toEqual({ cambio: 1.08 });
		expect(eligeCambio(1.08, 1.1)).toEqual({ cambio: 1.1 });
	});
	it("un salto de mas del 15 % no se aplica", () => {
		expect(eligeCambio(1.08, 10.8).error).toMatch(/salta/);
	});
});

describe("syncPreciosDivisa", () => {
	it("escribe cada lista en su moneda, salta lo que ya esta bien y la tarjeta regalo", async () => {
		const escrito = tienda({ fijos: { 1: "14.99", 2: "13.99" } });
		const r = await syncPreciosDivisa(kv(), { apply: true });
		expect(r.ok).toBe(true);
		expect(escrito).toEqual(["L-USD 2 12.99 USD", "L-USD 3 18.99 USD", "L-GBP 1 11.99 GBP", "L-GBP 2 9.99 GBP", "L-GBP 3 14.99 GBP"]);
		expect(await (env as any).SYNC_STATE.get(CAMBIO_KEY, "json")).toEqual({ USD: 1.0887, GBP: 0.8544 });
	});
	it("sin listas en Shopify no escribe, y en dry enseña los precios", async () => {
		const escrito = tienda({ conListas: false });
		await syncPreciosDivisa(kv(), { apply: true });
		const r = await syncPreciosDivisa(kv(), { apply: false });
		expect(escrito).toEqual([]);
		expect(r.listas.USD.existe).toBe(false);
		expect(r.listas.USD.muestra[0]).toMatchObject({ sku: "S1", despues: "14.99" });
	});
	it("staging (EU_PRICES_DRY) no escribe aunque se pida", async () => {
		const escrito = tienda();
		expect((await syncPreciosDivisa(kv({ EU_PRICES_DRY: "1" }), { apply: true })).apply).toBe(false);
		expect(escrito).toEqual([]);
	});
	it("cambio disparado o en otra moneda: esa lista no se toca y queda el error", async () => {
		await (env as any).SYNC_STATE.put(CAMBIO_KEY, JSON.stringify({ USD: 1.08, GBP: 0.85 }));
		let escrito = tienda({ usd: "1088.7" });
		let r = await syncPreciosDivisa(kv(), { apply: true });
		expect(r.ok).toBe(false);
		expect(escrito.some(x => x.startsWith("L-USD"))).toBe(false);
		escrito = tienda({ moneda: "EUR" });
		r = await syncPreciosDivisa(kv(), { apply: true });
		expect(r.errores[0]).toMatch(/USD/);
		expect(escrito.some(x => x.startsWith("L-USD"))).toBe(false);
	});
});

describe("fijaDivisasDeProducto (webhooks)", () => {
	it("usa el cambio aplicado; sin el, nada", async () => {
		const escrito = tienda();
		expect(await fijaDivisasDeProducto(kv(), "7")).toBe(0);
		await (env as any).SYNC_STATE.put(CAMBIO_KEY, JSON.stringify({ USD: 1.0887, GBP: 0.8544 }));
		await fijaDivisasDeProducto(kv(), "7");
		expect(escrito).toEqual(["L-USD 1 14.99 USD", "L-GBP 1 11.99 GBP"]);
	});
	it("nunca lanza", async () => {
		await (env as any).SYNC_STATE.put(CAMBIO_KEY, JSON.stringify({ USD: 1.0887 }));
		vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockRejectedValue(new Error("caido"));
		expect(await fijaDivisasDeProducto(kv(), "7")).toBe(0);
	});
});

describe("Shopify sin cupo (Throttled)", () => {
	// Faltan 800 puntos a 100 por segundo: 8 s, mas medio de margen.
	const throttled = { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
		extensions: { cost: { requestedQueryCost: 1000, throttleStatus: { maximumAvailable: 2000, currentlyAvailable: 200, restoreRate: 100 } } } };
	/** La tienda de siempre, pero la lista `id` rechaza sus `veces` primeras escrituras. */
	function sinCupo(id: string, veces: number, variantes?: any[]) {
		const escrito = tienda({ variantes });
		const mock = vi.mocked(shopifyAdmin.shopifyAdminGraphQL);
		const normal = mock.getMockImplementation()!;
		let quedan = veces;
		mock.mockImplementation(async (e: any, q: string, v: any) =>
			q.includes("divisaAdd") && v.priceListId === id && quedan-- > 0 ? throttled : normal(e, q, v));
		const esperas: number[] = [];
		return { escrito, esperas, consulta: conReintentos(async ms => { esperas.push(ms); }) };
	}
	it("espera lo que dice Shopify, reintenta el lote y no falta ningun precio", async () => {
		const { escrito, esperas, consulta } = sinCupo("L-GBP", 2);
		const r = await syncPreciosDivisa(kv(), { apply: true }, consulta);
		expect(r.ok).toBe(true);
		expect(esperas).toEqual([8500, 8500]);
		expect(escrito.filter(x => x.startsWith("L-GBP"))).toHaveLength(3);
	});
	it("agotados los intentos, apunta el error y sigue con el lote siguiente", async () => {
		const { escrito, esperas, consulta } = sinCupo("L-USD", INTENTOS, Array.from({ length: 260 }, (_, i) => V(i + 1, "13.99")));
		const r = await syncPreciosDivisa(kv(), { apply: true }, consulta);
		expect(esperas).toHaveLength(INTENTOS - 1);
		expect(r.errores).toEqual(["USD: Throttled"]);
		expect(r.listas.USD).toMatchObject({ pendientes: 260, escritos: 10 });
		expect(r.listas.GBP).toMatchObject({ pendientes: 260, escritos: 260 });
		expect(escrito).toHaveLength(270);
	});
	it("la espera total de la pasada tiene tope", async () => {
		vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockResolvedValue({ ...throttled, extensions: undefined });
		let total = 0;
		const consulta = conReintentos(async ms => { total += ms; });
		for (let i = 0; i < 100; i++) await consulta({} as any, "q");
		expect(total).toBeLessThanOrEqual(5 * 60_000);
	});
	it("429 con Retry-After; sin dato, 1 s doblando; nunca mas de 30 s", async () => {
		expect(esperaDeShopify(null, "2", 1)).toBe(2500);
		expect([1, 2, 3].map(n => esperaDeShopify({}, null, n))).toEqual([1000, 2000, 4000]);
		expect(esperaDeShopify(null, "600", 1)).toBe(30_000);
		vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockReset()
			.mockRejectedValueOnce(Object.assign(new Error("429"), { status: 429, retryAfter: "2" })).mockResolvedValueOnce({ data: 1 });
		const esperas: number[] = [];
		expect(await conReintentos(async ms => { esperas.push(ms); })({} as any, "q")).toEqual({ data: 1 });
		expect(esperas).toEqual([2500]);
	});
	it("otro error no se reintenta", async () => {
		const mock = vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockReset().mockRejectedValue(new Error("caido"));
		await expect(conReintentos()({} as any, "q")).rejects.toThrow("caido");
		expect(mock).toHaveBeenCalledTimes(1);
	});
});

it("el cron de la pasada esta en wrangler.jsonc, en produccion y en staging", () => {
	expect(wrangler.split(`"${DIVISA_CRON}"`)).toHaveLength(3);
});
