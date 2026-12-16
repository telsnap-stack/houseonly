import { env } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as shopifyAdmin from "../src/lib/shopify-admin";
import { discosPorMarcar, marcaSlugsRepetidos, MAX_TAGS_POR_PASADA, SLUG_REPETIDOS_LAST_RUN_KEY, type DiscoConSlug } from "../src/lib/slug-repetidos";

vi.mock("../src/lib/shopify-admin", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/shopify-admin")>();
	return { ...actual, shopifyAdminGraphQL: vi.fn() };
});

const disco = (id: number, sku: string, slug = "x", tags: string[] = []): DiscoConSlug =>
	({ id: `gid://shopify/Product/${id}`, handle: sku.toLowerCase(), sku, slug, tags });
const skus = (ds: DiscoConSlug[]) => ds.map(d => d.sku).sort();

describe("discosPorMarcar", () => {
	it("la URL es de quien ya la tiene publicada, sea cual sea su id", () => {
		const g = [disco(1, "A"), disco(2, "B"), disco(3, "C")];
		expect(skus(discosPorMarcar(g, new Map([["x", "b"]])))).toEqual(["A", "C"]);
	});
	it("sin /fichas.json, o si la publicada ya no esta, del id mas bajo", () => {
		const g = [disco(10, "NUEVO"), disco(9, "VIEJO")];
		expect(skus(discosPorMarcar(g, null))).toEqual(["NUEVO"]);
		expect(skus(discosPorMarcar(g, new Map([["x", "archivado"]])))).toEqual(["NUEVO"]);
	});
	it("sin choque, ya marcado o sin catalogo: nada", () => {
		expect(discosPorMarcar([disco(1, "A", "a"), disco(2, "B", "b")], null)).toEqual([]);
		expect(discosPorMarcar([disco(1, "A"), disco(2, "B", "x", ["slug:catalogo"])], null)).toEqual([]);
		expect(discosPorMarcar([disco(1, "A"), disco(2, "")], null)).toEqual([]);
	});
});

describe("marcaSlugsRepetidos", () => {
	const gql = vi.mocked(shopifyAdmin.shopifyAdminGraphQL);
	const nodo = (id: number, sku: string, title: string, tags: string[] = []) =>
		({ id: `gid://shopify/Product/${id}`, handle: sku.toLowerCase(), title, vendor: "V", tags, isGiftCard: false, variants: { nodes: [{ sku }] } });
	const catalogo = (...nodes: any[]) => gql.mockImplementation(async (_e: any, q: string) =>
		(/tagsAdd/.test(q) ? { data: { tagsAdd: { userErrors: [] } } } : { data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } }) as any);
	const escrituras = () => gql.mock.calls.filter(c => /tagsAdd/.test(String(c[1])));
	const conEnv = (o = {}) => ({ ...env, SLUG_TAGS_DRY: undefined, ...o }) as any;
	const ultimo = async () => JSON.parse((await env.SYNC_STATE.get(SLUG_REPETIDOS_LAST_RUN_KEY))!);

	beforeEach(() => { gql.mockReset(); vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("<!doctype html>")); });
	afterEach(() => vi.restoreAllMocks());

	it("pone solo el tag, y solo al segundo", async () => {
		catalogo(nodo(1, "A1", "Best Of"), nodo(2, "A2", "Best Of"), nodo(3, "Z", "Otro"));
		expect(await marcaSlugsRepetidos(conEnv())).toMatchObject({ ok: true, marcados: ["A2"], pendientes: [] });
		expect(escrituras().map(c => c[2])).toEqual([{ id: "gid://shopify/Product/2", tags: ["slug:catalogo"] }]);
		expect(await ultimo()).toMatchObject({ ok: true, marcados: ["A2"] });
	});
	it("la segunda pasada no escribe nada", async () => {
		catalogo(nodo(1, "A1", "Best Of"), nodo(2, "A2", "Best Of", ["slug:catalogo"]));
		expect(await marcaSlugsRepetidos(conEnv())).toMatchObject({ marcados: [], pendientes: [] });
		expect(escrituras()).toHaveLength(0);
	});
	it("staging (SLUG_TAGS_DRY) cuenta y no escribe", async () => {
		catalogo(nodo(1, "A1", "Best Of"), nodo(2, "A2", "Best Of"));
		expect(await marcaSlugsRepetidos(conEnv({ SLUG_TAGS_DRY: "1" }))).toMatchObject({ dry: true, marcados: [], pendientes: ["A2"] });
		expect(escrituras()).toHaveLength(0);
	});
	it("demasiados de golpe: no escribe ninguno", async () => {
		catalogo(...Array.from({ length: MAX_TAGS_POR_PASADA + 2 }, (_, i) => nodo(i + 1, `S${i}`, "Igual")));
		expect(await marcaSlugsRepetidos(conEnv())).toMatchObject({ ok: false, marcados: [] });
		expect(escrituras()).toHaveLength(0);
	});
	it("si Shopify falla no lanza y lo apunta", async () => {
		gql.mockRejectedValue(new Error("caida"));
		expect(await marcaSlugsRepetidos(conEnv())).toBeNull();
		expect(await ultimo()).toMatchObject({ ok: false, error: "caida" });
	});
});
