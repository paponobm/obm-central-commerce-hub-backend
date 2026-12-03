import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// A small, hand-picked Banglish (Bengali written in Latin letters) ->
// Bengali dictionary for this storefront's own domain — not a general
// transliteration engine, just the body-part/symptom words customers
// actually type (e.g. "komor betha", "matha betha") that product
// names/slogans themselves are written in Bengali script for, so a plain
// substring search would otherwise never match them.
const BANGLISH_TO_BENGALI: Record<string, string> = {
  // body parts
  matha: 'মাথা',
  mathay: 'মাথায়',
  komor: 'কোমর',
  komore: 'কোমরে',
  pet: 'পেট',
  pete: 'পেটে',
  gola: 'গলা',
  golay: 'গলায়',
  dat: 'দাঁত',
  daat: 'দাঁত',
  pa: 'পা',
  payer: 'পায়ের',
  chul: 'চুল',
  hat: 'হাত',
  hate: 'হাতে',
  ghar: 'ঘাড়',
  ghare: 'ঘাড়ে',
  chokh: 'চোখ',
  tok: 'ত্বক',
  twok: 'ত্বক',
  mukh: 'মুখ',
  // symptoms / problems
  betha: 'ব্যথা',
  batha: 'ব্যথা',
  bytha: 'ব্যথা',
  bethay: 'ব্যথায়',
  bathay: 'ব্যথায়',
  byathay: 'ব্যথায়',
  jor: 'জ্বর',
  sardi: 'সর্দি',
  kashi: 'কাশি',
  chulkani: 'চুলকানি',
  fata: 'ফাটা',
  fete: 'ফেটে',
  ghao: 'ঘা',
  dad: 'দাদ',
  khushki: 'খুশকি',
  gyastik: 'গ্যাস্ট্রিক',
  gyas: 'গ্যাস',
  mosha: 'মশা',
};

function translateBanglishWords(query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const translated = words
    .map((w) => BANGLISH_TO_BENGALI[w])
    .filter((v): v is string => Boolean(v));
  return Array.from(new Set(translated));
}

// Shared by getProducts and getPriceBounds so both ever match the exact
// same set of products — matches the raw query as typed (Product Name or
// Slogan), plus, for any word recognised as Banglish, its Bengali
// translation against those same two fields, plus any product individually
// tagged (Settings → Focus Keywords, already admin-editable, previously
// only used for the product page's own SEO meta tags) with this term or a
// spelling/script variant of it — e.g. a ringworm product tagged with both
// "দাদ" and "দাউদ", or a Vicks product tagged with both "Vicks" and
// "ভিক্স", is found no matter which spelling a customer actually types.
// Per-product, unlike the fixed dictionary above, since which variants
// apply is different for every product.
export async function buildProductSearchOr(
  prisma: PrismaService,
  search: string,
): Promise<Prisma.ProductChannelWhereInput[]> {
  const terms = Array.from(new Set([search, ...translateBanglishWords(search)]));

  const tagged = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT p.id
    FROM "products" p, unnest(p."focusKeywords") AS kw
    WHERE kw ILIKE ${'%' + search + '%'}
  `;
  const taggedProductIds = tagged.map((t) => t.id);

  return [
    ...terms.flatMap((term) => [
      { name: { contains: term, mode: 'insensitive' as const } },
      { product: { name: { contains: term, mode: 'insensitive' as const } } },
      { product: { slogan: { contains: term, mode: 'insensitive' as const } } },
    ]),
    ...(taggedProductIds.length > 0
      ? [{ product: { id: { in: taggedProductIds } } }]
      : []),
  ];
}
