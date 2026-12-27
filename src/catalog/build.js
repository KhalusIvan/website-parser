// Builds one catalog from all scraped shops: every product once, with the cheapest supplier's price,
// the best texts, photos and characteristics, in one category tree.
import { alignAttributes, valueTranslator } from '../core/align.js';
import { RUSSIAN_NAMES, canonicalAttribute, cleanValue } from './attributes.js';
import { cleanDescription, dropParagraphs, plainText, textLength } from './html.js';
import { groupOffers, loadOffers } from './offers.js';
import { matchPartner, nameSimilarity, readPartnerFile } from './partner.js';
import { CATEGORIES, categoryPath, classify } from './taxonomy.js';
import { slugify } from './slug.js';

/** How good a shop's photos are (from sampling: size of the originals, padding, upscaling). */
const PHOTO_QUALITY = {
  jrl: 1, spl: 1, immortal: 1, gloriana: 1, vroda: 0.95, jaguar: 0.95, mrd: 0.9, babyliss: 0.9,
  spl4barber: 0.9, moser: 0.85, gama: 0.85, kucheryawiy: 0.7,
};
const MAX_PHOTOS = 10;

/**
 * Gifts that ended for us but still show on the suppliers' sites, by our product code: the gift goes from
 * the name ("… + подарунок"), from the description (the paragraphs about the offer) and from the photos
 * (the ones that show it; a part of the supplier's photo address, enough to tell it from the others).
 */
const ENDED_GIFTS = [
  // GA.MA iQ2 / iQ3 Perfetto: the stand / holder as a present (December 2026)
  { sku: 'PH6075.BK', photos: ['ga-ma-iq-2-perfetto-black-ph6075-bk-3-'] },
  { sku: 'PH6075.PK', photos: ['catalog/fen/iq3/2-', 'catalog/fen/iq2/6-'] },
  { sku: 'PH6080.BK', photos: ['ga-ma-iq-3-perfetto-black-ph6080-bk-14-'] },
  { sku: 'PH6080.PK', photos: ['ga-ma-iq-3-perfetto-rose-gold-ph6080-pk-19-'] },
];
const GIFT_NAME = /\s*\+\s*(у |в )?подар(унок|ок)(?!\p{L})/giu;
const GIFT_TEXT = /подарун|подарок|подарк|спеціальна пропозиція|специальное предложение/iu;

/** A product of ENDED_GIFTS without its gift (the others as they are). */
export function withoutEndedGift(p) {
  const gift = ENDED_GIFTS.find((g) => g.sku === p.sku);
  if (!gift) return p;
  const descriptionUa = dropParagraphs(p.descriptionUa, GIFT_TEXT);
  const descriptionRu = dropParagraphs(p.descriptionRu, GIFT_TEXT);
  return {
    ...p,
    nameUa: p.nameUa.replace(GIFT_NAME, '').trim(),
    nameRu: p.nameRu.replace(GIFT_NAME, '').trim(),
    descriptionUa,
    descriptionRu,
    metaDescriptionUa: metaDescription(descriptionUa),
    metaDescriptionRu: metaDescription(descriptionRu),
    photoUrls: p.photoUrls.filter((url) => !gift.photos.some((part) => url.includes(part))),
  };
}

/**
 * A supplier's name with a wrong code in it (the code itself is right): our code -> the wrong one in the name.
 * Checked by hand: a similar code in a name is often another product (a part, a variant), so no guessing.
 */
const NAME_CODE_FIXES = {
  // the code is the one of the shop's 1C (KeyCRM); the names of the suppliers have another one
  '4314-0475': '4314-0470', // Wahl Turbo Booster 3400 Ergo Light
  '08081-216': '08081-016', // Wahl Detailer
  'BAB2232E': 'BAB2230E', // BaByliss styler 19 mm
  '4417-0470': '4417-0472', // Wahl Cutek Advanced
  'JRL-JPF004-5': 'JRL-JPF004-4', // JRL dustbin board
  'S08148-7035': 'S08148-7030', // Wahl control board
};

/** The product with the code in its name put right (NAME_CODE_FIXES; the others as they are). */
export function withRightCodeInName(p) {
  const wrong = NAME_CODE_FIXES[p.sku];
  if (!wrong) return p;
  const fix = (name) => name.split(wrong).join(p.sku);
  return { ...p, nameUa: fix(p.nameUa), nameRu: fix(p.nameRu) };
}

const byContent = (a, b) => a.rank - b.rank || textLength(b.ua.description) - textLength(a.ua.description);
const hasCyrillic = (s) => /\p{Script=Cyrillic}/u.test(s);

/** A price below half of every other shop's price is taken for an error (or another pack size). */
const OUTLIER = 0.5;

/**
 * The offer whose price the customer gets: the cheapest one in stock (else the cheapest one), skipping
 * prices that look wrong. Returns { offer, note }.
 */
export function priceOffer(offers) {
  const priced = offers.filter((o) => o.effectivePrice > 0);
  const inStock = priced.filter((o) => o.available);
  const pool = [...(inStock.length ? inStock : priced)].sort((a, b) => a.effectivePrice - b.effectivePrice || a.rank - b.rank);
  const skipped = [];
  for (const o of pool) {
    // compared with the cheapest other shop: two shops agreeing on a low price is not an error
    const cheapestOther = Math.min(...priced.filter((x) => x !== o).map((x) => x.effectivePrice));
    if (Number.isFinite(cheapestOther) && o.effectivePrice < cheapestOther * OUTLIER && o !== pool.at(-1)) {
      skipped.push(`${o.source} ${o.effectivePrice}`);
      continue;
    }
    return { offer: o, note: skipped.length ? `skipped (less than half of other shops): ${skipped.join(', ')}` : '' };
  }
  return { offer: pool[0] ?? null, note: '' };
}

/** The description: the official store's, unless another shop's is much more complete. */
function descriptionOffer(offers) {
  const withText = offers.filter((o) => textLength(cleanDescription(o.ua.description)) > 0);
  if (!withText.length) return null;
  const longest = Math.max(...withText.map((o) => textLength(cleanDescription(o.ua.description))));
  return withText.sort(byContent).find((o) => textLength(cleanDescription(o.ua.description)) >= longest * 0.4);
}

/** Shops whose photos show another product, by our code: their photos are not taken for it. */
const WRONG_PHOTOS = {
  '4360-0470': ['kucheryawiy'], // Wahl Protect: kucheryawiy shows the Vanquish dryer
};

/** The photo set: most photos, weighted by the shop's photo quality (not from WRONG_PHOTOS shops). */
export function photoOffer(offers, sku = '') {
  offers = offers.filter((o) => !(WRONG_PHOTOS[sku] ?? []).includes(o.source));
  const score = (o) => Math.min((o.ua.images ?? '').split(';').filter(Boolean).length, MAX_PHOTOS) * (PHOTO_QUALITY[o.source] ?? 0.8);
  return [...offers].filter((o) => o.ua.images).sort((a, b) => score(b) - score(a) || a.rank - b.rank)[0] ?? null;
}

/** The brand: the official store's, else the one most shops show. */
function productBrand(offers) {
  const official = offers.find((o) => o.official && o.brand);
  if (official) return official.brand;
  const votes = new Map();
  for (const o of offers) if (o.brand) votes.set(o.brand, (votes.get(o.brand) ?? 0) + 1);
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
}

/**
 * Characteristics merged from all shops (official store first), one value per attribute:
 * [{ ua, ru, valueUa, valueRu, source }].
 */
function mergeSpecs(offers, aligned, ruNames, translate, extra) {
  const specs = new Map();
  for (const o of offers) {
    const ruMap = aligned.get(o.source);
    for (const [name, value] of Object.entries(o.ua.specs)) {
      const ua = canonicalAttribute(name);
      if (!ua || specs.has(ua) || !cleanValue(value)) continue;
      const ruName = ruMap?.get(name);
      const ruValue = ruName && o.ru?.specs[ruName];
      specs.set(ua, {
        ua,
        ru: ruNames.get(ua) ?? '',
        valueUa: cleanValue(value),
        // no Russian page: numbers and Latin texts are the same, Ukrainian words are translated
        valueRu: ruValue ? cleanValue(ruValue) : hasCyrillic(value) ? cleanValue(translate(value)) : cleanValue(value),
        source: o.source,
      });
    }
  }
  for (const [ua, value] of Object.entries(extra)) {
    if (value && !specs.has(ua)) specs.set(ua, { ua, ru: ruNames.get(ua) ?? '', valueUa: value, valueRu: translate(value) || value, source: '' });
  }
  return [...specs.values()];
}

/** Russian attribute names: fixed ones for merged names, else the name the shops use (most products). */
function russianAttributeNames(offers, aligned) {
  const votes = new Map();
  for (const o of offers) {
    const map = aligned.get(o.source);
    if (!map || !o.ru) continue;
    for (const name of Object.keys(o.ua.specs)) {
      const ua = canonicalAttribute(name);
      const ru = map.get(name);
      if (!ua || !ru) continue;
      if (!votes.has(ua)) votes.set(ua, new Map());
      const clean = ru.replace(/\s+Удалити$/i, '').trim();
      votes.get(ua).set(clean, (votes.get(ua).get(clean) ?? 0) + 1);
    }
  }
  const names = new Map(Object.entries(RUSSIAN_NAMES));
  for (const [ua, v] of votes) if (!names.has(ua)) names.set(ua, [...v].sort((a, b) => b[1] - a[1])[0][0]);
  return names;
}

const metaDescription = (html, max = 160) => {
  const text = plainText(html);
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
};

/**
 * OpenCart keeps resized copies in image/cache/ ("x-1300x1300.jpg"); the original upload is usually
 * bigger or at least not upscaled. Returns the URLs to try, best first.
 */
export function photoCandidates(url) {
  const m = url.match(/^(https?:\/\/[^/]+)\/(?:[a-z]{2}\/)?image\/cache\/(?:webp\/)?(catalog\/.+?)(?:-\d+x\d+)+(?:-\d+)?\.(\w+)$/i);
  if (!m) return [url];
  const base = `${m[1]}/image/${m[2]}`;
  const exts = [...new Set([m[3], m[3] === 'webp' ? 'jpg' : null, m[3] === 'webp' ? 'png' : null, 'jpg', 'png', 'jpeg'].filter(Boolean))];
  return [...exts.map((e) => `${base}.${e}`), url];
}

/**
 * partnerFile: the partner's product list (.xlsx/.csv). When given, the catalog only has products the
 * partner sells, with the partner's code as SKU; the rest is listed in `review`.
 */
export async function buildCatalog({ dir = 'output', partnerFile = null, log = console.log } = {}) {
  const offers = await loadOffers(dir, { log });
  const aligned = alignAttributes(offers);
  const ruNames = russianAttributeNames(offers, aligned);
  const translate = valueTranslator(offers, aligned);
  let groups = groupOffers(offers);
  log(`${offers.length} offers from ${new Set(offers.map((o) => o.source)).size} shops -> ${groups.length} products`);

  let partner = null;
  let review = null;
  if (partnerFile) {
    const items = await readPartnerFile(partnerFile);
    const { matched, conflicts, unusedItems } = matchPartner(groups, items);
    const notInPartner = groups.filter((g) => !matched.has(g.key) && !conflicts.some((c) => c.product === g));
    review = {
      notInPartner,
      conflicts: conflicts.map((c) => ({ ...c, winner: groups.find((g) => matched.get(g.key) === c.item) })),
      partnerOnly: unusedItems,
    };
    partner = matched;
    groups = groups.filter((g) => matched.has(g.key));
    log(`Partner list: ${items.length} items; ${groups.length} products found in it, ${notInPartner.length} not in it, ${conflicts.length} share a code with a better match, ${unusedItems.length} partner items have no product on the sites`);
  }

  const products = [];
  const unclassified = [];
  for (const group of groups) {
    const list = [...group.offers].sort(byContent);
    const main = list[0];
    const { offer: price, note: priceNote } = priceOffer(list);
    const text = descriptionOffer(list) ?? main;
    const sku = partner?.get(group.key)?.code ?? (main.sku || list.find((o) => o.sku)?.sku || '');
    const photos = photoOffer(list, sku);
    const categoryId = list.map((o) => classify(o.source, o.ua.category, o.ua.name)).find(Boolean) ?? null;
    if (!categoryId) unclassified.push(main);

    const ruText = text.ru ? text : list.find((o) => o.ru && textLength(o.ru.description)) ?? list.find((o) => o.ru);
    const descriptionUa = cleanDescription(text.ua.description);
    const descriptionRu = ruText ? cleanDescription(ruText.ru.description) : '';
    const nameRu = main.ru?.name ?? list.find((o) => o.ru)?.ru.name ?? '';
    // Moser is sold under the Wahl brand in the shop; the real maker goes along (the shop hides Moser out of stock)
    const maker = productBrand(list);
    const brand = maker === 'Moser' ? 'Wahl' : maker;
    const line = list.find((o) => o.line)?.line ?? '';

    products.push({
      key: group.key,
      // the partner's code when there is a partner list, else the article of the best shop
      sku,
      partnerName: partner?.get(group.key)?.name ?? '',
      brand,
      maker,
      categoryId: categoryId ?? 'tools-other',
      nameUa: main.ua.name.replace(/\s+/g, ' ').trim(),
      nameRu: nameRu.replace(/\s+/g, ' ').trim(),
      descriptionUa,
      descriptionRu,
      metaDescriptionUa: metaDescription(descriptionUa),
      metaDescriptionRu: metaDescription(descriptionRu),
      price: price ? price.price || price.effectivePrice : 0,
      special: price && price.special && price.special < price.price ? price.special : 0,
      available: list.some((o) => o.available && o.effectivePrice > 0),
      // a shop says "знято з виробництва": the shop hides it
      discontinued: list.some((o) => o.discontinued),
      priceSource: price?.source ?? '',
      priceNote,
      priceLink: price?.ua.link ?? '',
      contentSource: main.source,
      descriptionSource: descriptionUa ? text.source : '',
      photoSource: photos?.source ?? '',
      photoUrls: photos ? [...new Set(photos.ua.images.split(';').filter(Boolean))].slice(0, MAX_PHOTOS) : [],
      specs: mergeSpecs(list, aligned, ruNames, translate, { 'Серія': line }),
      offers: list.map((o) => ({
        source: o.source,
        link: o.ua.link,
        category: o.ua.category ?? '',
        linkRu: o.ru?.link ?? '',
        sku: o.sku,
        price: o.price,
        special: o.special && o.special < o.price ? o.special : 0,
        available: o.available,
      })),
    });
    products[products.length - 1] = withRightCodeInName(withoutEndedGift(products.at(-1)));
  }
  if (unclassified.length) log(`${unclassified.length} products without a category rule -> "tools-other": ${unclassified.slice(0, 5).map((o) => o.ua.name).join(' | ')}`);

  // ids, SEO keywords (unique per language), sorted by category tree order then name
  const order = new Map(CATEGORIES.map((c) => [c.id, c.sort]));
  products.sort((a, b) => order.get(a.categoryId) - order.get(b.categoryId) || a.brand.localeCompare(b.brand) || a.nameUa.localeCompare(b.nameUa, 'uk'));
  const used = { ua: new Set(), ru: new Set() };
  const unique = (lang, base) => {
    let slug = base || 'product';
    for (let i = 2; used[lang].has(slug); i++) slug = `${base}-${i}`;
    used[lang].add(slug);
    return slug;
  };
  products.forEach((p, i) => {
    p.id = i + 1;
    p.seoUa = unique('ua', slugify(p.nameUa, 'uk'));
    p.seoRu = unique('ru', slugify(p.nameRu || p.nameUa, 'ru'));
  });
  // matches by code whose names have little in common (the partner often writes in Russian or
  // differently; these are worth a look)
  if (review) {
    review.checkNames = products
      .map((p) => ({ product: p, similarity: nameSimilarity(p.nameUa, p.partnerName) }))
      .filter((x) => x.similarity < 0.25)
      .sort((a, b) => a.similarity - b.similarity);
  }
  return { products, review, categories: CATEGORIES.map((c) => ({ ...c, pathUa: categoryPath(c.id, 'ua'), pathRu: categoryPath(c.id, 'ru') })) };
}
