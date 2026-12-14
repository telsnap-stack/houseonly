import test from 'node:test';
import assert from 'node:assert/strict';
import { catnoCasiIgual, esMismoDisco, indiceFichas, buscaDuplicado, duplicadosEnLote, claveArtista } from './duplicados.mjs';

test('catno: O/0 y un caracter de mas', () => {
  assert.ok(catnoCasiIgual('MO50', 'M050'));
  assert.ok(catnoCasiIgual('WAIWO', 'WAIWO1'));
  assert.ok(catnoCasiIgual('YORE-011LTD', 'YORE 011 LTD'));
  assert.ok(!catnoCasiIgual('M050', 'M056789'));
  assert.ok(!catnoCasiIgual('SS013', 'PFG212'));
  assert.ok(!catnoCasiIgual('AB1', 'AB2'));
});

test('Various = Various Artists = V/A', () => {
  assert.equal(claveArtista('Various'), claveArtista('Various Artists'));
  assert.equal(claveArtista('V/A'), 'va');
});

test('los dos casos del 3 de diciembre', () => {
  const tienda = indiceFichas([
    { sku: 'MO50', handle: 'mo50', title: 'Juan Atkins Presents The Future Sound EP', artist: 'Various', source: 'rd' },
    { sku: 'WAIWO', handle: 'waiwo', title: 'Forum EP (2026 Repress)', artist: 'Forum', source: 'rd' },
    { sku: 'M056', handle: 'm056', title: 'Back To Basics Part 2', artist: 'Juan Atkins', source: 'rd' },
  ]);
  assert.equal(buscaDuplicado(tienda, { catno: 'M050', title: 'Juan Atkins Presents The Future Sound EP', artist: 'Various Artists', source: 'ws' })?.sku, 'MO50');
  assert.equal(buscaDuplicado(tienda, { catno: 'WAIWO1', title: 'Forum EP (2026 Repress)', artist: 'Forum', source: 'ws' })?.sku, 'WAIWO');
});

test('no confunde partes de una serie ni discos distintos', () => {
  const tienda = indiceFichas([
    { sku: 'BOND12084-4', title: 'Bondage Games Part 11: Leo', artist: 'V/A' },
    { sku: 'M056', title: 'Back To Basics Part 2', artist: 'Juan Atkins' },
    { sku: 'SALON027', title: 'Pleasure Zone', artist: 'DJ Sneak' },
  ]);
  assert.equal(buscaDuplicado(tienda, { catno: 'BOND12084-3', title: 'Bondage Games Part 11: Muris', artist: 'V/A' }), null);
  assert.equal(buscaDuplicado(tienda, { catno: 'M057', title: 'Fast Forward', artist: 'Juan Atkins' }), null);
  // mismo titulo y catno vecino, otro artista
  assert.equal(buscaDuplicado(tienda, { catno: 'SALON028', title: 'Pleasure Zone', artist: 'Otro' }), null);
  // el mismo SKU no es duplicado de si mismo (eso es "ya en tienda")
  assert.equal(buscaDuplicado(tienda, { catno: 'm056', title: 'Back To Basics Part 2', artist: 'Juan Atkins' }), null);
});

test('entidades HTML y acentos no rompen el titulo', () => {
  assert.ok(esMismoDisco(
    { catno: 'FRESC03', title: 'Don&#039;t Forget 99 EP', artist: 'Toka Project' },
    { catno: 'FRESC-03', title: "Don't Forget 99 EP", artist: 'Toka Project' }));
});

test('en el mismo lote manda W&S sobre Rubadub', () => {
  const rd = { catno: 'MO50', title: 'The Future Sound EP', artist: 'Various', source: 'rd' };
  const ws = { catno: 'M050', title: 'The Future Sound EP', artist: 'Various Artists', source: 'ws' };
  const otro = { catno: 'SS013', title: 'Location Of Lost Colors', artist: 'Theo Parrish', source: 'ws' };
  for (const lote of [[rd, ws, otro], [ws, rd, otro]]) {
    const d = duplicadosEnLote(lote);
    assert.equal(d.size, 1);
    assert.equal(d.get('MO50'), ws);
  }
});
