import { describe, it, expect } from "vitest";
// @ts-ignore — modulo .mjs compartido con el frontend
import { parseTvOrder, parseTvShelfList, parseTvOrderSignal, parseDbhOrder, esPedidoTv } from "../src/lib/order-signals.mjs";

// Recortes de los correos reales (2026-11-20 / 23 / 30), con su marcado tal cual.
const TV_ORDER = `<div class="gmail_quote">---------- Forwarded message ---------<br>De: &lt;sales@triplevision.nl&gt;<br></div>
<h4>OrderID: 20148686</h4>
<table width="95%"><thead><tr><td colspan="3">01-12-2026 06:56</td><td colspan="3">Subtotal = <b>32.30</b> EUR</td></tr>
<tr><th> </th><th colspan="2">Lines</th><th>Qty</th><th>Price</th><th>Linetotal</th></tr></thead><tbody>
<tr><td>12&quot;</td><td><a href="http://distribution.triplevision.nl/release/SUBARC002/" title="Suburban Architecture - Alternative Futures EP [Orange vinyl,Stickered Sleeve]" target="_blank">Alternative Futures EP [Orange vinyl,Stickered Sleeve]</a></td><td>12&quot; - SUBARC002 - Alternative...</td><td>2</td><td>€ 9.25</td><td>€ 18.50</td></tr>
<tr><td>12&quot;</td><td><a href="http://distribution.triplevision.nl/release/JUUZ006/" title="Various Artists - VA JUUZ006" target="_blank">VA JUUZ006</a></td><td>12&quot; - JUUZ006 - VA JUUZ006</td><td>1</td><td>€ 13.80</td><td>€ 13.80</td></tr>
</tbody><tfoot><tr><td colspan="6">For a Complete Order Update, please contact your sales person (<a href="mailto:sales@triplevision.nl">sales@triplevision.nl</a>).</td></tr></tfoot></table>`;

const th = (t: string) => `<th style="text-align: left">${t}<br></th>`;
const td = (t: string, r = false) => `<td${r ? ' align="right"' : ''}>${t}<br></td>`;
const shelf = (c: string, d: string, o: number, r: number, p: string, t: string) => `<tr>${td(c)}${td(d)}${td(String(o), true)}${td(String(r), true)}${td(p, true)}${td(t, true)}</tr>`;
const back = (c: string, d: string, q: number, p: string) => `<tr>${td(c)}${td(d)}${td(String(q), true)}${td(p, true)}</tr>`;
const TV_SHELF = `<p>Hey Telsnap S.L. (House Only),<br></p><table cellpadding="2"><tbody><tr><td><b>Date:</b><br></td><td>23-11-2026<br></td></tr><tr><td><b>Client Nr:</b><br></td><td>DR01366<br></td></tr></tbody></table>
<h2>SHELF LIST<br></h2><p><b>Total records ready:</b> 32 &nbsp; <b>Total price:</b> € 282.08<br></p>
<table><tbody><tr>${th('Cat Nr')}${th('Description')}${th('Ordered')}${th('Ready')}${th('Price p/unit')}${th('Total')}</tr>
${shelf('CITB019', 'Dial-M &amp; Tommy The . - Cat In The Bag 01', 2, 2, '€ 8.18', '€ 16.36')}
${shelf('CITBLTD002RP2', '- TBC', 1, 1, '€ 8.97', '€ 8.97')}
${shelf('CITBLTD002RP2', '- TBC', 1, 1, '€ 8.97', '€ 8.97')}
${shelf('FOKUZ065.3_', 'Emery &amp; Dreazz / RE. - 15 Yearz Of Fokuz', 1, 1, '€ 3.82', '€ 3.82')}
${shelf('FOKUZ088CD', 'Various Artists - Eighty Eight - This Is', 2, 1, '€ 6.43', '€ 6.43')}
</tbody></table>
<h2>BACKORDER LIST<br></h2>
<table><tbody><tr>${th('Cat Nr')}${th('Description')}${th('Quantity')}${th('Price p/unit')}</tr>
${back('JUUZ006', 'Various Artists - VA JUUZ006', 2, '€ 13.80')}
${back('KENDRICK001', '- Untitled', 2, '€ 5.49')}
${back('FOKUZ088CD', 'Various Artists - Eighty Eight - This Is', 1, '€ 6.99')}
</tbody></table>`;

const DBH_ORDER = `<table class="body"><tbody><tr><td><table class="container"><tbody><tr><td><table class="row"><tbody><tr><td>
<p>Hello Eduardo Montagut,<br /><br />Thank you for ordering with DBH.<br /></p>
<table style="width:100%;color:#fff;font-size:10px;">
<tr><td>2&nbsp;x</td><td>CHIWAX050</td><td>FLABAIRE</td><td>BLISS EP</td><td>12"</td></tr><tr><td>2&nbsp;x</td><td>RV-05</td><td>Ricardo Villalobos</td><td>SALVADOR (PART 1 OF 3)</td><td>12"</td></tr><tr><td>2&nbsp;x</td><td>RV-07</td><td>Ricardo Villalobos</td><td>Salvador Trilogy (Part 3 of 3)</td><td>12"</td></tr><tr><td>2&nbsp;x</td><td>RV-09</td><td>RICARDO VILLALOBOS</td><td>WINGS</td><td>12"</td></tr>
</table><p>Order Date: 2026-11-20</p></td></tr></tbody></table></td></tr></tbody></table></td></tr></tbody></table>`;

describe("pedido de Triple Vision (confirmacion reenviada)", () => {
	it("saca catno, cantidad, precio y artista/titulo del enlace", () => {
		const { order, items } = parseTvOrder(TV_ORDER);
		expect(order).toBe("20148686");
		expect(items).toEqual([
			{ catno: "SUBARC002", artist: "Suburban Architecture", title: "Alternative Futures EP [Orange vinyl,Stickered Sleeve]", qty: 2, dealerPrice: 9.25 },
			{ catno: "JUUZ006", artist: "Various Artists", title: "VA JUUZ006", qty: 1, dealerPrice: 13.8 },
		]);
	});
	it("parseTvOrderSignal distingue pedido de shelf list por el cuerpo", () => {
		expect(esPedidoTv(TV_ORDER)).toBe(true);
		expect(esPedidoTv(TV_SHELF)).toBe(false);
		expect(parseTvOrderSignal(TV_ORDER).items).toHaveLength(2);
		expect(parseTvOrderSignal(TV_SHELF).items.map((i: any) => i.catno)).toContain("KENDRICK001");
	});
});

describe("shelf list de Triple Vision (formato de noviembre de 2026)", () => {
	const { total, items } = parseTvShelfList(TV_SHELF);
	const de = (c: string) => items.find((i: any) => i.catno === c);
	it("lee los precios con el simbolo del euro", () => {
		expect(total).toBe(32);
		expect(de("CITB019")).toEqual({ catno: "CITB019", artist: "Dial-M & Tommy The .", title: "Cat In The Bag 01", qty: 2, ready: 2, dealerPrice: 8.18 });
	});
	it("suma las filas repetidas del mismo catno", () => {
		expect(de("CITBLTD002RP2")).toMatchObject({ qty: 2, ready: 2, artist: "", title: "TBC" });
	});
	it("incluye los backorders, con ready 0", () => {
		expect(de("JUUZ006")).toMatchObject({ qty: 2, ready: 0, dealerPrice: 13.8 });
		expect(de("KENDRICK001")).toMatchObject({ qty: 2, ready: 0, artist: "", title: "Untitled" });
	});
	it("un disco en las dos listas suma pedido y conserva lo listo", () => {
		expect(de("FOKUZ088CD")).toMatchObject({ qty: 3, ready: 1, dealerPrice: 6.43 });
	});
	it("no confunde la tabla de fecha/cliente con discos", () => {
		expect(items.map((i: any) => i.catno)).not.toContain("DR01366");
		expect(items).toHaveLength(6);
	});
	it("sigue leyendo el formato viejo aplanado (sin simbolo, una celda por linea)", () => {
		const viejo = "Total amount of records: 3\nABC001\nFoo - Bar EP\n2\n0\n8.50\n17.00\nXYZ-02\n - Sweet Terrorist EP\n1\n1\n9.00\n9.00\n";
		expect(parseTvShelfList(viejo)).toEqual({ total: 3, items: [
			{ catno: "ABC001", artist: "Foo", title: "Bar EP", qty: 2, ready: 0, dealerPrice: 8.5 },
			{ catno: "XYZ-02", artist: "", title: "Sweet Terrorist EP", qty: 1, ready: 1, dealerPrice: 9 },
		] });
	});
});

describe("pedido de DBH (Your Order has been received)", () => {
	it("saca las cuatro lineas pese a las tablas de maquetacion anidadas", () => {
		const { fecha, items } = parseDbhOrder(DBH_ORDER);
		expect(fecha).toBe("2026-11-20");
		expect(items.map((i: any) => [i.catno, i.qty])).toEqual([["CHIWAX050", 2], ["RV-05", 2], ["RV-07", 2], ["RV-09", 2]]);
		expect(items[1]).toEqual({ catno: "RV-05", artist: "Ricardo Villalobos", title: "SALVADOR (PART 1 OF 3)", format: '12"', qty: 2 });
	});
	it("un correo sin tabla de pedido no da lineas", () => {
		expect(parseDbhOrder("<p>Your order has been shipped</p>").items).toEqual([]);
	});
});
