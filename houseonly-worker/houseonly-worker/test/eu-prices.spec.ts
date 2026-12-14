import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "cloudflare:test";
import * as shopifyAdmin from "../src/lib/shopify-admin";
import {
	precioUE, cambioDeVariante, syncEuPrices, fijaPreciosDeProducto, handleProductUpdateWebhook,
	EU_PRICE_LIST_ID, EU_PRICES_WEBHOOK_ERROR_KEY, EU_PRICES_BASE_KEY, type VarianteEu,
} from "../src/lib/eu-prices";
import { handleProductCreateWebhook } from "../src/lib/sync";
import { lineasConPrecioBase } from "../src/lib/shopify-admin";

vi.mock("../src/lib/shopify-admin", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/shopify-admin")>();
	return { ...actual, shopifyAdminGraphQL: vi.fn() };
});

const variante = (over: Partial<VarianteEu> = {}, mercado?: string): VarianteEu => ({
	id: "gid://shopify/ProductVariant/1",
	price: "17.99",
	taxable: true,
	product: { isGiftCard: false, status: "ACTIVE" },
	contextualPricing: mercado === undefined ? null : { price: { amount: mercado, currencyCode: "EUR" } },
	...over,
});

const kv = (over: any = {}) => ({ SYNC_STATE: (env as any).SYNC_STATE, ...over });

describe("precioUE: base x 1,21 al ,99 mas cercano", () => {
	it("los precios de la tabla que vio Eduardo", () => {
		expect(precioUE(9.99)).toBe(11.99);   // 12,09
		expect(precioUE(12.99)).toBe(15.99);  // 15,72
		expect(precioUE(17.99)).toBe(21.99);  // 21,77
		expect(precioUE(19.99)).toBe(23.99);  // 24,19
		expect(precioUE(33.99)).toBe(40.99);  // 41,13
	});

	it("al mas cercano, no hacia arriba (factura F264893)", () => {
		expect(precioUE(13.99)).toBe(16.99);  // 16,93
		expect(precioUE(14.99)).toBe(17.99);  // 18,14: hacia arriba seria 18,99
		expect(precioUE(15.99)).toBe(18.99);  // 19,35
		expect(precioUE(16.99)).toBe(20.99);  // 20,56
	});

	it("empate hacia arriba, y un ,99 exacto se queda", () => {
		expect(precioUE(10.32)).toBe(12.99);  // 12,49: a 0,50 de los dos
		expect(precioUE(10.74)).toBe(12.99);  // 13,00 -> 12,99
		expect(precioUE(10.735)).toBe(12.99); // 12,99 exacto
	});

	it("acepta cadenas, nunca baja de 0,99 y rechaza lo que no es un precio", () => {
		expect(precioUE("17.99")).toBe(21.99);
		expect(precioUE(0.5)).toBe(0.99);
		expect(precioUE(0.9)).toBe(0.99);
		for (const malo of [0, -5, "x", null, undefined, NaN]) expect(precioUE(malo as any)).toBeNull();
	});
});

describe("cambioDeVariante", () => {
	it("sin precio fijo (mercado = base x 1,21) pide el ,99", () => {
		expect(cambioDeVariante(variante({}, "21.77"))).toEqual({ variantId: "gid://shopify/ProductVariant/1", base: "17.99", antes: "21.77", despues: "21.99", status: "ACTIVE" });
	});
	it("ya esta bien -> nada (Shopify devuelve 21.99 o 21.9900)", () => {
		expect(cambioDeVariante(variante({}, "21.99"))).toBeNull();
		expect(cambioDeVariante(variante({ price: "9.99" }, "11.99"))).toBeNull();
	});
	it("si el base cambia, el precio fijo viejo se corrige", () => {
		expect(cambioDeVariante(variante({ price: "19.99" }, "21.99"))?.despues).toBe("23.99");
	});
	it("tarjetas regalo y variantes no gravadas no entran", () => {
		expect(cambioDeVariante(variante({ price: "25.00", product: { isGiftCard: true } }, "25.0"))).toBeNull();
		expect(cambioDeVariante(variante({ taxable: false }, "17.99"))).toBeNull();
	});
	it("sin precio de mercado se escribe igual", () => {
		expect(cambioDeVariante(variante())?.despues).toBe("21.99");
	});
});

describe("syncEuPrices (pasada diaria)", () => {
	const gql = vi.mocked(shopifyAdmin.shopifyAdminGraphQL);
	const escrituras = () => gql.mock.calls.filter(c => String(c[1]).includes("priceListFixedPricesAdd"));
	const tienda = (nodes: VarianteEu[], fijos: Record<string, string>, userErrors: any[] = []) =>
		gql.mockImplementation(async (_env: any, query: string, vars: any) => {
			if (query.includes("priceListFixedPricesAdd")) return { data: { priceListFixedPricesAdd: { prices: [], userErrors } } };
			// Dos paginas en cada lectura, para que se siga el cursor.
			const pagina = (todos: any[]) => {
				const corte = Math.ceil(todos.length / 2);
				return vars.cursor ? { pageInfo: { hasNextPage: false, endCursor: null }, nodes: todos.slice(corte) }
					: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: todos.slice(0, corte) };
			};
			if (query.includes("euFixedPrices")) return { data: { priceList: { prices: pagina(Object.entries(fijos).map(([id, amount]) => ({ price: { amount }, variant: { id } }))) } } };
			return { data: { productVariants: pagina(nodes) } };
		});
	beforeEach(() => { gql.mockReset(); });

	const catalogo = () => tienda([
		variante({ id: "sin", sku: "SIN1" }),
		variante({ id: "bien" }),
		variante({ id: "gc", price: "25.00", product: { isGiftCard: true } }),
		variante({ id: "viejo", sku: "VIEJO1", price: "33.99" }),
	], { bien: "21.99", viejo: "21.99" });

	it("dry: separa sin precio fijo y desfasados, los lista enteros y no escribe", async () => {
		catalogo();
		const r = await syncEuPrices(kv() as any, { apply: false });
		expect(r).toMatchObject({ ok: true, apply: false, variantes: 4, pendientes: 2, sin_fijo: 1, desfasados: 1, escritos: 0 });
		expect(r.cambios).toEqual([
			expect.objectContaining({ sku: "SIN1", base: "17.99", antes: "", despues: "21.99" }),
			expect.objectContaining({ sku: "VIEJO1", base: "33.99", antes: "21.99", despues: "40.99" }),
		]);
		expect(escrituras()).toHaveLength(0);
	});

	it("apply: un lote a la lista de precios de la UE, en EUR", async () => {
		catalogo();
		expect(await syncEuPrices(kv() as any, { apply: true })).toMatchObject({ ok: true, pendientes: 2, escritos: 2 });
		expect(escrituras()).toHaveLength(1);
		expect(escrituras()[0][2]).toEqual({ priceListId: EU_PRICE_LIST_ID, prices: [
			{ variantId: "sin", price: { amount: "21.99", currencyCode: "EUR" } },
			{ variantId: "viejo", price: { amount: "40.99", currencyCode: "EUR" } },
		] });
	});

	it("sin precio fijo aunque base x 1,21 ya acabe en ,99: se escribe", async () => {
		tienda([variante({ id: "v", price: "4.95" }, "5.99")], {});
		expect(await syncEuPrices(kv() as any, { apply: true })).toMatchObject({ sin_fijo: 1, escritos: 1 });
	});

	it("tope por pasada: escribe max, y primero los activos", async () => {
		tienda([
			variante({ id: "borrador", product: { isGiftCard: false, status: "DRAFT" } }),
			variante({ id: "a1" }), variante({ id: "a2" }),
		], {});
		expect(await syncEuPrices(kv() as any, { apply: true, max: 2 })).toMatchObject({ pendientes: 3, escritos: 2 });
		expect(escrituras()[0][2].prices.map((p: any) => p.variantId)).toEqual(["a1", "a2"]);
	});

	it("staging (EU_PRICES_DRY=1): no escribe ni pidiendo apply", async () => {
		catalogo();
		expect(await syncEuPrices(kv({ EU_PRICES_DRY: "1" }) as any, { apply: true })).toMatchObject({ apply: false, pendientes: 2, escritos: 0 });
		expect(escrituras()).toHaveLength(0);
	});

	it("si la lista de precios no existe, falla sin escribir", async () => {
		gql.mockResolvedValue({ data: { priceList: null } });
		await expect(syncEuPrices(kv() as any, { apply: true })).rejects.toThrow("no existe la lista");
		expect(escrituras()).toHaveLength(0);
	});

	it("userErrors de Shopify -> ok false, y no cuenta el lote como escrito", async () => {
		tienda([variante({ id: "v1" })], {}, [{ field: ["prices"], message: "nope" }]);
		expect(await syncEuPrices(kv() as any, { apply: true })).toMatchObject({ ok: false, escritos: 0, errores: ["nope"] });
	});
});

describe("webhooks de producto: alta y cambio de precio", () => {
	const gql = vi.mocked(shopifyAdmin.shopifyAdminGraphQL);
	const SECRETO = "shpss_test";
	// Una tienda de un disco: el precio de la UE es el fijo o, si no hay, base x 1,21.
	let disco: { base: string; fijo?: string; isGiftCard: boolean; alEscribir?: () => void; mercadoRoto?: boolean };
	const escrituras = () => gql.mock.calls.filter(c => String(c[1]).includes("priceListFixedPricesAdd"));
	const wenv = (over: any = {}) => ({ SHOPIFY_ADMIN_CLIENT_SECRET: SECRETO, WISHLIST: (env as any).WISHLIST, SYNC_STATE: (env as any).SYNC_STATE, ...over }) as any;

	beforeEach(async () => {
		gql.mockReset();
		const K = (env as any).SYNC_STATE as KVNamespace;
		for (const k of (await K.list({ prefix: EU_PRICES_BASE_KEY })).keys) await K.delete(k.name);
		disco = { base: "14.99", isGiftCard: false };
		gql.mockImplementation(async (_e: any, query: string, vars: any) => {
			if (query.includes("priceListFixedPricesAdd")) {
				disco.alEscribir?.(); disco.alEscribir = undefined;
				disco.fijo = vars.prices[0].price.amount;
				return { data: { priceListFixedPricesAdd: { prices: [], userErrors: [] } } };
			}
			if (!query.includes("euPricesProduct")) return { data: {} };
			return { data: { product: { isGiftCard: disco.isGiftCard, status: "ACTIVE", variants: { nodes: [{
				id: "gid://shopify/ProductVariant/1", sku: "EVA015", price: disco.base, taxable: true,
				contextualPricing: { price: { amount: (disco.mercadoRoto ? undefined : disco.fijo) ?? (Number(disco.base) * 1.21).toFixed(2), currencyCode: "EUR" } },
			}] } } } };
		});
	});

	const firma = async (body: string) => {
		const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRETO), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))));
	};
	const aviso = async (accion: string, body: any, hmac?: string) => {
		const raw = JSON.stringify(body);
		return new Request(`https://w/?action=${accion}`, { method: "POST", body: raw, headers: { "x-shopify-hmac-sha256": hmac ?? await firma(raw) } });
	};
	const conCtx = async (f: (ctx: any) => Promise<Response>) => {
		const tareas: Promise<unknown>[] = [];
		const r = await f({ waitUntil: (p: Promise<unknown>) => { tareas.push(p); } });
		await Promise.all(tareas);
		return r;
	};

	it("alta (products/create), aunque no traiga source: -> 14,99 queda en 17,99", async () => {
		const req = await aviso("webhook-shopify-product", { id: 9001, tags: "vinyl", variants: [{ sku: "EVA015", price: "14.99" }] });
		const r = await conCtx(ctx => handleProductCreateWebhook(req, wenv(), ctx));
		expect(await r.json()).toMatchObject({ ok: true, reason: "no recognized source tag" });
		expect(escrituras()).toHaveLength(1);
		expect(escrituras()[0][2]).toEqual({ priceListId: EU_PRICE_LIST_ID, prices: [{ variantId: "gid://shopify/ProductVariant/1", price: { amount: "17.99", currencyCode: "EUR" } }] });
	});

	it("cambio del precio base (products/update): el fijo viejo se corrige", async () => {
		disco.base = "19.99"; disco.fijo = "17.99";
		const req = await aviso("webhook-shopify-product-update", { id: 9002, variants: [{ id: 1, price: "19.99" }] });
		const r = await conCtx(ctx => handleProductUpdateWebhook(req, wenv(), ctx));
		expect(await r.json()).toMatchObject({ ok: true, queued: true });
		expect(disco.fijo).toBe("23.99");
	});

	it("un aviso atrasado con el precio viejo no manda: se relee en Shopify", async () => {
		disco.base = "19.99"; disco.fijo = "23.99";
		await conCtx(async ctx => handleProductUpdateWebhook(await aviso("webhook-shopify-product-update", { id: 9003, variants: [{ id: 1, price: "14.99" }] }), wenv(), ctx));
		expect(escrituras()).toHaveLength(0);
	});

	it("products/update sin cambio de precio (venta, stock, tags): no escribe", async () => {
		disco.fijo = "17.99";
		expect(await fijaPreciosDeProducto(wenv(), "9004")).toMatchObject({ ok: true, escritos: 0, cambios: [] });
		expect(gql).toHaveBeenCalledTimes(1);
	});

	const update = (id: number, price: string) => conCtx(async ctx =>
		handleProductUpdateWebhook(await aviso("webhook-shopify-product-update", { id, variants: [{ id: 1, price }] }), wenv(), ctx));

	it("aviso por stock o tags tras un alta: CERO llamadas a Shopify", async () => {
		await fijaPreciosDeProducto(wenv(), "9101");
		gql.mockClear();
		expect(await (await update(9101, "14.99")).json()).toMatchObject({ reason: "base price unchanged" });
		expect(gql).not.toHaveBeenCalled();
		// Y un cambio de precio de verdad si pasa.
		disco.base = "19.99";
		await update(9101, "19.99");
		expect(disco.fijo).toBe("23.99");
	});

	it("disco que nunca paso por el webhook: basta el mapa de la pasada por el catalogo", async () => {
		const fake = gql.getMockImplementation()!;
		const pag = (nodes: any[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
		gql.mockImplementation(async (_e: any, q: string) => q.includes("euFixedPrices")
			? { data: { priceList: { prices: pag([{ price: { amount: "17.99" }, variant: { id: "gid://shopify/ProductVariant/1" } }]) } } }
			: { data: { productVariants: pag([variante({ price: "14.99" }), variante({ id: "gid://shopify/ProductVariant/2", price: "33.99" })]) } });
		await syncEuPrices(wenv(), { apply: false });
		gql.mockReset(); gql.mockImplementation(fake);
		await update(9102, "14.99");
		expect(gql).not.toHaveBeenCalled();
		// La variante 2 estaba pendiente: no cuenta como resuelta.
		expect(Object.keys((await (env as any).SYNC_STATE.get(EU_PRICES_BASE_KEY, "json")).v)).toEqual(["1"]);
	});

	it("sin bucle: el eco de la propia escritura sale sin llamar, aunque el precio de la UE no cuadre nunca", async () => {
		disco.mercadoRoto = true;
		await update(9103, "14.99");
		expect(escrituras()).toHaveLength(2);   // tope por aviso
		gql.mockClear();
		for (let i = 0; i < 5; i++) await update(9103, "14.99");
		expect(gql).not.toHaveBeenCalled();
	});

	it("un fallo de Shopify antes de escribir no se da por resuelto: el siguiente aviso reintenta", async () => {
		gql.mockRejectedValueOnce(new Error("503"));
		await update(9104, "14.99");
		expect(escrituras()).toHaveLength(0);
		await update(9104, "14.99");
		expect(disco.fijo).toBe("17.99");
	});

	it("si el base cambia mientras se escribe, acaba con el bueno", async () => {
		disco.alEscribir = () => { disco.base = "19.99"; };
		expect(await fijaPreciosDeProducto(wenv(), "9005")).toMatchObject({ ok: true, escritos: 2 });
		expect(disco.fijo).toBe("23.99");
	});

	it("tarjeta regalo y staging en dry: no escriben", async () => {
		disco.isGiftCard = true;
		expect((await fijaPreciosDeProducto(wenv(), "9006")).cambios).toEqual([]);
		disco.isGiftCard = false;
		expect(await fijaPreciosDeProducto(wenv({ EU_PRICES_DRY: "1" }), "9007")).toMatchObject({ apply: false, escritos: 0, cambios: [{ despues: "17.99" }] });
		expect(escrituras()).toHaveLength(0);
	});

	it("si Shopify falla no lanza y deja el error en KV", async () => {
		gql.mockRejectedValue(new Error("Shopify Admin API 503"));
		expect(await fijaPreciosDeProducto(wenv(), "9008")).toMatchObject({ ok: false, error: "Shopify Admin API 503" });
		expect(JSON.parse((await (env as any).SYNC_STATE.get(EU_PRICES_WEBHOOK_ERROR_KEY))!)).toMatchObject({ productId: "9008" });
	});

	it("firma mala -> 401 y ni una llamada a Shopify", async () => {
		const r = await conCtx(async ctx => handleProductUpdateWebhook(await aviso("webhook-shopify-product-update", { id: 9009 }, "mala"), wenv(), ctx));
		expect(r.status).toBe(401);
		expect(gql).not.toHaveBeenCalled();
	});
});

describe("lineasConPrecioBase (pedidos de Discogs/eBay)", () => {
	it("fija el precio base de cada linea en EUR", () => {
		const base = new Map([["v1", "17.99"], ["v2", "33.99"]]);
		expect(lineasConPrecioBase([{ variantId: "v1", quantity: 1 }, { variantId: "v2", quantity: 2 }], base)).toEqual({
			faltan: [],
			lineItems: [
				{ variantId: "v1", quantity: 1, priceOverride: { amount: "17.99", currencyCode: "EUR" } },
				{ variantId: "v2", quantity: 2, priceOverride: { amount: "33.99", currencyCode: "EUR" } },
			],
		});
	});
	it("una variante sin precio se señala para no crear el pedido", () => {
		expect(lineasConPrecioBase([{ variantId: "v1", quantity: 1 }, { variantId: "vX", quantity: 1 }], new Map([["v1", "17.99"]])).faltan).toEqual(["vX"]);
	});
});
