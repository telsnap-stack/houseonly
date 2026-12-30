import { describe, it, expect } from "vitest";
import { eanDeDistribuidor } from "../src/lib/gtin.mjs";
import { parseDistributorEmail } from "../src/lib/distributor-email.mjs";

describe("eanDeDistribuidor", () => {
	it("acepta EAN-13 y UPC-A validos, limpios de espacios y guiones", () => {
		expect(eanDeDistribuidor("4062548153385")).toBe("4062548153385");
		expect(eanDeDistribuidor("827170 383760")).toBe("827170383760");
		expect(eanDeDistribuidor("4-062548-153385")).toBe("4062548153385");
		expect(eanDeDistribuidor("4062548153385.0")).toBe("4062548153385");
	});
	it("rechaza checksum malo, IDs internos y basura", () => {
		expect(eanDeDistribuidor("4062548153386")).toBe("");
		expect(eanDeDistribuidor("144160")).toBe("");          // ID interno de Rush Hour
		expect(eanDeDistribuidor("1234567890")).toBe("");      // codigo de articulo de TV
		expect(eanDeDistribuidor("NaN")).toBe("");
		expect(eanDeDistribuidor("")).toBe("");
		expect(eanDeDistribuidor(null)).toBe("");
	});
	it("numero de Excel: devuelve el 0 que se comio a un UPC-A, pero no en texto", () => {
		expect(eanDeDistribuidor(91012621116)).toBe("091012621116");
		expect(eanDeDistribuidor("91012621116")).toBe("");
		expect(eanDeDistribuidor(4062548153385)).toBe("4062548153385");
		expect(eanDeDistribuidor(1.5)).toBe("");
	});
});

describe("parseDistributorEmail: Barcode del bloque", () => {
	const correo = (barcode: string) => [
		"Artist: Patricia", "Title: Songs for Josephine", "Label: Balmat", "Cat: BALMAT23",
		"Format: LP", "Price: £13.99", `Barcode: ${barcode}`, "",
		"Un disco precioso, como en los correos de verdad: prosa entre bloques.", "",
		"Artist: Otro", "Title: Sin codigo", "Label: X", "Cat: XX001", "Format: 12\"", "Price: £9.99", "",
	].join("\n");
	it("guarda el barcode valido de su propio bloque y '' en el que no lo trae", () => {
		const rows = parseDistributorEmail(correo("4062548153552"), { emailDate: new Date("2026-12-18") });
		const r = (c: string) => (Array.isArray(rows) ? rows : (rows as any).rows).find((x: any) => x.catno === c);
		expect(r("BALMAT23").barcode).toBe("4062548153552");
		expect(r("XX001").barcode).toBe("");
	});
	it("un Barcode con checksum malo no pasa", () => {
		const rows = parseDistributorEmail(correo("4062548153553"), { emailDate: new Date("2026-12-18") });
		expect((Array.isArray(rows) ? rows : (rows as any).rows).find((x: any) => x.catno === "BALMAT23").barcode).toBe("");
	});
});
