import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../src/index";
import * as shopifyAdmin from "../src/lib/shopify-admin";
import * as discogs from "../src/lib/discogs";
import * as ebayApi from "../src/lib/ebay-api";
import { planBarrido, copiaExacta, aplicaStock, emparejaAnuncio, indiceVariantes, runBarridoCanales, type Variante, type Anuncio, type Enlaces } from "../src/lib/canales";
import { SNAPSHOT_KEY } from "../src/lib/discogs-snapshot";

vi.mock("../src/lib/shopify-admin", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/shopify-admin")>();
	return { ...actual, shopifyAdminGraphQL: vi.fn(), validateShopifyWebhookHmac: vi.fn() };
});
vi.mock("../src/lib/discogs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/discogs")>();
	return { ...actual, getListing: vi.fn(), createListing: vi.fn(), updateListingStatus: vi.fn() };
});
vi.mock("../src/lib/ebay-api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/lib/ebay-api")>();
	return { ...actual, withdrawOffer: vi.fn(), ebayConfigured: vi.fn(() => true) };
});

const E = env as any;
const get = async (k: string) => JSON.parse((await E.SYNC_STATE.get(k)) || "null");
const V = (sku: string, stock: number, status = "ACTIVE", title = "Some Record"): Variante => ({ sku, stock, status, title });
const A = (id: number, status: string, over: Partial<Anuncio> = {}): Anuncio => ({ id, status, rel: 1000 + id, cat: "", posted: "2026-10-01T00:00:00-07:00", ...over });
const NO_LINKS: Enlaces = { skuPorListing: {}, aliasRelease: {}, aliasCatno: {} };

// Shopify: productVariants by SKU, all variants, inventoryItem → sku.
let shop: Map<string, Variante>;
let invItems: Record<string, string>;
let listings: Map<number, any>;
const listing = (id: number, status: string, over: any = {}) => listings.set(id, {
	id, status, price: { currency: "EUR", value: 20.99 }, release: { id: 38631558, catalog_number: "HFT100", description: "" },
	condition: "Mint (M)", sleeve_condition: "Generic", comments: "New, sealed.", allow_offers: true, weight: 230, format_quantity: 1,
	location: "HFT100", external_id: "HFT100", uri: "", ...over,
});
const link = (sku: string, id: number, status: string) => Promise.all([
	E.SYNC_STATE.put(`sku:${sku}`, JSON.stringify({ listing_id: id, status, synced_at: "x" })),
	E.SYNC_STATE.put(`listing:${id}`, JSON.stringify({ sku, status })),
]);
const ebayItem = (sku: string, status: string) => E.SYNC_STATE.put(`ebay:item:${sku}`,
	JSON.stringify({ sku, status, offer_id: "OF-" + sku, listing_id: "EB-" + sku, selected_at: "x", updated_at: "x" }), { metadata: { s: status, a: "x" } });

beforeEach(async () => {
	vi.clearAllMocks();
	for (const k of (await E.SYNC_STATE.list()).keys) await E.SYNC_STATE.delete(k.name);
	E.DISCOGS_TOKEN = "t";
	E.SHOPIFY_ADMIN_CLIENT_SECRET = "s";
	E.BOOTSTRAP_AUTH_SECRET = "b";
	shop = new Map(); invItems = {}; listings = new Map();
	vi.mocked(shopifyAdmin.validateShopifyWebhookHmac).mockResolvedValue(true);
	vi.mocked(shopifyAdmin.shopifyAdminGraphQL).mockImplementation(async (_e: any, q: string, vars: any) => {
		const node = (v: Variante) => ({ sku: v.sku, inventoryQuantity: v.stock, product: { status: v.status, title: v.title } });
		if (q.includes("canalesVariant(")) {
			const sku = /sku:"(.+)"/.exec(vars.q)![1];
			return { data: { productVariants: { nodes: shop.has(sku) ? [node(shop.get(sku)!)] : [] } } };
		}
		if (q.includes("canalesVariants(")) return { data: { productVariants: { nodes: [...shop.values()].map(node), pageInfo: { hasNextPage: false, endCursor: null } } } };
		if (q.includes("canalesInventoryItem")) return { data: { inventoryItem: { sku: invItems[vars.id] || null } } };
		return { data: {} };
	});
	vi.mocked(discogs.getListing).mockImplementation(async (_t, id) => {
		if (!listings.has(id)) throw new Error("Discogs getListing failed: 404 not found");
		return listings.get(id);
	});
	vi.mocked(discogs.createListing).mockResolvedValue(4686753974);
	vi.mocked(discogs.updateListingStatus).mockImplementation(async (_t, id, status) => { listings.get(id).status = status; });
});

// ── the plan (pure) ─────────────────────────────────────────────────

describe("planBarrido: rules B over the whole catalogue", () => {
	it("stock >= 1: Draft -> reactivate, Sold -> copy, nothing -> pending upload", () => {
		const p = planBarrido(
			[V("AAA", 1), V("BBB", 2), V("CCC", 1)],
			[A(1, "Draft", { ext: "AAA" }), A(2, "Sold", { ext: "BBB" })],
			NO_LINKS,
		);
		expect(p.reactivar).toEqual([{ sku: "AAA", listing: 1, stock: 1 }]);
		expect(p.copiar).toEqual([{ sku: "BBB", from: 2, stock: 2 }]);
		expect(p.pendientes).toEqual([{ sku: "CCC", stock: 1 }]);
		expect(p.retirar).toEqual([]);
	});

	it("stock 0: a For Sale listing is withdrawn, whatever the product status", () => {
		const p = planBarrido([V("AAA", 0), V("BBB", 0, "UNLISTED"), V("CCC", 3, "DRAFT")],
			[A(1, "For Sale", { ext: "AAA" }), A(2, "For Sale", { ext: "BBB" }), A(3, "For Sale", { ext: "CCC" })], NO_LINKS);
		expect(p.retirar.map((x) => x.listing)).toEqual([1, 2]);
		// Stock but not ACTIVE: reported, not touched.
		expect(p.sin_producto_activo).toEqual([{ sku: "CCC", listing: 3, status: "DRAFT", stock: 3 }]);
	});

	it("one live listing per SKU: two of the same release keep the newest; two releases are an edition question", () => {
		const p = planBarrido([V("AAA", 2), V("BBB", 1)], [
			A(1, "For Sale", { ext: "AAA", rel: 7, posted: "2026-01-01T00:00:00Z" }),
			A(2, "For Sale", { ext: "AAA", rel: 7, posted: "2026-06-01T00:00:00Z" }),
			A(3, "For Sale", { ext: "BBB", rel: 8 }), A(4, "For Sale", { ext: "BBB", rel: 9 }),
		], NO_LINKS);
		expect(p.duplicados).toEqual([{ sku: "AAA", keep: 2, retirar: [1], stock: 2 }]);
		expect(p.ediciones).toEqual([expect.objectContaining({ sku: "BBB", listings: [3, 4] })]);
	});

	it("a For Sale listing already live is left alone, and a spare Draft is not reactivated", () => {
		const p = planBarrido([V("AAA", 1)], [A(1, "For Sale", { ext: "AAA" }), A(2, "Draft", { ext: "AAA" })], NO_LINKS);
		expect(p.reactivar).toEqual([]);
		expect(p.duplicados).toEqual([]);
	});

	it("eBay follows: withdrawn + stock -> back in the queue; listed + stock 0 -> withdraw; sold + stock -> reported", () => {
		const p = planBarrido([V("AAA", 1), V("BBB", 0), V("CCC", 2)], [], NO_LINKS, { AAA: "withdrawn", BBB: "listed", CCC: "sold", DDD: "listed" });
		expect(p.ebay_reincluir).toEqual([{ sku: "AAA", stock: 1 }]);
		expect(p.ebay_retirar).toEqual([{ sku: "BBB", stock: 0 }]);
		expect(p.ebay_vendido_con_stock).toEqual([{ sku: "CCC", stock: 2 }]);
	});
});

describe("emparejaAnuncio: the order of the 2026-12-30 cross", () => {
	const idx = indiceVariantes([V("SOULR077RP", 1), V("BOND12081", 1), V("BOND12081C", 1), V("MBR004", 1), V("DMND007", 1), V("IT055", 1, "ACTIVE", "Red Vinyl")]);
	const rels = new Map<string, Set<number>>();
	it("external_id, then the KV link, then the aliases, then an unambiguous catno", () => {
		expect(emparejaAnuncio(A(1, "For Sale", { ext: "DMND007", cat: "XYZ" }), idx, NO_LINKS, rels)).toEqual({ sku: "DMND007", via: "external_id" });
		expect(emparejaAnuncio(A(2, "For Sale", { cat: "SOUL:R 077" }), idx, { ...NO_LINKS, skuPorListing: { "2": "SOULR077RP" } }, rels).via).toBe("kv");
		expect(emparejaAnuncio(A(3, "For Sale", { rel: 555, cat: "MB 004" }), idx, { ...NO_LINKS, aliasRelease: { "555": "MBR004" } }, rels).via).toBe("alias_release");
		expect(emparejaAnuncio(A(4, "For Sale", { cat: "MB-004X" }), idx, { ...NO_LINKS, aliasCatno: { MB004X: "MBR004" } }, rels).via).toBe("alias_catno");
		expect(emparejaAnuncio(A(5, "For Sale", { cat: "DMND 007" }), idx, NO_LINKS, rels)).toEqual({ sku: "DMND007", via: "catno" });
	});
	it("a catno with another edition in Shopify, or an edition mark, is a doubt, not a link", () => {
		expect(emparejaAnuncio(A(6, "For Sale", { cat: "BOND 12081" }), idx, NO_LINKS, rels)).toMatchObject({ sku: null, duda: expect.stringContaining("BOND12081C") });
		expect(emparejaAnuncio(A(7, "For Sale", { cat: "IT055" }), idx, NO_LINKS, rels)).toMatchObject({ sku: null, duda: expect.stringContaining("edicion") });
	});
});

describe("copiaExacta", () => {
	it("keeps release, grades, price, comments, offers, weight and format; external_id = SKU", () => {
		listing(1, "Sold");
		expect(copiaExacta(listings.get(1), "HFT100")).toEqual({
			release_id: 38631558, condition: "Mint (M)", sleeve_condition: "Generic", price: 20.99, comments: "New, sealed.",
			allow_offers: true, status: "For Sale", external_id: "HFT100", location: "HFT100", weight: 230, format_quantity: 1,
		});
	});
});

// ── one SKU, live data ──────────────────────────────────────────────

describe("aplicaStock", () => {
	it("live, Sold + stock 1 (HFT100 on 31-12): exact copy, SKU linked to it, the sold one keeps its link", async () => {
		shop.set("HFT100", V("HFT100", 1)); listing(4418763927, "Sold"); await link("HFT100", 4418763927, "For Sale");
		const r = await aplicaStock(E, "HFT100", "test", { mode: "live" });
		expect(r).toMatchObject({ discogs: "copiado", nuevo_listing_id: 4686753974, stock: 1 });
		expect(vi.mocked(discogs.createListing).mock.calls[0][1]).toMatchObject({ release_id: 38631558, price: 20.99, comments: "New, sealed.", external_id: "HFT100" });
		expect(await get("sku:HFT100")).toMatchObject({ listing_id: 4686753974, status: "For Sale" });
		expect(await get("listing:4686753974")).toEqual({ sku: "HFT100", status: "For Sale" });
		expect(await get("listing:4418763927")).toEqual({ sku: "HFT100", status: "Sold" });
		expect(await E.SYNC_STATE.get("lock:canales:HFT100")).toBeNull();
	});

	it("live, Draft + stock: back to For Sale", async () => {
		shop.set("AAA", V("AAA", 2)); listing(10, "Draft"); await link("AAA", 10, "Draft");
		expect((await aplicaStock(E, "AAA", "test", { mode: "live" })).discogs).toBe("reactivado");
		expect(discogs.updateListingStatus).toHaveBeenCalledWith("t", 10, "For Sale");
		expect(await get("sku:AAA")).toMatchObject({ listing_id: 10, status: "For Sale" });
	});

	it("live, stock 0: Discogs to Draft and the eBay listing ended", async () => {
		shop.set("AAA", V("AAA", 0)); listing(10, "For Sale"); await link("AAA", 10, "For Sale"); await ebayItem("AAA", "listed");
		const r = await aplicaStock(E, "AAA", "test", { mode: "live" });
		expect(r).toMatchObject({ discogs: "retirado", ebay: "withdrawn" });
		expect(discogs.updateListingStatus).toHaveBeenCalledWith("t", 10, "Draft");
		expect(ebayApi.withdrawOffer).toHaveBeenCalledWith(expect.anything(), "OF-AAA");
		expect((await get("ebay:item:AAA")).status).toBe("withdrawn");
	});

	it("live, stock and no listing: Discogs untouched, SKU on the pending-upload list", async () => {
		shop.set("AAA", V("AAA", 1));
		expect((await aplicaStock(E, "AAA", "test", { mode: "live" })).discogs).toBe("pendiente");
		expect(discogs.createListing).not.toHaveBeenCalled();
		expect(await get("pendiente-discogs:AAA")).toMatchObject({ stock: 1 });
	});

	it("live, stock back: an eBay record withdrawn by a sale elsewhere goes back in the queue; excluded stays", async () => {
		shop.set("AAA", V("AAA", 1)); shop.set("BBB", V("BBB", 1));
		await ebayItem("AAA", "withdrawn"); await ebayItem("BBB", "excluded");
		expect((await aplicaStock(E, "AAA", "t", { mode: "live" })).ebay).toBe("requeued");
		expect((await aplicaStock(E, "BBB", "t", { mode: "live" })).ebay).toBe("none");
		expect((await get("ebay:item:AAA")).status).toBe("queued");
		expect((await get("ebay:item:BBB")).status).toBe("excluded");
	});

	it("dry: plans from KV, no Discogs call, no write", async () => {
		shop.set("AAA", V("AAA", 0)); await link("AAA", 10, "For Sale"); await ebayItem("AAA", "listed");
		const r = await aplicaStock(E, "AAA", "test", { mode: "dry" });
		expect(r).toMatchObject({ discogs: "would_retirar", ebay: "would_withdraw" });
		expect(discogs.getListing).not.toHaveBeenCalled();
		expect(discogs.updateListingStatus).not.toHaveBeenCalled();
		expect(ebayApi.withdrawOffer).not.toHaveBeenCalled();
		expect((await get("canales-plan:AAA")).discogs).toBe("would_retirar");
	});

	it("default mode is dry", async () => {
		shop.set("AAA", V("AAA", 1)); await link("AAA", 10, "Draft");
		expect(await aplicaStock(E, "AAA", "test")).toMatchObject({ mode: "dry", discogs: "would_reactivar" });
	});
});

// ── webhooks ────────────────────────────────────────────────────────

const viaWorker = async (req: Request) => {
	const ctx = createExecutionContext();
	const res = await worker.fetch(req, E, ctx);
	await waitOnExecutionContext(ctx);
	return res;
};
// An order as Marketplace Connect creates it in Shopify: its own sales channel
// (source_name is the app's id, not "web"), an Amazon customer and address.
const amazonOrder = (id: number, sku: string) => ({
	id, order_number: 1200, source_name: "5859409", email: "xyz@marketplace.amazon.es",
	customer: { first_name: "Ana", last_name: "Comprador", email: "xyz@marketplace.amazon.es" },
	shipping_address: { name: "Ana Comprador", address1: "Calle Mayor 1", city: "Madrid", zip: "28013", country_code: "ES" },
	note_attributes: [{ name: "Amazon Order Id", value: "405-1234567-1234567" }],
	line_items: [{ id: 1, sku, quantity: 1, title: "Context" }],
});
const orderReq = (body: any) => new Request("https://w/?action=webhook-shopify-order", { method: "POST", body: JSON.stringify(body), headers: { "x-shopify-hmac-sha256": "x" } });

describe("orders/create from Amazon (Marketplace Connect)", () => {
	it("canales dry (today's behaviour): delists on Discogs and ends eBay like a web sale", async () => {
		shop.set("HFT100", V("HFT100", 0)); listing(20, "For Sale"); await link("HFT100", 20, "For Sale"); await ebayItem("HFT100", "listed");
		expect((await viaWorker(orderReq(amazonOrder(9001, "HFT100")))).status).toBe(200);
		expect(discogs.updateListingStatus).toHaveBeenCalledWith("t", 20, "Draft");
		expect(ebayApi.withdrawOffer).toHaveBeenCalledWith(expect.anything(), "OF-HFT100");
		expect((await get("canales-pedido:9001")).items[0]).toMatchObject({ sku: "HFT100", mode: "dry", discogs: "would_retirar" });
	});

	it("canales live, last copy sold on Amazon: withdrawn on Discogs and eBay", async () => {
		await E.SYNC_STATE.put("meta:canales_mode", "live");
		shop.set("HFT100", V("HFT100", 0)); listing(20, "For Sale"); await link("HFT100", 20, "For Sale"); await ebayItem("HFT100", "listed");
		const r = await (await viaWorker(orderReq(amazonOrder(9002, "HFT100")))).json() as any;
		expect(r).toMatchObject({ canales: "live", skus: ["HFT100"] });
		expect(discogs.updateListingStatus).toHaveBeenCalledWith("t", 20, "Draft");
		expect(ebayApi.withdrawOffer).toHaveBeenCalledTimes(1);
		expect((await get("canales-pedido:9002")).items[0]).toMatchObject({ discogs: "retirado", ebay: "withdrawn" });
	});

	it("canales live, copies left after the Amazon sale: Discogs and eBay stay on sale", async () => {
		await E.SYNC_STATE.put("meta:canales_mode", "live");
		shop.set("HFT100", V("HFT100", 1)); listing(20, "For Sale"); await link("HFT100", 20, "For Sale"); await ebayItem("HFT100", "listed");
		await viaWorker(orderReq(amazonOrder(9003, "HFT100")));
		expect(discogs.updateListingStatus).not.toHaveBeenCalled();
		expect(ebayApi.withdrawOffer).not.toHaveBeenCalled();
		expect((await get("canales-pedido:9003")).items[0]).toMatchObject({ discogs: "ok", ebay: "none" });
	});
});

describe("inventory_levels/update", () => {
	const invReq = (body: any) => new Request("https://w/?action=webhook-shopify-inventory", { method: "POST", body: JSON.stringify(body), headers: { "x-shopify-hmac-sha256": "x" } });
	it("restock in live: the SKU's Draft listing goes back on sale", async () => {
		await E.SYNC_STATE.put("meta:canales_mode", "live");
		invItems["gid://shopify/InventoryItem/777"] = "AAA";
		shop.set("AAA", V("AAA", 3)); listing(30, "Draft"); await link("AAA", 30, "Draft");
		const res = await viaWorker(invReq({ inventory_item_id: 777, location_id: 1, available: 3, updated_at: "2027-01-01T10:00:00Z" }));
		expect(res.status).toBe(200);
		expect(discogs.updateListingStatus).toHaveBeenCalledWith("t", 30, "For Sale");
	});
	it("a bad signature is refused", async () => {
		vi.mocked(shopifyAdmin.validateShopifyWebhookHmac).mockResolvedValue(false);
		expect((await viaWorker(invReq({ inventory_item_id: 777 }))).status).toBe(401);
	});
});

// ── the sweep ───────────────────────────────────────────────────────

describe("runBarridoCanales", () => {
	const snap = (listingsById: Record<string, any>) => E.SYNC_STATE.put(SNAPSHOT_KEY, JSON.stringify({ taken_at: "2027-01-01T10:00:00Z", source: "api", count: Object.keys(listingsById).length, listings: listingsById }));
	it("dry: stores the plan, writes nothing to Discogs", async () => {
		shop.set("AAA", V("AAA", 1)); shop.set("BBB", V("BBB", 0)); shop.set("MBR004", V("MBR004", 2));
		await snap({
			"1": { status: "Draft", price: 20, currency: "EUR", ext: "AAA", rel: 1, cat: "AAA" },
			"2": { status: "For Sale", price: 20, currency: "EUR", rel: 2, cat: "BBB 1" },
			"3": { status: "Sold", price: 20, currency: "EUR", rel: 3, cat: "MB 004" },
		});
		await E.SYNC_STATE.put("listing:2", JSON.stringify({ sku: "BBB", status: "For Sale" }));
		await E.SYNC_STATE.put("alias:release:3", JSON.stringify({ sku: "MBR004", listing_id: 3 }));
		const r = await runBarridoCanales(E);
		expect(r.counts).toMatchObject({ reactivar: 1, retirar: 1, copiar: 1 });
		expect(discogs.updateListingStatus).not.toHaveBeenCalled();
		const last = await get("meta:canales_barrido_last");
		expect(last.plan.copiar).toEqual([{ sku: "MBR004", from: 3, stock: 2 }]);
		expect(await runBarridoCanales(E)).toEqual({ skipped: "mismo_snapshot" });
	});
	it("waits for a snapshot that carries release ids", async () => {
		await snap({ "1": { status: "For Sale", price: 20, currency: "EUR" } });
		expect(await runBarridoCanales(E)).toEqual({ skipped: "snapshot_sin_release" });
	});
});
