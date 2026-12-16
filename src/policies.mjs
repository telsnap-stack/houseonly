// Paginas de politicas de la tienda. Una sola lista para el pie y las rutas de
// la app (src/App.jsx) y para el prerender y el sitemap (scripts/prerender.mjs).
//
// El TEXTO de cada pagina no vive aqui: sale de Shopify (shop.shopPolicies, por
// el worker: ?action=shop-policies), asi que si se cambia una politica en el
// admin de Shopify, el siguiente build la recoge. Aqui solo van la ruta, el
// tipo de politica de Shopify y el <title>/description de cada pagina.
export const POLICY_PAGES = [
  { path: '/about',    type: 'ABOUT',               label: 'About',        title: 'About House Only',   description: 'Who runs House Only, where we are and how the shop works: an independent vinyl record store in Madrid, Spain.', local: true },
  { path: '/shipping', type: 'SHIPPING_POLICY',     label: 'Shipping',     title: 'Shipping Policy',    description: 'How House Only ships vinyl records worldwide from Madrid: carriers, delivery times and costs.' },
  { path: '/returns',  type: 'REFUND_POLICY',       label: 'Returns',      title: 'Returns & Refunds',  description: 'How to return a record bought at House Only, what can be returned and how refunds work.' },
  { path: '/contact',  type: 'CONTACT_INFORMATION', label: 'Contact',      title: 'Contact',            description: 'Get in touch with House Only: email, Instagram and our Discogs store.' },
  { path: '/privacy',  type: 'PRIVACY_POLICY',      label: 'Privacy',      title: 'Privacy Policy',     description: 'What personal data House Only collects, why, and how you can access or delete it.' },
  { path: '/terms',    type: 'TERMS_OF_SERVICE',    label: 'Terms',        title: 'Terms of Service',   description: 'The terms that apply when you browse and buy records at House Only.' },
  { path: '/legal',    type: 'LEGAL_NOTICE',        label: 'Legal Notice', title: 'Legal Notice',       description: 'Who runs House Only: company details and legal information.' },
];

// Lo que /contact ensena ademas del texto de Shopify.
export const CONTACT_LINKS = {
  email: 'info@houseonly.store',
  instagram: { label: '@onlyhouseonly', url: 'https://www.instagram.com/onlyhouseonly/' },
  discogs: { label: 'Discogs store', url: 'https://www.discogs.com/seller/houseonly/profile' },
};

// Quien esta detras de la tienda. Va en el pie de todas las paginas (app y
// HTML prerenderizado) y en el JSON-LD de la portada: Google Merchant Center
// suspende por "Misrepresentation" si no ve la identidad del negocio a la vista.
// Mismos datos que /legal y que Business info de Merchant Center.
export const BUSINESS = {
  name: 'House Only',
  legalName: 'Telsnap S.L.',
  vat: 'ESB75303990',
  street: 'Avenida de Pesadilla 20',
  postalCode: '28708',
  city: 'Fuente del Fresno',
  region: 'Madrid',
  country: 'Spain',
  countryCode: 'ES',
  about: 'House Only is an independent record shop in Madrid, Spain. We sell new, sealed vinyl — house, deep house, techno, electro and drum & bass — and ship worldwide.',
};
export const BUSINESS_LINE = `${BUSINESS.name} is operated by ${BUSINESS.legalName} · VAT ${BUSINESS.vat} · ${BUSINESS.street}, ${BUSINESS.postalCode} ${BUSINESS.city}, ${BUSINESS.region}, ${BUSINESS.country}`;
// Aviso de impuestos. Desde 2026-12 (decision de Eduardo, por la norma de
// consumo y por Merchant Center): en la UE el precio que se ve YA lleva el IVA
// (mercado "European Union" de Shopify, src/pais.mjs); fuera de la UE se ve y
// se cobra el precio base, sin IVA. Antes los precios iban sin IVA para todos y
// se sumaba en el checkout.
export const TAX_NOTE = 'Prices for delivery in the EU include VAT. Orders shipped outside the EU are charged without VAT.';
export const HOME_TITLE = 'House Only — Vinyl Record Store · House, Techno & Electro · Worldwide Shipping';

// ── Envio y devoluciones en el JSON-LD de las fichas ────────────
//
// Search Console (2026-12-16) avisa de que al `offers` de las fichas le faltan
// `shippingDetails` y `hasMerchantReturnPolicy`. El TEXTO de /shipping y
// /returns sale de Shopify; estas cifras son la copia estructurada de lo mismo
// y hay que cambiarlas A LA VEZ que las tarifas de Shopify (Settings →
// Shipping and delivery) y que las dos politicas. Comprobado contra el perfil
// de envio de Shopify y contra ?action=shop-policies el 2026-12-16.
//
// Solo la tarifa mas barata de cada zona y solo el primer tramo de peso (hasta
// 0,675 kg, un disco): es lo que el checkout cobra por la ficha comprada sola.
// Un disco que pese mas (2LP, caja) cae en otro tramo y no lleva
// shippingDetails: mejor nada que una tarifa que el checkout no va a dar.
// Resto del mundo (mas de 150 paises) no se enumera: Google pide los paises
// uno a uno.
const UE = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'SE'];
export const SHIPPING_FIRST_TIER_KG = 0.675;
/** Dias habiles de preparacion ("within 1–3 business days", /shipping y /about). */
export const SHIPPING_HANDLING_DAYS = [1, 3];
/** rate en EUR (España y UE, IVA incluido); transit en dias, como lo nombra el checkout. */
export const SHIPPING_ZONES = [
  { name: 'Spain',          countries: ['ES'],             rate: 7.87,  transit: [5, 15] },
  { name: 'European Union', countries: UE,                 rate: 15.73, transit: [3, 5] },
  { name: 'Rest of Europe', countries: ['GB', 'CH', 'NO'], rate: 13,    transit: [3, 5] },
  { name: 'North America',  countries: ['US', 'CA'],       rate: 33,    transit: [15, 30] },
];
/** /returns: 14 dias desde la entrega, por correo, el envio de vuelta lo paga el cliente. */
export const RETURN_DAYS = 14;

const dias = ([minValue, maxValue]) => ({ '@type': 'QuantitativeValue', minValue, maxValue, unitCode: 'DAY' });

/**
 * `offers.shippingDetails`: un OfferShippingDetails por zona. Vacio si el disco
 * pesa mas que el primer tramo. Un peso 0 (sin peso en Shopify) cuenta como
 * primer tramo, igual que en el checkout.
 * @param {number} pesoKg @returns {object[]}
 */
export function shippingDetailsLd(pesoKg = 0) {
  if (!(Number(pesoKg) <= SHIPPING_FIRST_TIER_KG)) return [];
  return SHIPPING_ZONES.map(z => ({
    '@type': 'OfferShippingDetails',
    shippingRate: { '@type': 'MonetaryAmount', value: z.rate.toFixed(2), currency: 'EUR' },
    shippingDestination: z.countries.map(c => ({ '@type': 'DefinedRegion', addressCountry: c })),
    deliveryTime: {
      '@type': 'ShippingDeliveryTime',
      handlingTime: dias(SHIPPING_HANDLING_DAYS),
      transitTime: dias(z.transit),
    },
  }));
}

/** `offers.hasMerchantReturnPolicy`, para los paises de SHIPPING_ZONES (Google admite hasta 50). */
export function returnPolicyLd() {
  return {
    '@type': 'MerchantReturnPolicy',
    applicableCountry: SHIPPING_ZONES.flatMap(z => z.countries),
    returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow',
    merchantReturnDays: RETURN_DAYS,
    returnMethod: 'https://schema.org/ReturnByMail',
    returnFees: 'https://schema.org/ReturnFeesCustomerResponsibility',
  };
}

// /about no sale de Shopify (no hay politica de ese tipo): el texto vive aqui.
// Google ("Building trust with your customers") pide una pagina "about us" que
// cuente quien es el negocio y como opera. Solo p, h2, a y strong, como las demas.
export const ABOUT_PAGE = {
  title: 'About House Only',
  lastUpdated: '',
  html: `<p>House Only is an independent, one-person record shop based in Madrid, Spain. We sell new vinyl: house, deep house, techno, electro, drum &amp; bass and the music around them, chosen record by record.</p>
<h2>How the shop works</h2>
<p>Records shown as in stock are in our hands in Madrid and ship from here, usually with Correos and always with tracking, within 1–3 business days of your order. Pre-orders are marked as pre-orders, with the expected release date when the label has given one. Payment goes through Shopify's secure checkout, where you see shipping and the full total before you pay.</p>
<p>Delivery times, costs and returns are explained in our <a href="/shipping/">Shipping Policy</a> and <a href="/returns/">Returns &amp; Refunds</a>.</p>
<h2>Prices and taxes</h2>
<p>${TAX_NOTE} Outside the EU, your country may charge import duties and taxes on delivery.</p>
<h2>Who is behind it</h2>
<p>${BUSINESS_LINE}.</p>
<p>Write to us at <a href="mailto:${CONTACT_LINKS.email}">${CONTACT_LINKS.email}</a> and we answer within one business day. You can also find us on <a href="${CONTACT_LINKS.instagram.url}">Instagram ${CONTACT_LINKS.instagram.label}</a> and on <a href="${CONTACT_LINKS.discogs.url}">Discogs</a>, where we sell under the same name.</p>`,
};

/** La pagina de una ruta ("/shipping" o "/shipping/"), o null. */
export function policyPageFor(path) {
  const p = String(path || '').replace(/\/+$/, '') || '/';
  return POLICY_PAGES.find(x => x.path === p) || null;
}
