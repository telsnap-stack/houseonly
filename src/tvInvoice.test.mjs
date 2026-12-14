import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTvInvoiceLines, tvEsDnb } from './tvInvoice.mjs';

// Lineas reales de la factura 202633372 (4 dic 2026), tal como las da pdf.js.
const FACTURA = `Cat Nr Product Description Qty Price P/item % Total Price
0000187248 CITB019 18,58 IL 2 Dial-M & Tommy The . - Cat In The Bag 01 8 10,10
0000183718 CITBLTD002RP2 8,97 IL 1 - TBC 8 9,75
0000183718 CITBLTD002RP2 8,97 IL 1 - TBC 8 9,75
0000186754 FOKUZ065.3_ 3,82 IL 1 Emery & Dreazz / RE. - 15 Yearz Of Fokuz 8 4,15
0000166451 FOKUZCD013 12,70 IL 2 Brother - Cold Shoulder 8 6,90
0000166451 FOKUZCD013 -12,70 IL -2 Brother - Cold Shoulder 8 6,90
0000187346 JRV002 20,06 IL 2 Various Artists - VA - JUDDER VINYL SERI 8 10,90
0000187346 JRV002 20,06 IL 2 Various Artists - VA - JUDDER VINYL SERI 8 10,90
0000187766 JUUZ006 12,70 IL 1 Various Artists - VA JUUZ006 8 13,80
0000187766 JUUZ006 25,39 IL 2 Various Artists - VA JUUZ006 8 13,80
0000185479 MNRVR007 18,38 IL 2 Barac - Inhale, Exhale, Remember To Brea 8 9,99
0000185479 MNRVR007 -18,38 IL -2 Barac - Inhale, Exhale, Remember To Brea 8 9,99
0000187262 WAFFLESBXL002 17,02 IL 2 Delian Sound - Secrets 8 9,25
Subtotal: € 284,88 Total Amount :`;

test('suma las lineas repetidas del mismo disco', () => {
  const f = parseTvInvoiceLines(FACTURA);
  assert.equal(f.CITBLTD002RP2.qty, 2);
  assert.equal(f.JRV002.qty, 4);
  assert.equal(f.JUUZ006.qty, 3);
  assert.equal(f.CITB019.qty, 2);
});

test('un abono anula su linea: lo que queda a cero no sale', () => {
  const f = parseTvInvoiceLines(FACTURA);
  assert.equal(f.FOKUZCD013, undefined);
  assert.equal(f.MNRVR007, undefined);
  assert.equal(Object.keys(f).length, 6);
});

test('precio de lista y catno con punto y guion bajo', () => {
  const f = parseTvInvoiceLines(FACTURA);
  assert.equal(f['FOKUZ065.3_'].cost, 4.15);
  assert.equal(f.JUUZ006.cost, 13.8);
});

test('una linea sola sigue igual', () => {
  const f = parseTvInvoiceLines('0000183841 BLAKE001RP2 16,36 IL 2 - The F Word EP [black vinyl repress] 8 8,89');
  assert.deepEqual(f.BLAKE001RP2, { catno: 'BLAKE001RP2', qty: 2, cost: 8.89 });
});

test('dnb solo para drum & bass y jungle', () => {
  assert.equal(tvEsDnb('Drum n Bass'), true);
  assert.equal(tvEsDnb('Jungle'), true);
  assert.equal(tvEsDnb('Liquid Funk'), true);
  assert.equal(tvEsDnb('UK Garage'), false);
  assert.equal(tvEsDnb('House'), false);
});
