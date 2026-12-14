import { describe, it, expect, beforeEach, vi } from "vitest";
import * as shopifyAdmin from "../src/lib/shopify-admin";
import { precioUE, cambioDeVariante, syncEuPrices, EU_PRICE_LIST_ID, type VarianteEu } from "../src/lib/eu-prices";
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

describe("precioUE: base x 1,21 al ,99 mas cercano", () => {
	it("los precios de la tabla que vio Eduardo", () => {
		expect(precioUE(9.99)).toBe(11.99);   // 12,09
		expect(precioUE(12.99)).toBe(15.99);  // 15,72
		expect(precioUE(17.99)).toBe(21.99);  // 21,77
		expect(precioUE(19.99)).toBe(23.99);  // 24,19
		expect(precioUE(33.99)).toBe(40.99);  // 41,13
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
		expect(cambioDeVariante(variante({}, "21.77"))).toEqual({ variantId: "gid://shopify/ProductVariant/1", base: "17.99", antes: "21.77", despues: "21.99" });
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

describe("syncEuPrices", () => {
	const gql = vi.mocked(shopifyAdmin.shopifyAdminGraphQL);
	const paginas = () => {
		gql.mockImplementation(async (_env: any, query: string, vars: any) => {
			if (query.includes("priceListFixedPricesAdd")) return { data: { priceListFixedPricesAdd: { prices: [], userErrors: [] } } };
			if (!vars.cursor) return { data: { productVariants: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [
				variante({ id: "v1" }, "21.77"), variante({ id: "v2" }, "21.99"),
				variante({ id: "gc", price: "25.00", taxable: false, product: { isGiftCard: true } }, "25.0"),
			] } } };
			return { data: { productVariants: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [variante({ id: "v3", price: "33.99" }, "41.13")] } } };
		});
	};
	beforeEach(() => { gql.mockReset(); });

	it("dry: cuenta y no escribe", async () => {
		paginas();
		const r = await syncEuPrices({} as any, { apply: false });
		expect(r).toMatchObject({ ok: true, apply: false, variantes: 4, pendientes: 2, escritos: 0 });
		expect(gql.mock.calls.some(c => String(c[1]).includes("priceListFixedPricesAdd"))).toBe(false);
	});

	it("apply: un lote a la lista de precios de la UE, en EUR", async () => {
		paginas();
		const r = await syncEuPrices({} as any, { apply: true });
		expect(r).toMatchObject({ ok: true, pendientes: 2, escritos: 2 });
		const add = gql.mock.calls.filter(c => String(c[1]).includes("priceListFixedPricesAdd"));
		expect(add).toHaveLength(1);
		expect(add[0][2]).toEqual({ priceListId: EU_PRICE_LIST_ID, prices: [
			{ variantId: "v1", price: { amount: "21.99", currencyCode: "EUR" } },
			{ variantId: "v3", price: { amount: "40.99", currencyCode: "EUR" } },
		] });
	});

	it("userErrors de Shopify -> ok false, y no cuenta el lote como escrito", async () => {
		gql.mockImplementation(async (_env: any, query: string) => query.includes("priceListFixedPricesAdd")
			? { data: { priceListFixedPricesAdd: { prices: [], userErrors: [{ field: ["prices"], message: "nope" }] } } }
			: { data: { productVariants: { pageInfo: { hasNextPage: false }, nodes: [variante({ id: "v1" }, "21.77")] } } });
		const r = await syncEuPrices({} as any, { apply: true });
		expect(r).toMatchObject({ ok: false, escritos: 0, errores: ["nope"] });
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
