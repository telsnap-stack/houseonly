// npm test  (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  slugify, makeSlug, repartoDeFichas, artistaDeVendor, encabezadoFicha, h1Ficha, tituloFicha, metaDeTags, gtinDe,
  textoFicha, relacionadas, consultasRelacionadas, bloqueFichaHtml,
} from '../houseonly-worker/houseonly-worker/src/lib/ficha-seo.mjs';
import { makeReleaseSlug } from '../houseonly-worker/houseonly-worker/src/lib/slug.ts';
import { productosDelCatalogo, renderProductHtml, renderSitemap, conPiePoliticas, renderHomeHtml, renderFichas } from '../scripts/prerender.mjs';

// Lo que devuelve la Storefront API (FAR04 tal cual estaba el 2026-11-08).
const nodo = (o = {}) => ({
  id: 'gid://shopify/Product/1', title: 'Forward Motions EP', vendor: 'Shawn Ward', handle: 'far04',
  descriptionHtml: '<script type="application/json" id="tracks">[{"name":"A1 Back To The Future","d":"","url":"x"},{"name":"A2 Holiday","d":"","url":"y"},{"name":"B1 Night Vibes","d":"","url":"z"}]</script>',
  tags: ['2026', 'genre:house', 'label:Flat & Round', 'source:ws', 'vinyl'],
  isGiftCard: false, productType: '', createdAt: '2026-10-01T10:00:00Z',
  variants: { edges: [{ node: { sku: 'FAR04', barcode: '', price: { amount: '20.99' }, quantityAvailable: 2 } }] },
  images: { edges: [{ node: { url: 'https://cdn.shopify.com/far04.jpg' } }] }, ...o,
});
const PLANTILLA = '<!doctype html><html><head><title>houseonly</title><link rel="canonical" href="https://houseonly.store/" /></head><body><div id="root"></div></body></html>';

test('slug: una sola regla para App, prerender y worker', () => {
  assert.equal(makeSlug('Shawn Ward', 'Forward Motions EP', 'FAR04'), 'shawn-ward-forward-motions-ep');
  assert.equal(makeSlug('Chez Damier & Ron Trent', 'Morning Factory', 'X'), 'chez-damier-and-ron-trent-morning-factory');
  assert.equal(makeSlug('Naïm', '', ''), 'naim');
  assert.equal(makeSlug('', '', 'SS 004'), 'ss-004');
  assert.equal(makeSlug('', '', ''), 'release');
  // El vendor por defecto de Shopify no es un artista (DJ Series Vol 4.).
  assert.equal(artistaDeVendor('House Only'), '');
  assert.equal(makeSlug('House Only', 'DJ Series Vol 4.', 'FS004'), 'dj-series-vol-4');
  // El worker usa la misma copia.
  assert.equal(makeReleaseSlug('House Only', 'DJ Series Vol 4.', 'FS004'), 'dj-series-vol-4');
  assert.equal(slugify('  --A&B--  '), 'a-and-b');
});

test('titulo: Artista – Titulo Vinyl (Sello) | House Only, sin catalogo', () => {
  const p = { artist: 'Shawn Ward', title: 'Forward Motions EP', label: 'Flat & Round', catalog: 'FAR04' };
  assert.equal(tituloFicha(p), 'Shawn Ward – Forward Motions EP Vinyl (Flat & Round) | House Only');
  assert.equal(encabezadoFicha(p), 'Shawn Ward – Forward Motions EP');
  // El catalogo sigue en el H1.
  assert.equal(h1Ficha(p), 'Shawn Ward – Forward Motions EP (FAR04)');
  assert.equal(h1Ficha({ ...p, catalog: '' }), 'Shawn Ward – Forward Motions EP');
  // Sin artista: empieza por el titulo.
  assert.equal(tituloFicha({ ...p, artist: 'House Only' }), 'Forward Motions EP Vinyl (Flat & Round) | House Only');
  // "Vinyl" no se repite.
  assert.equal(tituloFicha({ ...p, title: 'Wind On Water (Orange Vinyl)', label: '' }), 'Shawn Ward – Wind On Water (Orange Vinyl) | House Only');
});

test('titulo: sin sello', () => {
  assert.equal(tituloFicha({ artist: 'Omar S', title: "Can't Get", label: '', catalog: 'AOS-2023' }), "Omar S – Can't Get Vinyl | House Only");
});

test('titulo largo: por encima de 90 se quita el sello; "| House Only" nunca', () => {
  // 71 con sello: se queda entero.
  const medio = { artist: 'Abyssy & Memoryman', title: 'Old Friends EP', label: 'HOTMIX Records' };
  assert.equal(tituloFicha(medio), 'Abyssy & Memoryman – Old Friends EP Vinyl (HOTMIX Records) | House Only');
  // 101 con sello → sin sello (85).
  const largo = { artist: 'Ron Trent', title: '7th Heaven - Tribute to the Energy of Frankie Knuckles', label: 'Electric Blue' };
  assert.equal(tituloFicha(largo), 'Ron Trent – 7th Heaven - Tribute to the Energy of Frankie Knuckles Vinyl | House Only');
  // Aun sin sello pasa de 90: no se corta nada mas.
  const enorme = { artist: 'Various Artists', title: 'A Very Long Compilation Title That Keeps Going And Going Forever', label: 'X' };
  const t = tituloFicha(enorme);
  assert.ok(t.length > 90 && t.endsWith(' Vinyl | House Only') && !t.includes('(X)'));
});

test('titulo: "Various Artists" como hasta ahora (va delante como artista)', () => {
  assert.equal(tituloFicha({ artist: 'Various Artists', title: 'As Below So Above EP Vol 2', label: 'Rockets Audio' }),
    'Various Artists – As Below So Above EP Vol 2 Vinyl (Rockets Audio) | House Only');
});

test('tags: sello, año, pre-order y fecha', () => {
  assert.deepEqual(metaDeTags(['2026', 'label:Flat & Round', 'forthcoming', 'release:2026-12-04']),
    { label: 'Flat & Round', year: 2026, forthcoming: true, releaseDate: '2026-12-04' });
  assert.deepEqual(metaDeTags([]), { label: '', year: null, forthcoming: false, releaseDate: '' });
});

test('gtin: solo con digito de control valido, y la propiedad por longitud', () => {
  assert.deepEqual(gtinDe('4251804189613'), { prop: 'gtin13', value: '4251804189613' });
  assert.deepEqual(gtinDe('198704823671'), { prop: 'gtin12', value: '198704823671' });
  assert.equal(gtinDe('4251804189614'), null);   // control mal
  assert.equal(gtinDe('127173'), null);          // numero interno de distribuidor
  assert.equal(gtinDe(''), null);
  assert.equal(gtinDe(null), null);
});

test('texto: solo frases con datos reales', () => {
  const base = { title: 'Forward Motions EP', artist: 'Shawn Ward', label: 'Flat & Round', catalog: 'FAR04', year: 2026, genre: 'House',
    tracks: [{ name: 'A1 Back To The Future' }, { name: 'A2 Holiday' }] };
  assert.deepEqual(textoFicha(base), [
    'Forward Motions EP is a vinyl record by Shawn Ward on Flat & Round, catalogue number FAR04, released in 2026.',
    'Genre: House.',
    'Tracklist: Back To The Future · Holiday.',
  ]);
  // Nombres de fichero del promopack: limpios; sin titulo, fuera.
  assert.deepEqual(textoFicha({ title: 'Old Friends EP', artist: 'Abyssy & Memoryman', catalog: 'HI002',
    tracks: [{ name: 'HI002 - 1. Abyssy & Memoryman - A1- HER SOUND' }, { name: 'HI002 - 2. Abyssy & Memoryman - B1- PROGRAMMER' }, { name: 'Side B 2' }] })[1],
    'Tracklist: HER SOUND · PROGRAMMER.');
  // Sin sello, sin año, sin genero, sin pistas: no quedan huecos.
  assert.deepEqual(textoFicha({ title: 'Untitled', artist: 'X', catalog: 'C1' }),
    ['Untitled is a vinyl record by X, catalogue number C1.']);
  // Pre-order: "upcoming" y la fecha si la hay; nunca "released in".
  assert.deepEqual(textoFicha({ title: 'T', artist: 'A', year: 2026, forthcoming: true, releaseDate: '2026-12-04' }),
    ['T is an upcoming vinyl record by A, release date 2026-12-04.']);
  assert.deepEqual(textoFicha({ title: 'T', artist: 'A', year: 2026, forthcoming: true }),
    ['T is an upcoming vinyl record by A.']);
  // Sin reproductor, la lista del texto.
  assert.deepEqual(textoFicha({ title: 'T', descTracks: ['A. Uno', 'B. Dos'] }),
    ['T is a vinyl record.', 'Tracklist: A. Uno · B. Dos.']);
  assert.deepEqual(textoFicha({ title: '' }), []);
});

test('relacionadas: artista primero, luego sello, recientes primero, sin repetir, max 8', () => {
  const c = (slug, artist, label, createdAt) => ({ slug, title: slug.toUpperCase(), artist, label, createdAt, handle: slug });
  const p = { slug: 'yo', artist: 'Ron Trent', label: 'Prescription' };
  const cands = [
    c('yo', 'Ron Trent', 'Prescription', '2026-11-01'),                 // la propia: fuera
    c('rt-viejo', 'Ron Trent', 'Electric Blue', '2025-01-01'),
    c('rt-nuevo', 'Ron Trent', 'Prescription', '2026-10-01'),           // artista y sello: una vez
    c('chez', 'Chez Damier & Ron Trent', 'Prescription', '2026-09-01'), // otro artista: va por sello
    c('otro', 'Otro', 'Otro sello', '2026-11-05'),                      // nada que ver
    ...Array.from({ length: 10 }, (_, i) => c(`pres-${i}`, `X${i}`, 'prescription', `2026-0${(i % 9) + 1}-01`)),
  ];
  const r = relacionadas(p, cands);
  assert.equal(r.length, 8);
  assert.deepEqual(r.slice(0, 3).map(x => x.slug), ['rt-nuevo', 'rt-viejo', 'chez']);
  assert.ok(!r.some(x => x.slug === 'yo' || x.slug === 'otro'));
  assert.equal(r[0].texto, 'Ron Trent – RT-NUEVO');
  assert.equal(r[0].handle, 'rt-nuevo');
  // El orden no depende del orden de entrada.
  assert.deepEqual(relacionadas(p, [...cands].reverse()), r);
  // "Various Artists" no enlaza por artista; sin artista ni sello, nada.
  assert.deepEqual(relacionadas({ slug: 'v', artist: 'Various Artists', label: '' }, [c('w', 'Various Artists', '', '2026-01-01')]), []);
  assert.deepEqual(relacionadas({ slug: 'v', artist: '', label: '' }, cands), []);
});

test('consultas del modal: vendor y tag, con comillas escapadas', () => {
  assert.deepEqual(consultasRelacionadas({ artist: 'Shawn Ward', label: 'Flat & Round' }),
    { artista: 'vendor:"Shawn Ward"', sello: 'tag:"label:Flat & Round"' });
  assert.deepEqual(consultasRelacionadas({ artist: 'DJ "Q"', label: '' }), { artista: 'vendor:"DJ \\"Q\\""', sello: '' });
  assert.deepEqual(consultasRelacionadas({ artist: 'Various', label: '' }), { artista: '', sello: '' });
});

test('bloque HTML: escapado, enlaces con barra final y data-handle', () => {
  const html = bloqueFichaHtml({ title: 'A <b>', artist: 'X & Y', label: 'L' },
    [{ slug: 'x-and-y-otro', handle: 'cat1', texto: 'X & Y – Otro' }]);
  assert.ok(html.includes('A &lt;b&gt; is a vinyl record by X &amp; Y on L.'));
  assert.ok(html.includes('<a href="/products/x-and-y-otro/" data-handle="cat1"'));
  assert.ok(html.includes('More from X &amp; Y · L'));
  assert.equal(bloqueFichaHtml({ title: '' }, []), '');
});

test('prerender: titulo, JSON-LD, ficha visible dentro de #root', () => {
  const [far] = productosDelCatalogo([nodo({ variants: { edges: [{ node: { sku: 'FAR04', barcode: '4251804189613', price: { amount: '20.99' }, quantityAvailable: 2 } }] } })]);
  const html = renderProductHtml(PLANTILLA, far, [{ slug: 'otra', handle: 'h', texto: 'Shawn Ward – Otra' }]);
  assert.ok(html.includes('<title>Shawn Ward – Forward Motions EP Vinyl (Flat &amp; Round) | House Only</title>'));
  assert.equal((html.match(/rel="canonical"/g) || []).length, 1);
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld.name, 'Shawn Ward – Forward Motions EP');
  assert.equal(ld.gtin13, '4251804189613');
  assert.equal(ld.offers.itemCondition, 'https://schema.org/NewCondition');
  // Envio y devoluciones (Search Console, Merchant listings).
  assert.equal(ld.offers.shippingDetails.length, 4);
  const es = ld.offers.shippingDetails[0];
  assert.deepEqual(es.shippingDestination, [{ '@type': 'DefinedRegion', addressCountry: 'ES' }]);
  assert.deepEqual(es.shippingRate, { '@type': 'MonetaryAmount', value: '7.87', currency: 'EUR' });
  assert.deepEqual(es.deliveryTime.handlingTime, { '@type': 'QuantitativeValue', minValue: 1, maxValue: 3, unitCode: 'DAY' });
  assert.equal(ld.offers.shippingDetails[1].shippingDestination.length, 26);
  const dev = ld.offers.hasMerchantReturnPolicy;
  assert.equal(dev.merchantReturnDays, 14);
  assert.equal(dev.returnFees, 'https://schema.org/ReturnFeesCustomerResponsibility');
  assert.ok(dev.applicableCountry.length <= 50 && dev.applicableCountry.includes('ES'));
  // Un 2LP (otro tramo de peso), un agotado y un pre-order no anuncian tarifa; la devolucion si.
  const variante = o => ({ variants: { edges: [{ node: { sku: 'FAR04', barcode: '', price: { amount: '20.99' }, quantityAvailable: 2, ...o } }] } });
  const ldDe = n => JSON.parse(renderProductHtml(PLANTILLA, productosDelCatalogo([n])[0]).match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ldDe(nodo(variante({ weight: 450, weightUnit: 'GRAMS' }))).offers.shippingDetails.length, 4);
  for (const n of [nodo(variante({ weight: 0.9, weightUnit: 'KILOGRAMS' })), nodo(variante({ quantityAvailable: 0 })), nodo({ tags: ['forthcoming', 'release:2027-01-15'] })]) {
    const o = ldDe(n).offers;
    assert.equal(o.shippingDetails, undefined);
    assert.equal(o.hasMerchantReturnPolicy.merchantReturnDays, 14);
  }
  // Dentro de #root y sin esconder.
  assert.ok(/<div id="root"><main[^>]*>/.test(html));
  assert.ok(!html.includes('-9999px'));
  assert.ok(html.includes('<h1 style="font-size:22px;margin:18px 0 6px">Shawn Ward – Forward Motions EP (FAR04)</h1>'));
  assert.ok(html.includes('Tracklist: Back To The Future · Holiday · Night Vibes.'));
  assert.ok(html.includes('Genre: House.'));
  assert.ok(html.includes('<a href="/products/otra/"'));
  // Sin barcode valido, sin gtin.
  const [sin] = productosDelCatalogo([nodo()]);
  const ld2 = JSON.parse(renderProductHtml(PLANTILLA, sin).match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.ok(!Object.keys(ld2).some(k => k.startsWith('gtin')));
  // El pie entra dentro de #root, detras de la ficha.
  const conPie = conPiePoliticas(html);
  assert.ok(/<\/main><footer[^>]*><nav aria-label="Store policies">/.test(conPie));
});

test('pie de politicas: enlaces con barra final (sin redireccion 308)', () => {
  const html = conPiePoliticas(PLANTILLA);
  assert.ok(html.includes('<a href="/shipping/"'));
  assert.ok(!/<a href="\/shipping"/.test(html));
});

test('portada y pie: identidad del negocio a la vista (Merchant Center)', () => {
  const html = conPiePoliticas(renderHomeHtml(PLANTILLA));
  assert.ok(!html.includes('<title>houseonly</title>'));
  assert.ok(/<title>House Only — Vinyl Record Store/.test(html));
  assert.ok(html.includes('<meta name="description"'));
  const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
  assert.equal(ld['@type'], 'OnlineStore');
  assert.equal(ld.legalName, 'Telsnap S.L.');
  assert.equal(ld.address.addressCountry, 'ES');
  assert.equal(ld.email, 'info@houseonly.store');
  // El pie nombra a la sociedad y deja el correo sin ofuscar por Cloudflare.
  assert.ok(html.includes('operated by Telsnap S.L.'));
  assert.ok(/<!--email_off-->[^<]*VAT ESB75303990[\s\S]*mailto:info@houseonly\.store[\s\S]*<!--\/email_off-->/.test(html));
  // La canonical de la plantilla se conserva en la portada.
  assert.ok(html.includes('<link rel="canonical" href="https://houseonly.store/" />'));
});

test('about: pagina propia, enlazada en el pie, con la sociedad y el contacto', async () => {
  const { POLICY_PAGES, ABOUT_PAGE, policyPageFor } = await import('./policies.mjs');
  assert.equal(policyPageFor('/about/').type, 'ABOUT');
  assert.ok(POLICY_PAGES.find(p => p.path === '/about').local);
  assert.ok(ABOUT_PAGE.html.includes('Telsnap S.L.'));
  assert.ok(ABOUT_PAGE.html.includes('info@houseonly.store'));
  const pie = conPiePoliticas(PLANTILLA);
  assert.ok(pie.includes('<a href="/about/"'));
  assert.ok(pie.includes('instagram.com/onlyhouseonly'));
});

test('sitemap: una URL por slug aunque dos discos lo compartan', () => {
  const productos = productosDelCatalogo([
    nodo({ title: 'Wind On Water', vendor: 'Fresh & Low', variants: { edges: [{ node: { sku: 'RXT-05', price: { amount: '12' } } }] } }),
    nodo({ title: 'Wind On Water', vendor: 'Fresh & Low', variants: { edges: [{ node: { sku: 'RXT-05R', price: { amount: '12' } } }] } }),
  ]);
  assert.equal(productos.length, 2);
  const xml = renderSitemap(productos);
  assert.equal((xml.match(/\/products\/fresh-and-low-wind-on-water\//g) || []).length, 1);
});

test('slug repetido: la pagina es del id mas bajo y se avisa de los demas', () => {
  const p = (id, handle, slug) => ({ id: `gid://shopify/Product/${id}`, handle, slug });
  // 9 < 10: se comparan como numeros, no como texto
  const r = repartoDeFichas([p(10, 'tlm035', 'best-of'), p(9, 'tlm025', 'best-of'), p(1, 'otro', 'otro')]);
  assert.equal(r.fichas.get('best-of').handle, 'tlm025');
  assert.deepEqual(r.repetidas.map(x => [x.slug, x.ficha.handle, x.sinFicha.map(y => y.handle)]), [['best-of', 'tlm025', ['tlm035']]]);
  const j = JSON.parse(renderFichas(r, 't'));
  assert.deepEqual(j, { generado: 't', fichas: { 'best-of': 'tlm025', otro: 'otro' }, repetidas: [{ slug: 'best-of', ficha: 'tlm025', sinFicha: ['tlm035'] }] });
});

test('tag slug:catalogo: el catalogo va al final del slug, solo con el tag', () => {
  const tags = ['vinyl', 'slug:catalogo'];
  assert.equal(makeSlug('Ten Lovers Music', 'Best Of Various', 'TLM025', tags), 'ten-lovers-music-best-of-various-tlm025');
  assert.equal(makeSlug('CV313', 'FADING LIGHTS [REMASTERED]', 'ECHOSPACEDETROIT 15-RE', tags), 'cv313-fading-lights-remastered-echospacedetroit-15-re');
  assert.equal(makeSlug('Ten Lovers Music', 'Best Of Various', 'TLM035', ['vinyl']), 'ten-lovers-music-best-of-various');
  assert.equal(makeSlug('House Only', '', 'FS004', tags), 'fs004');
  // El prerender lee el tag del producto
  const [p] = productosDelCatalogo([{ id: 'gid://shopify/Product/1', title: 'Best Of Various', vendor: 'Ten Lovers Music', handle: 'tlm025', tags, descriptionHtml: '', variants: { edges: [{ node: { sku: 'TLM025' } }] }, images: { edges: [] } }]);
  assert.equal(p.slug, 'ten-lovers-music-best-of-various-tlm025');
});
