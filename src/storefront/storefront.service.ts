import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Channel, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { toNumber } from '../common/decimal.util';
import { buildProductSearchOr } from '../common/banglish-search.util';
import { StorefrontCreateOrderDto } from './dto/storefront-create-order.dto';
import { StorefrontCheckoutLeadDto } from './dto/storefront-checkout-lead.dto';

// Join loading: the product, its images, category, brand and stock come back
// in one round trip instead of one query per relation.
const productChannelWithProduct =
  Prisma.validator<Prisma.ProductChannelDefaultArgs>()({
    include: {
      product: {
        include: {
          images: { orderBy: { sortOrder: 'asc' } },
          category: true,
          brand: true,
          inventory: true,
          // Extra categories (on top of the single `category` above) — lets
          // a product show up under more than one storefront category page.
          categories: { include: { category: true } },
          // Only for the Flash Deal card's "৳min–৳max" range on variant
          // products — negligible extra cost on a single-product join.
          variants: {
            where: { deletedAt: null, isActive: true },
            orderBy: { sortOrder: 'asc' },
          },
        },
      },
    },
  });

type ProductChannelWithProduct = Prisma.ProductChannelGetPayload<
  typeof productChannelWithProduct
>;

@Injectable()
export class StorefrontService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
  ) {}

  // Public-safe subset of the channel row — never the full record (no
  // domain/soft-delete internals leaking to an unauthenticated storefront
  // request). themeConfig itself is internal shape; only known, validated
  // sub-keys are ever surfaced, and only when their own enabled flag is set.
  getConfig(channel: Channel) {
    type RawCoupon = {
      enabled: boolean;
      label: string;
      code: string;
      discountPercent?: number;
    };
    // Older saves stored trustBadges as plain strings (fixed 4 slots, no
    // icon choice) or objects without an `enabled` flag yet; normalized
    // below so a channel saved before an upgrade still renders correctly
    // until it's saved again. Missing `enabled` defaults to on, matching
    // pre-toggle behavior.
    type RawTrustBadge =
      string | { text?: string; icon?: string; enabled?: boolean };
    const DEFAULT_ICONS = ['shield', 'cash', 'truck', 'clock'];
    type RawComboTier = {
      title?: string;
      description?: string;
      enabled?: boolean;
      discountPercent?: number;
      freeDelivery?: boolean;
      vip?: boolean;
    };
    type RawComboBanner = {
      newBadge?: boolean;
      title?: string;
      description?: string;
      tiers?: RawComboTier[];
      enabled?: boolean;
    };
    type RawSocialLink = { platform?: string; url?: string };
    type RawSpendingReward = {
      amount?: number;
      description?: string;
      discountPercent?: number;
      freeDelivery?: boolean;
    };
    type RawQuantityDiscount = {
      quantity?: number;
      discountPercent?: number;
      description?: string;
    };
    type RawCouponEntry = {
      code?: string;
      discountPercent?: number;
      description?: string;
    };
    type RawBrand = {
      name?: string;
      logoUrl?: string;
      link?: string;
      enabled?: boolean;
    };
    const theme = channel.themeConfig as {
      heroCoupon?: RawCoupon;
      heroSlides?: {
        image: string;
        title?: string;
        description?: string;
        coupon?: RawCoupon;
      }[];
      heroBannerEnabled?: boolean;
      trustBadges?: RawTrustBadge[];
      comboBanners?: RawComboBanner[];
      customerCarePhone?: string;
      socialLinks?: RawSocialLink[];
      minimumOrderAmount?: number;
      spendingRewards?: RawSpendingReward[];
      quantityDiscounts?: RawQuantityDiscount[];
      deliveryCharge?: number;
      coupons?: RawCouponEntry[];
      brands?: RawBrand[];
      googleAnalyticsId?: string;
      metaPixelId?: string;
      googleTagManagerId?: string;
      googleSiteVerification?: string;
    } | null;

    const toPublicCoupon = (c?: RawCoupon) =>
      c?.enabled ? { label: c.label, code: c.code } : null;

    const trustBadges = (theme?.trustBadges ?? [])
      .map((b, i) =>
        typeof b === 'string'
          ? {
              text: b,
              icon: DEFAULT_ICONS[i % DEFAULT_ICONS.length],
              enabled: true,
            }
          : {
              text: b.text ?? '',
              icon: b.icon ?? DEFAULT_ICONS[i % DEFAULT_ICONS.length],
              enabled: b.enabled ?? true,
            },
      )
      // Off badges never reach the storefront at all.
      .filter((b) => b.text.trim() && b.enabled)
      .map((b) => ({ text: b.text, icon: b.icon }));

    // No hardcoded fallback — empty/omitted means no banner renders at all,
    // same honesty rule as trustBadges. Up to 2 (enforced on write by the
    // DTO; capped again here defensively).
    // Off combos never reach the storefront at all — missing `enabled`
    // defaults to on, matching pre-toggle behavior.
    const comboBanners = (theme?.comboBanners ?? [])
      .filter((c) => c.title?.trim() && (c.enabled ?? true))
      .slice(0, 2)
      .map((c) => ({
        newBadge: c.newBadge ?? false,
        title: c.title ?? '',
        description: c.description ?? '',
        tiers: (c.tiers ?? [])
          .filter((t) => t.enabled && t.title?.trim())
          .map((t) => ({
            title: t.title ?? '',
            description: t.description ?? '',
            ...(t.discountPercent
              ? { discountPercent: t.discountPercent }
              : {}),
            ...(t.freeDelivery ? { freeDelivery: true } : {}),
            // Just the flag — reaching this tier earns a real, unique
            // coupon the backend generates on the spot (see VipCoupon),
            // never an admin-typed code to leak here.
            ...(t.vip ? { vip: true } : {}),
          })),
      }));

    const socialLinks = (theme?.socialLinks ?? [])
      .filter((s) => s.platform?.trim() && s.url?.trim())
      .map((s) => ({ platform: s.platform as string, url: s.url as string }));

    // "আমাদের ব্র্যান্ড" homepage row — off/incomplete rows never reach the
    // storefront at all, same honesty rule as trustBadges.
    const brands = (theme?.brands ?? [])
      .filter(
        (b) => b.name?.trim() && b.logoUrl?.trim() && b.link?.trim() && (b.enabled ?? true),
      )
      .map((b) => ({
        name: b.name as string,
        logoUrl: b.logoUrl as string,
        link: b.link as string,
      }));

    // Lowest amount first — the cart drawer walks this in order to decide
    // which ones are already met (stacked success bars) vs. the next one
    // still in progress.
    const spendingRewards = (theme?.spendingRewards ?? [])
      .filter((r) => r.description?.trim() && (r.amount ?? 0) > 0)
      .map((r) => ({
        amount: r.amount as number,
        description: r.description as string,
        ...(r.discountPercent ? { discountPercent: r.discountPercent } : {}),
        ...(r.freeDelivery ? { freeDelivery: true } : {}),
      }))
      .sort((a, b) => a.amount - b.amount);

    // Lowest quantity first — the product page's buy-box walks this to
    // build its tiles (1, then one per configured quantity), and the cart
    // drawer uses the same order to find "the next tier" for its hint.
    const quantityDiscounts = (theme?.quantityDiscounts ?? [])
      .filter((q) => (q.quantity ?? 0) >= 2 && (q.discountPercent ?? 0) > 0)
      .map((q) => ({
        quantity: q.quantity as number,
        discountPercent: q.discountPercent as number,
        ...(q.description?.trim() ? { description: q.description.trim() } : {}),
      }))
      .sort((a, b) => a.quantity - b.quantity);

    return {
      name: channel.name,
      logoUrl: channel.logoUrl,
      heroCoupon: toPublicCoupon(theme?.heroCoupon),
      heroSlides: (theme?.heroSlides ?? []).map((s) => ({
        image: s.image,
        title: s.title || undefined,
        description: s.description || undefined,
        coupon: toPublicCoupon(s.coupon),
      })),
      // Missing means on, same as the admin's own default for channels
      // configured before this toggle existed.
      heroBannerEnabled: theme?.heroBannerEnabled ?? true,
      trustBadges,
      comboBanners,
      customerCarePhone: theme?.customerCarePhone?.trim() || null,
      socialLinks,
      brands,
      minimumOrderAmount: theme?.minimumOrderAmount || null,
      spendingRewards,
      quantityDiscounts,
      deliveryCharge: theme?.deliveryCharge || null,
      // The merged, de-duplicated coupon list (hero banner + Other
      // Settings), so the storefront can validate a typed code and compute
      // its discount client-side the same way it already does for
      // spendingRewards/quantityDiscounts — createOrder recomputes the same
      // thing server-side rather than trusting this display.
      coupons: [...this.getCouponMap(theme).values()],
      googleAnalyticsId: theme?.googleAnalyticsId?.trim() || null,
      metaPixelId: theme?.metaPixelId?.trim() || null,
      googleTagManagerId: theme?.googleTagManagerId?.trim() || null,
      googleSiteVerification: theme?.googleSiteVerification?.trim() || null,
    };
  }

  // One shared code → discountPercent lookup, built the same way for both
  // getConfig (display) and createOrder (the real charge) so the two can
  // never drift apart — the same reasoning that fixed the gross/net
  // subtotal mismatch elsewhere in this service. Merges the hero banner's
  // own coupon (default + each slide's override) with the Other Settings
  // coupons list; later entries don't overwrite earlier ones with the same
  // code, so the hero banner's rate wins over a same-named Other Settings
  // row.
  private getCouponMap(
    theme: {
      heroCoupon?: {
        enabled?: boolean;
        code?: string;
        discountPercent?: number;
      };
      heroSlides?: {
        coupon?: { enabled?: boolean; code?: string; discountPercent?: number };
      }[];
      coupons?: {
        code?: string;
        discountPercent?: number;
        description?: string;
      }[];
    } | null,
  ): Map<string, { code: string; discountPercent: number; description?: string }> {
    const map = new Map<
      string,
      { code: string; discountPercent: number; description?: string }
    >();
    const add = (
      code?: string,
      discountPercent?: number,
      description?: string,
    ) => {
      const normalized = code?.trim().toUpperCase();
      if (!normalized || !discountPercent || discountPercent <= 0) return;
      if (map.has(normalized)) return;
      map.set(normalized, {
        code: normalized,
        discountPercent,
        ...(description?.trim() ? { description: description.trim() } : {}),
      });
    };
    if (theme?.heroCoupon?.enabled) {
      add(theme.heroCoupon.code, theme.heroCoupon.discountPercent);
    }
    for (const slide of theme?.heroSlides ?? []) {
      if (slide.coupon?.enabled) {
        add(slide.coupon.code, slide.coupon.discountPercent);
      }
    }
    for (const c of theme?.coupons ?? []) {
      add(c.code, c.discountPercent, c.description);
    }
    return map;
  }

  // The combo-builder's pricing-tier amount lives only as admin-entered,
  // Bengali-digit free text (e.g. "৳১,২০০+") — there's no separate numeric
  // field. Mirrors the storefront's own bnToNumber (lib/bn-digits.ts) so the
  // server parses the exact same amount the customer saw qualify.
  private parseTierAmount(title?: string): number {
    const digits = (title ?? '')
      .replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)))
      .replace(/[^0-9]/g, '');
    return digits ? parseInt(digits, 10) : 0;
  }

  // Categories are a shared, global taxonomy in this schema (not
  // channel-scoped) — every storefront sees the same category tree, filtered
  // to published ones via the admin's publish toggle. On top of that, a
  // channel can optionally curate its own subset via
  // themeConfig.categorySlugs (set from the Categories page's own Publish
  // checkboxes, or added to from that channel's Settings page) — omitted
  // (null/undefined) means no restriction, so a channel that's never been
  // curated keeps seeing every published category. An explicit empty array
  // is a real, deliberate restriction (every category unchecked), not the
  // same as "never configured" — mirrors CategoriesService.setCategoryChannels,
  // which only ever treats null as unrestricted.
  async getCategories(channel: Channel) {
    const theme = channel.themeConfig as { categorySlugs?: string[] } | null;
    const slugs = theme?.categorySlugs;
    const categories = await this.prisma.category.findMany({
      where: {
        deletedAt: null,
        isPublished: true,
        ...(slugs ? { slug: { in: slugs } } : {}),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        parentId: true,
        imageUrl: true,
        slogan: true,
        description: true,
      },
      orderBy: { name: 'asc' },
    });
    if (slugs && slugs.length > 0) {
      // Once a channel has explicitly ordered its categories (Settings →
      // Badge & Category, drag/reorder), that order — not the alphabetical
      // default — is what the storefront's category grid shows.
      const order = new Map(slugs.map((s, i) => [s, i]));
      categories.sort(
        (a, b) => (order.get(a.slug) ?? 0) - (order.get(b.slug) ?? 0),
      );
    }
    // Same primary-category-or-tagged-category match as getProducts()'s own
    // categoryId filter, scoped to this channel's published listings — so
    // the count shown next to a category always matches what browsing into
    // it would actually return.
    const counts = await Promise.all(
      categories.map((c) =>
        this.prisma.productChannel.count({
          where: {
            channelId: channel.id,
            isPublished: true,
            product: {
              deletedAt: null,
              OR: [
                { categoryId: c.id },
                { categories: { some: { categoryId: c.id } } },
              ],
            },
          },
        }),
      ),
    );
    return categories.map((c, i) => ({ ...c, productCount: counts[i] }));
  }

  async getProducts(
    channelId: string,
    filters: {
      categoryId?: string;
      search?: string;
      featured?: boolean;
      minPrice?: number;
      maxPrice?: number;
      page?: number;
      limit?: number;
    },
  ) {
    const page = filters.page && filters.page > 0 ? filters.page : 1;
    const limit =
      filters.limit && filters.limit > 0 && filters.limit <= 100
        ? filters.limit
        : 20;

    // Search and price-range each need their own OR block, so they're
    // collected into AND rather than both writing to the same top-level
    // `OR` key (which would silently drop one of them).
    const andConditions: Prisma.ProductChannelWhereInput[] = [];
    if (filters.search) {
      // The search bar's own placeholder invites symptom-style queries
      // (e.g. "দাদ", "ব্যথা", or Banglish like "komor betha") — those words
      // are far more likely to show up in a product's own Slogan/Tagline
      // than in its name, so a match there counts too; see
      // buildProductSearchOr for the Banglish-to-Bengali translation.
      andConditions.push({ OR: await buildProductSearchOr(this.prisma, filters.search) });
    }
    if (filters.minPrice !== undefined || filters.maxPrice !== undefined) {
      // A simple product's real price is its own ProductChannel.price; a
      // variant product has no single price, so it matches when any of its
      // variants' basePrice falls in range (the same range the card itself
      // shows as "৳min–৳max").
      const priceRange: Prisma.DecimalFilter = {
        ...(filters.minPrice !== undefined ? { gte: filters.minPrice } : {}),
        ...(filters.maxPrice !== undefined ? { lte: filters.maxPrice } : {}),
      };
      andConditions.push({
        OR: [
          { product: { hasVariants: false }, price: priceRange },
          {
            product: {
              hasVariants: true,
              variants: { some: { basePrice: priceRange } },
            },
          },
        ],
      });
    }

    const where: Prisma.ProductChannelWhereInput = {
      channelId,
      isPublished: true,
      ...(filters.featured !== undefined
        ? { isFeatured: filters.featured }
        : {}),
      product: {
        isActive: true,
        deletedAt: null,
        // A product matches a category page either via its single primary
        // categoryId, or via the extra ProductCategory tags set in the
        // admin's Publishing tab.
        ...(filters.categoryId
          ? {
              OR: [
                { categoryId: filters.categoryId },
                { categories: { some: { categoryId: filters.categoryId } } },
              ],
            }
          : {}),
      },
      ...(andConditions.length ? { AND: andConditions } : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.productChannel.findMany({
        where,
        ...productChannelWithProduct,
        // Join loading: the product, images, category, brand and stock come back
        // in one round trip instead of one query per relation.
        relationLoadStrategy: 'join',
        // The admin Products list's own manual order (Product.sortOrder,
        // higher = earlier) now drives storefront display order directly —
        // ProductChannel.sortOrder is never actually set from any admin
        // screen today, so it stayed as a tiebreak rather than the primary
        // key here.
        orderBy: [
          { product: { sortOrder: 'desc' } },
          { sortOrder: 'asc' },
          { createdAt: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.productChannel.count({ where }),
    ]);

    return {
      items: rows.map((pc) => this.toPublicProduct(pc)),
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  // The price-filter slider's own "lowest to highest" bounds — the real
  // floor/ceiling across whatever this category/search is currently
  // matching, ignoring any price filter already applied (so the slider's
  // own range never shrinks around a selection already made on it). A
  // variant product contributes each of its variants' basePrice, same as
  // the range its card already shows as "৳min–৳max".
  async getPriceBounds(
    channelId: string,
    filters: { categoryId?: string; search?: string },
  ): Promise<{ min: number; max: number } | null> {
    const searchOr = filters.search
      ? await buildProductSearchOr(this.prisma, filters.search)
      : null;
    const where: Prisma.ProductChannelWhereInput = {
      channelId,
      isPublished: true,
      product: {
        isActive: true,
        deletedAt: null,
        ...(filters.categoryId
          ? {
              OR: [
                { categoryId: filters.categoryId },
                { categories: { some: { categoryId: filters.categoryId } } },
              ],
            }
          : {}),
      },
      ...(searchOr ? { OR: searchOr } : {}),
    };

    const rows = await this.prisma.productChannel.findMany({
      where,
      select: {
        price: true,
        product: {
          select: { hasVariants: true, variants: { select: { basePrice: true } } },
        },
      },
    });

    let min: number | null = null;
    let max: number | null = null;
    for (const pc of rows) {
      const prices =
        pc.product.hasVariants && pc.product.variants.length > 0
          ? pc.product.variants.map((v) => toNumber(v.basePrice))
          : [toNumber(pc.price)];
      for (const p of prices) {
        if (min === null || p < min) min = p;
        if (max === null || p > max) max = p;
      }
    }
    return min === null || max === null ? null : { min, max };
  }

  async getProductBySlug(channelId: string, slug: string) {
    const pc = await this.prisma.productChannel.findFirst({
      where: {
        channelId,
        slug,
        isPublished: true,
        product: { isActive: true, deletedAt: null },
      },
      ...productChannelWithProduct,
      // Join loading: the product, images, category, brand and stock come back
      // in one round trip instead of one query per relation.
      relationLoadStrategy: 'join',
    });
    if (!pc) {
      throw new NotFoundException(`Product "${slug}" not found`);
    }
    return {
      ...this.toPublicProduct(pc),
      seoTitle: pc.seoTitle || pc.product.metaTitle || null,
      seoDescription: pc.seoDescription || pc.product.metaDescription || null,
      focusKeywords: pc.product.focusKeywords || null,
    };
  }

  // Guest checkout — the one mutating, unauthenticated endpoint in the
  // whole API. Two layers of protection before it ever reaches the shared
  // order engine: (1) every item must be actively published on *this*
  // channel — a guessed/leaked productId from another channel's catalog
  // is rejected here, never reaching OrdersService; (2) the DTO has no
  // price field at all, so OrdersService always derives price from this
  // channel's ProductChannel.price server-side, never from client input.
  async createOrder(channel: Channel, dto: StorefrontCreateOrderDto) {
    const theme = channel.themeConfig as {
      minimumOrderAmount?: number;
      spendingRewards?: {
        amount?: number;
        discountPercent?: number;
        freeDelivery?: boolean;
      }[];
      quantityDiscounts?: { quantity?: number; discountPercent?: number }[];
      deliveryCharge?: number;
      heroCoupon?: {
        enabled?: boolean;
        code?: string;
        discountPercent?: number;
      };
      heroSlides?: {
        coupon?: { enabled?: boolean; code?: string; discountPercent?: number };
      }[];
      coupons?: {
        code?: string;
        discountPercent?: number;
        description?: string;
      }[];
      comboBanners?: {
        tiers?: {
          title?: string;
          discountPercent?: number;
          freeDelivery?: boolean;
          enabled?: boolean;
          vip?: boolean;
        }[];
      }[];
      vipCoupon?: { discountPercent?: number };
    } | null;
    const quantityTiers = (theme?.quantityDiscounts ?? [])
      .filter((t) => (t.quantity ?? 0) >= 2 && (t.discountPercent ?? 0) > 0)
      .map((t) => ({
        quantity: t.quantity as number,
        discountPercent: t.discountPercent as number,
      }));

    // Server-authoritative subtotal for the minimum-order gate below — never
    // trusts a client-sent amount, same reasoning as the price-derivation
    // comment above: a variant line prices off its own basePrice (no
    // channel override exists for variants), everything else off this
    // channel's ProductChannel.price. Also where each line's own quantity-
    // tier discount (Settings → Other Settings → Quantity discounts) gets
    // computed — the highest-quantity tier that line's quantity reaches
    // wins (not stacked), same "best tier" rule as spendingRewards.
    let subtotal = 0;
    // Everything EXCEPT combo-builder items — spend-more rewards, the
    // delivery-charge waiver and coupons are all based on this, never the
    // full `subtotal` above. A combo already has its own bundle pricing
    // (Settings → Home Page Combo → Pricing tier cards); letting its value
    // also count toward "spend ৳1,300 get free delivery" or a coupon would
    // double-discount the same taka. minimumOrderAmount still gates on the
    // full `subtotal` — that's "can you check out at all", not a reward.
    let standaloneSubtotal = 0;
    const lineDiscounts: number[] = [];
    const unitPrices: number[] = [];
    for (const item of dto.items) {
      const pc = await this.prisma.productChannel.findUnique({
        where: {
          productId_channelId: {
            productId: item.productId,
            channelId: channel.id,
          },
        },
        include: { product: { select: { isActive: true, deletedAt: true } } },
      });
      if (
        !pc ||
        !pc.isPublished ||
        !pc.product.isActive ||
        pc.product.deletedAt
      ) {
        throw new NotFoundException(
          `Product ${item.productId} is not available on this storefront`,
        );
      }
      let unitPrice = toNumber(pc.price);
      if (item.variantId) {
        const variant = await this.prisma.productVariant.findUnique({
          where: { id: item.variantId },
        });
        if (variant) unitPrice = toNumber(variant.basePrice);
      }
      subtotal += unitPrice * item.quantity;
      if (!item.comboGroupId) standaloneSubtotal += unitPrice * item.quantity;
      unitPrices.push(unitPrice);

      // Combo-builder lines never get the generic per-product quantity-tier
      // discount — once an item joins a combo, the combo's own tiers
      // (below) are the only thing that discounts it.
      const qtyTier = item.comboGroupId
        ? undefined
        : quantityTiers
            .filter((t) => t.quantity <= item.quantity)
            .sort((a, b) => b.quantity - a.quantity)[0];
      lineDiscounts.push(
        qtyTier
          ? Math.round(
              (unitPrice * item.quantity * qtyTier.discountPercent) / 100,
            )
          : 0,
      );
    }

    // "Build your own combo" (ComboBuilder) — every line it adds shares the
    // same client-assigned comboGroupId. Each group's own subtotal is
    // recomputed here from the real unitPrices above (never the client's).
    // Every pricing-tier card (first enabled combo banner — the only one the
    // builder/cart ever use), discount or not, since a free-delivery-only
    // tier (no discountPercent) still needs to be checked for the waiver
    // below.
    const allComboTiers = (theme?.comboBanners?.[0]?.tiers ?? [])
      .filter((t) => t.enabled ?? true)
      .map((t) => ({
        amount: this.parseTierAmount(t.title),
        discountPercent: t.discountPercent,
        freeDelivery: t.freeDelivery,
        vip: t.vip,
      }));
    const comboGroupIds = [
      ...new Set(
        dto.items.map((i) => i.comboGroupId).filter((id): id is string => !!id),
      ),
    ];
    const groupSubtotals = new Map<string, number>();
    dto.items.forEach((item, idx) => {
      if (!item.comboGroupId) return;
      groupSubtotals.set(
        item.comboGroupId,
        (groupSubtotals.get(item.comboGroupId) ?? 0) +
          unitPrices[idx] * item.quantity,
      );
    });
    // The highest-amount tier each group's own subtotal reaches sets that
    // group's discount, replacing the (always-zero, see above) line
    // discount pushed for it a moment ago.
    dto.items.forEach((item, idx) => {
      if (!item.comboGroupId) return;
      const groupSubtotal = groupSubtotals.get(item.comboGroupId) ?? 0;
      const comboPercent =
        allComboTiers
          .filter(
            (t) => groupSubtotal >= t.amount && (t.discountPercent ?? 0) > 0,
          )
          .sort((a, b) => b.amount - a.amount)[0]?.discountPercent ?? 0;
      lineDiscounts[idx] = Math.round(
        (unitPrices[idx] * item.quantity * comboPercent) / 100,
      );
    });
    // Any combo group reaching a tier with `freeDelivery` on waives the
    // order's one flat delivery charge entirely — same real waiver a
    // spend-more reward's own freeDelivery gives, see below.
    const comboFreeDelivery = comboGroupIds.some((groupId) => {
      const groupSubtotal = groupSubtotals.get(groupId) ?? 0;
      return allComboTiers.some(
        (t) => groupSubtotal >= t.amount && t.freeDelivery,
      );
    });
    // Any combo group reaching a VIP-flagged tier earns this order a real,
    // freshly generated coupon (see VipCoupon, below) — just the fact, not
    // which specific tier: the discount it carries comes from Settings →
    // VIP কুপন, one rate per channel, not per tier.
    const vipQualified = comboGroupIds.some((groupId) => {
      const groupSubtotal = groupSubtotals.get(groupId) ?? 0;
      return allComboTiers.some((t) => groupSubtotal >= t.amount && t.vip);
    });

    if (theme?.minimumOrderAmount && subtotal < theme.minimumOrderAmount) {
      throw new BadRequestException(
        `সর্বনিম্ন অর্ডার ৳${theme.minimumOrderAmount}। আরও ৳${theme.minimumOrderAmount - subtotal} এর পণ্য যোগ করুন।`,
      );
    }

    // Settings → Other Settings → Spend-more rewards' discountPercent — the
    // one part of that config that's real, not just cart-drawer copy. The
    // highest-amount tier the subtotal actually qualifies for wins (not
    // summed across tiers); untouched if none of them set a percent.
    const qualifyingDiscountPercent =
      (theme?.spendingRewards ?? [])
        .filter(
          (r) =>
            (r.amount ?? 0) <= standaloneSubtotal &&
            (r.discountPercent ?? 0) > 0,
        )
        .sort((a, b) => (b.amount ?? 0) - (a.amount ?? 0))[0]
        ?.discountPercent ?? 0;

    // The checkout coupon code, if any — matched against the same merged
    // hero-banner + Other Settings lookup getConfig exposes to the
    // storefront, so what the customer saw applied is exactly what's
    // charged here. Doesn't stack with the reward-tier percent above: the
    // better of the two wins, same "best tier, not summed" rule as every
    // other discount in this method.
    const couponEntry = dto.couponCode
      ? this.getCouponMap(theme).get(dto.couponCode.trim().toUpperCase())
      : undefined;
    // A typed code can also be a real, backend-generated VIP coupon (see
    // VipCoupon) — never admin-typed, so it's never in the map above.
    // Already-used is a hard error (real money), same as an invalid general
    // code is already a quiet no-op.
    const vipCouponEntry = dto.couponCode
      ? await this.prisma.vipCoupon.findFirst({
          where: { channelId: channel.id, code: dto.couponCode.trim().toUpperCase() },
        })
      : null;
    if (vipCouponEntry?.usedOrderId) {
      throw new BadRequestException(
        'এই কুপন কোডটি ইতিমধ্যে ব্যবহার করা হয়েছে।',
      );
    }
    const bestDiscountPercent = Math.max(
      qualifyingDiscountPercent,
      couponEntry?.discountPercent ?? 0,
      vipCouponEntry?.discountPercent ?? 0,
    );
    const discount = bestDiscountPercent
      ? Math.round((standaloneSubtotal * bestDiscountPercent) / 100)
      : 0;

    // Settings → Other Settings → Delivery charge — waived whenever any
    // spendingRewards tier the standalone (non-combo) subtotal qualifies for
    // has `freeDelivery` on, OR any combo group's own subtotal reached a
    // pricing-tier card with `freeDelivery` on (comboFreeDelivery above).
    const qualifiesForFreeDelivery =
      (theme?.spendingRewards ?? []).some(
        (r) => (r.amount ?? 0) <= standaloneSubtotal && r.freeDelivery,
      ) || comboFreeDelivery;
    const shippingFee =
      theme?.deliveryCharge && !qualifiesForFreeDelivery
        ? theme.deliveryCharge
        : 0;

    const order = await this.ordersService.createOrder(
      {
        source: 'WEBSITE',
        channelId: channel.id,
        customerName: dto.customerName,
        customerPhone: dto.customerPhone,
        customerEmail: dto.customerEmail,
        shippingAddress: dto.shippingAddress,
        items: dto.items.map((i, idx) => ({
          productId: i.productId,
          variantId: i.variantId,
          quantity: i.quantity,
          discount: lineDiscounts[idx],
        })),
        paymentMethod: dto.paymentMethod,
        notes: dto.notes,
        discount,
        shippingFee,
        isPaid: false,
      },
      undefined,
    );

    // Records the VIP coupon as spent now that the order it was used on
    // really exists. usedOrderId's own unique constraint is the actual
    // enforcement (a concurrent double-submit of the same code has only one
    // winner here); losing this narrow race and letting both orders through
    // is an acceptable trade-off for not holding the whole checkout in a
    // transaction just for this.
    if (vipCouponEntry) {
      await this.prisma.vipCoupon
        .update({
          where: { id: vipCouponEntry.id },
          data: { usedOrderId: order.id, usedAt: new Date() },
        })
        .catch(() => undefined);
    }

    // This order's own VIP qualification (see vipQualified above) mints a
    // fresh, unique coupon right now — never admin-typed, never reused
    // across orders. Shown once, on this order's own confirmation page.
    let vipCoupon: { code: string; discountPercent: number } | null = null;
    if (vipQualified) {
      const discountPercent = theme?.vipCoupon?.discountPercent ?? 0;
      // Astronomically unlikely to collide (16^8 codes), but the unique
      // constraint is the real guarantee — retried a few times rather than
      // trusted blind.
      for (let attempt = 0; attempt < 5 && !vipCoupon; attempt++) {
        const code = `VIP${randomBytes(4).toString('hex').toUpperCase()}`;
        try {
          await this.prisma.vipCoupon.create({
            data: {
              channelId: channel.id,
              code,
              discountPercent,
              grantedOrderId: order.id,
            },
          });
          vipCoupon = { code, discountPercent };
        } catch {
          // Collision (or, once, a non-collision error) — just retry with a
          // fresh code rather than fail the order the customer already paid for.
        }
      }
    }

    // The order is placed, so this phone's Incomplete lead is no longer needed.
    await this.prisma.checkoutLead.deleteMany({
      where: { channelId: channel.id, phone: dto.customerPhone },
    });
    return { ...order, vipCoupon };
  }

  // Keeps a checkout in progress as an Incomplete lead on Web Orders. Stores
  // the price as the channel would charge it, so the admin total matches.
  async saveCheckoutLead(channel: Channel, dto: StorefrontCheckoutLeadDto) {
    const items: { productId: string; quantity: number; unitPrice: number }[] =
      [];
    for (const item of dto.items) {
      const pc = await this.prisma.productChannel.findUnique({
        where: {
          productId_channelId: {
            productId: item.productId,
            channelId: channel.id,
          },
        },
        include: { product: { select: { isActive: true, deletedAt: true } } },
      });
      if (
        !pc ||
        !pc.isPublished ||
        !pc.product.isActive ||
        pc.product.deletedAt
      ) {
        throw new NotFoundException(
          `Product ${item.productId} is not available on this storefront`,
        );
      }
      items.push({
        productId: item.productId,
        quantity: item.quantity,
        unitPrice: toNumber(pc.price),
      });
    }

    const lead = await this.prisma.checkoutLead.upsert({
      where: {
        channelId_phone: { channelId: channel.id, phone: dto.customerPhone },
      },
      create: {
        channelId: channel.id,
        phone: dto.customerPhone,
        name: dto.customerName ?? null,
        address: dto.shippingAddress ?? null,
        items: items as Prisma.InputJsonValue,
      },
      update: {
        name: dto.customerName ?? null,
        address: dto.shippingAddress ?? null,
        items: items as Prisma.InputJsonValue,
      },
      select: { id: true, updatedAt: true },
    });
    return { id: lead.id, updatedAt: lead.updatedAt };
  }

  private toPublicProduct(pc: ProductChannelWithProduct) {
    const inventory = pc.product.inventory;
    const available = inventory
      ? inventory.currentStock - inventory.reservedStock
      : 0;
    return {
      productId: pc.productId,
      name: pc.name ?? pc.product.name,
      slug: pc.slug,
      description: pc.description ?? pc.product.description,
      price: toNumber(pc.price),
      compareAtPrice: pc.compareAtPrice ? toNumber(pc.compareAtPrice) : null,
      isFeatured: pc.isFeatured,
      // The single cover image shown in listing cards, the cart, and as
      // the main product-page image — falls back to the gallery's first
      // shot for products that haven't had one set yet.
      thumbnailUrl:
        pc.product.thumbnailUrl ?? pc.product.images[0]?.url ?? null,
      images: pc.product.images.map((i) => i.url),
      category: pc.product.category
        ? {
            id: pc.product.category.id,
            name: pc.product.category.name,
            slug: pc.product.category.slug,
          }
        : null,
      // Every category this product is tagged under (primary + extras) —
      // used by category pages to decide what belongs there, and available
      // for display wherever a product needs to show all its categories.
      categories: [
        ...(pc.product.category
          ? [
              {
                id: pc.product.category.id,
                name: pc.product.category.name,
                slug: pc.product.category.slug,
              },
            ]
          : []),
        ...pc.product.categories.map((pcat) => ({
          id: pcat.category.id,
          name: pcat.category.name,
          slug: pcat.category.slug,
        })),
      ].filter(
        (cat, idx, arr) => arr.findIndex((c) => c.id === cat.id) === idx,
      ),
      brand: pc.product.brand
        ? { id: pc.product.brand.id, name: pc.product.brand.name }
        : null,
      inStock: available > 0,
      slogan: pc.product.slogan,
      shortDescription: pc.product.shortDescription,
      specifications:
        (pc.product.specifications as
          { key: string; value: string }[] | null) ?? null,
      // "কার জন্য" tags (e.g. "পরিবারের জন্য") — powers the combo builder's
      // own "কম্বোটা কার জন্য?" filter. Empty for a product never tagged.
      forWho: pc.product.forWho,
      hasVariants: pc.product.hasVariants,
      // Flash Deal's "৳min–৳max" range and "২টি সাইজ"-style button label —
      // only meaningful (and only sent) for a variant product; a simple
      // product always just uses `price` and a plain add-to-cart button.
      ...(pc.product.hasVariants && pc.product.variants.length > 0
        ? {
            minPrice: Math.min(
              ...pc.product.variants.map((v) => toNumber(v.basePrice)),
            ),
            maxPrice: Math.max(
              ...pc.product.variants.map((v) => toNumber(v.basePrice)),
            ),
            variantCount: pc.product.variants.length,
            variantOptionLabel: pc.product.variantOptionLabel,
            // The actual pickable list — a real variant picker (product
            // page, combo builder) needs each one's own id/label/price, not
            // just the summary range above. Stock is surfaced as a boolean
            // only, same privacy rule as the product-level `inStock`.
            variants: pc.product.variants.map((v) => ({
              id: v.id,
              label: v.unitLabel,
              price: toNumber(v.basePrice),
              compareAtPrice: v.compareAtPrice
                ? toNumber(v.compareAtPrice)
                : null,
              imageUrl: v.imageUrl,
              inStock: v.stock > 0,
              isDefault: v.isDefault,
            })),
          }
        : {}),
    };
  }

  // The homepage Flash Deal section: admin-curated product ids + order,
  // resolved against this channel's live, published products at read
  // time — a product that's since been unpublished, deactivated, or
  // deleted just silently drops out rather than showing a dead card.
  async getFlashSale(channel: Channel) {
    type RawFlashSale = {
      enabled?: boolean;
      endsAt?: string | null;
      productIds?: string[];
    };
    const theme = channel.themeConfig as { flashSale?: RawFlashSale } | null;
    const flashSale = theme?.flashSale;
    const productIds = flashSale?.productIds ?? [];
    if (!flashSale?.enabled || productIds.length === 0) {
      return { enabled: false, endsAt: null, items: [] };
    }

    const rows = await this.prisma.productChannel.findMany({
      where: {
        channelId: channel.id,
        isPublished: true,
        productId: { in: productIds },
        product: { isActive: true, deletedAt: null },
      },
      ...productChannelWithProduct,
      relationLoadStrategy: 'join',
    });

    // The query above doesn't preserve `productIds`' order, so re-sort to
    // match the admin's numbered list — that order IS the display order.
    const byId = new Map(rows.map((r) => [r.productId, r]));
    const items = productIds
      .map((id) => byId.get(id))
      .filter((r): r is ProductChannelWithProduct => !!r)
      .map((pc) => this.toPublicProduct(pc));

    return {
      enabled: true,
      endsAt: flashSale.endsAt ?? null,
      items,
    };
  }

  // The homepage's repeatable, admin-named product rows (Settings → Product
  // Sections) — same admin-curated-ids-resolved-at-read-time pattern as
  // getFlashSale, but there can be any number of them. One query for every
  // id across every section (not one per section), same reasoning as
  // getQuiz below. `index` is each section's position in the admin's list —
  // used as its "view all" route id, since the title itself (free Bengali
  // text) isn't a safe/unique URL slug.
  async getProductSections(channel: Channel) {
    type RawProductSection = { title?: string; productIds?: string[] };
    const theme = channel.themeConfig as {
      productSections?: RawProductSection[];
    } | null;
    const sections = (theme?.productSections ?? [])
      .map((s, index) => ({ ...s, index }))
      .filter((s) => s.title?.trim() && (s.productIds ?? []).length > 0);
    if (sections.length === 0) {
      return { sections: [] };
    }

    const idSet = new Set<string>();
    for (const s of sections) for (const id of s.productIds ?? []) idSet.add(id);
    const allIds = [...idSet];

    const rows = await this.prisma.productChannel.findMany({
      where: {
        channelId: channel.id,
        isPublished: true,
        productId: { in: allIds },
        product: { isActive: true, deletedAt: null },
      },
      ...productChannelWithProduct,
      relationLoadStrategy: 'join',
    });
    const byId = new Map(rows.map((r) => [r.productId, r]));

    const result = sections
      .map((s) => ({
        index: s.index,
        title: s.title as string,
        items: (s.productIds ?? [])
          .map((id) => byId.get(id))
          .filter((r): r is ProductChannelWithProduct => !!r)
          .map((pc) => this.toPublicProduct(pc)),
      }))
      .filter((s) => s.items.length > 0);

    return { sections: result };
  }

  // The order-confirmation page's "একই পার্সেলে যোগ করুন" upsell strip —
  // same admin-curated-ids-resolved-at-read-time pattern as getFlashSale,
  // but the countdown is a relative duration (starts when the confirmation
  // page loads) rather than one shared absolute deadline, since it's tied to
  // each customer's own just-placed order, not a calendar sale.
  async getCheckoutUpsell(channel: Channel) {
    type RawCheckoutUpsell = {
      enabled?: boolean;
      durationMinutes?: number;
      discountPercent?: number;
      productIds?: string[];
    };
    const theme = channel.themeConfig as {
      checkoutUpsell?: RawCheckoutUpsell;
    } | null;
    const checkoutUpsell = theme?.checkoutUpsell;
    const productIds = checkoutUpsell?.productIds ?? [];
    if (!checkoutUpsell?.enabled || productIds.length === 0) {
      return {
        enabled: false,
        durationMinutes: 0,
        discountPercent: 0,
        items: [],
      };
    }

    const rows = await this.prisma.productChannel.findMany({
      where: {
        channelId: channel.id,
        isPublished: true,
        productId: { in: productIds },
        product: { isActive: true, deletedAt: null },
      },
      ...productChannelWithProduct,
      relationLoadStrategy: 'join',
    });

    const byId = new Map(rows.map((r) => [r.productId, r]));
    const items = productIds
      .map((id) => byId.get(id))
      .filter((r): r is ProductChannelWithProduct => !!r)
      .map((pc) => this.toPublicProduct(pc));

    return {
      enabled: true,
      durationMinutes: checkoutUpsell.durationMinutes ?? 15,
      discountPercent: checkoutUpsell.discountPercent ?? 0,
      items,
    };
  }

  // The "অর্ডারে যোগ করুন" click inside the checkout-upsell strip — validates
  // the product is actually one of this channel's admin-curated upsell picks
  // (never an arbitrary id), resolves its real current price here (never
  // trusted from the client), then hands the order-ownership/status/
  // countdown checks and the actual item-add to OrdersService.
  async addUpsellItem(channel: Channel, orderId: string, productId: string) {
    type RawCheckoutUpsell = {
      enabled?: boolean;
      durationMinutes?: number;
      discountPercent?: number;
      productIds?: string[];
    };
    const theme = channel.themeConfig as {
      checkoutUpsell?: RawCheckoutUpsell;
    } | null;
    const checkoutUpsell = theme?.checkoutUpsell;
    if (
      !checkoutUpsell?.enabled ||
      !checkoutUpsell.productIds?.includes(productId)
    ) {
      throw new NotFoundException(
        `Product ${productId} is not part of this channel's checkout upsell`,
      );
    }

    const pc = await this.prisma.productChannel.findUnique({
      where: { productId_channelId: { productId, channelId: channel.id } },
      include: {
        product: {
          select: { name: true, sku: true, isActive: true, deletedAt: true },
        },
      },
    });
    if (
      !pc ||
      !pc.isPublished ||
      !pc.product.isActive ||
      pc.product.deletedAt
    ) {
      throw new NotFoundException(
        `Product ${productId} is not available on this storefront`,
      );
    }

    return this.ordersService.addCheckoutUpsellItem(orderId, channel.id, {
      productId,
      productName: pc.product.name,
      sku: pc.product.sku,
      unitPrice: toNumber(pc.price),
      discountPercent: checkoutUpsell.discountPercent ?? 0,
      durationMinutes: checkoutUpsell.durationMinutes ?? 15,
    });
  }

  // The cart drawer's "Suggested Products for you" row (Settings → Badge &
  // Category → Cart Suggestions): admin-curated product ids, resolved
  // against this channel's live, published products at read time — same
  // resolution rule as getFlashSale above (a product that's since been
  // unpublished, deactivated, or deleted just silently drops out).
  async getCartSuggestions(channel: Channel) {
    type RawCartSuggestions = { productIds?: string[] };
    const theme = channel.themeConfig as {
      cartSuggestions?: RawCartSuggestions;
    } | null;
    const productIds = theme?.cartSuggestions?.productIds ?? [];
    if (productIds.length === 0) {
      return { items: [] };
    }

    const rows = await this.prisma.productChannel.findMany({
      where: {
        channelId: channel.id,
        isPublished: true,
        productId: { in: productIds },
        product: { isActive: true, deletedAt: null },
      },
      ...productChannelWithProduct,
      relationLoadStrategy: 'join',
    });

    const byId = new Map(rows.map((r) => [r.productId, r]));
    const items = productIds
      .map((id) => byId.get(id))
      .filter((r): r is ProductChannelWithProduct => !!r)
      .map((pc) => this.toPublicProduct(pc));

    return { items };
  }

  // The storefront's symptom-finder quiz (Settings → Badge & Category →
  // Problem): each problem's each sub-category holds admin-curated product
  // ids, resolved against this channel's live, published products at read
  // time — same resolution rule as getFlashSale/getCartSuggestions above.
  // One query for every id across every problem/sub, not one per sub, since
  // a channel can have dozens of sub-categories.
  async getQuiz(channel: Channel) {
    type RawQuizSub = {
      label?: string;
      description?: string;
      productIds?: string[];
      subs?: RawQuizSub[];
    };
    type RawQuizProblem = {
      label?: string;
      description?: string;
      subs?: RawQuizSub[];
    };
    const theme = channel.themeConfig as {
      quizProblems?: RawQuizProblem[];
    } | null;
    const problems = (theme?.quizProblems ?? []).filter((p) => p.label?.trim());
    if (problems.length === 0) {
      return { problems: [] };
    }

    // Collects productIds at every nesting depth (sub-category,
    // sub-sub-category, …) in one pass, so the lookup below is still a
    // single round trip no matter how deep the admin has nested things.
    const idSet = new Set<string>();
    const collectIds = (subs: RawQuizSub[] | undefined) => {
      for (const s of subs ?? []) {
        for (const id of s.productIds ?? []) idSet.add(id);
        collectIds(s.subs);
      }
    };
    for (const p of problems) collectIds(p.subs);
    const allIds = [...idSet];

    const rows =
      allIds.length === 0
        ? []
        : await this.prisma.productChannel.findMany({
            where: {
              channelId: channel.id,
              isPublished: true,
              productId: { in: allIds },
              product: { isActive: true, deletedAt: null },
            },
            ...productChannelWithProduct,
            relationLoadStrategy: 'join',
          });
    const byId = new Map(rows.map((r) => [r.productId, r]));

    // Drops an entry with nothing to show — no products of its own and no
    // nested entry with products either — so e.g. an unused "কার জন্য?"
    // audience (the admin never checked any product into it) never reaches
    // the storefront as an empty, dead-end quiz option.
    const hasAnyProducts = (s: RawQuizSub): boolean =>
      (s.productIds ?? []).length > 0 || (s.subs ?? []).some(hasAnyProducts);
    const resolveSubs = (subs: RawQuizSub[] | undefined): any[] =>
      (subs ?? [])
        .filter((s) => s.label?.trim() && hasAnyProducts(s))
        .map((s) => ({
          label: s.label as string,
          description: s.description ?? '',
          items: (s.productIds ?? [])
            .map((id) => byId.get(id))
            .filter((r): r is ProductChannelWithProduct => !!r)
            .map((pc) => this.toPublicProduct(pc)),
          subs: resolveSubs(s.subs),
        }));

    return {
      problems: problems.map((p) => ({
        label: p.label as string,
        description: p.description ?? '',
        subs: resolveSubs(p.subs),
      })),
    };
  }

  // "কাস্টমারদের অভিজ্ঞতা" — admin-entered testimonials (Settings → Review).
  // Each review's linked product, if any, is resolved against this
  // channel's live, published products at read time — same reasoning as
  // getFlashSale: a product that's since been unpublished/deleted just
  // drops the link instead of showing a dead one.
  async getReviews(channel: Channel) {
    type RawReview = {
      customerName?: string;
      location?: string | null;
      rating?: number;
      text?: string;
      productId?: string;
      enabled?: boolean;
    };
    const theme = channel.themeConfig as { reviews?: RawReview[] } | null;
    const reviews = (theme?.reviews ?? []).filter(
      (r) =>
        (r.enabled ?? true) &&
        r.customerName?.trim() &&
        r.text?.trim() &&
        r.rating,
    );
    if (reviews.length === 0) return [];

    const productIds = [
      ...new Set(
        reviews.map((r) => r.productId).filter((id): id is string => !!id),
      ),
    ];
    const productRows = productIds.length
      ? await this.prisma.productChannel.findMany({
          where: {
            channelId: channel.id,
            isPublished: true,
            productId: { in: productIds },
            product: { isActive: true, deletedAt: null },
          },
          select: {
            productId: true,
            slug: true,
            name: true,
            product: { select: { name: true } },
          },
        })
      : [];
    const productById = new Map(
      productRows.map((p) => [
        p.productId,
        { slug: p.slug, name: p.name ?? p.product.name },
      ]),
    );

    return reviews.map((r) => {
      const product = r.productId ? productById.get(r.productId) : undefined;
      return {
        customerName: r.customerName!.trim(),
        location: r.location?.trim() || null,
        rating: Math.min(5, Math.max(1, Math.round(r.rating!))),
        text: r.text!.trim(),
        product: product ? { name: product.name, slug: product.slug } : null,
      };
    });
  }

  // "স্বাস্থ্য টিপস" — admin-entered article teasers (Settings → Health
  // Tips). Each tip's categories, if any, are resolved against the shared,
  // global Category table at read time — same reasoning as getReviews: a
  // category that's since been unpublished/deleted just drops out of the
  // list instead of showing a stale one.
  async getHealthTips(channel: Channel) {
    type RawTip = {
      title?: string;
      categoryIds?: string[];
      // Old single-category records saved before multi-select.
      categoryId?: string;
      readMinutes?: number;
      description?: string;
      points?: string[];
      productIds?: string[];
      enabled?: boolean;
    };
    const theme = channel.themeConfig as { healthTips?: RawTip[] } | null;
    const tips = (theme?.healthTips ?? []).filter(
      (t) => (t.enabled ?? true) && t.title?.trim(),
    );
    if (tips.length === 0) return [];

    const tipCategoryIds = (t: RawTip): string[] =>
      t.categoryIds ?? (t.categoryId ? [t.categoryId] : []);

    const categoryIds = [
      ...new Set(tips.flatMap((t) => tipCategoryIds(t))),
    ];
    const categories = categoryIds.length
      ? await this.prisma.category.findMany({
          where: {
            id: { in: categoryIds },
            deletedAt: null,
            isPublished: true,
          },
          select: { id: true, name: true },
        })
      : [];
    const categoryById = new Map(categories.map((c) => [c.id, c.name]));

    // One query for every product id across every tip, not one per tip —
    // same reasoning as getQuiz's combined lookup.
    const allProductIds = [...new Set(tips.flatMap((t) => t.productIds ?? []))];
    const productRows = allProductIds.length
      ? await this.prisma.productChannel.findMany({
          where: {
            channelId: channel.id,
            isPublished: true,
            productId: { in: allProductIds },
            product: { isActive: true, deletedAt: null },
          },
          ...productChannelWithProduct,
          relationLoadStrategy: 'join',
        })
      : [];
    const productById = new Map(productRows.map((r) => [r.productId, r]));

    return tips.map((t) => {
      // Only surfaced when it actually resolved above — a tip pointing at a
      // deleted/unpublished category just drops that one entry, same
      // honesty rule as the single-category version had.
      const resolvedCategoryIds = tipCategoryIds(t).filter((id) =>
        categoryById.has(id),
      );
      return {
        title: t.title!.trim(),
        categoryIds: resolvedCategoryIds,
        categories: resolvedCategoryIds.map((id) => categoryById.get(id)!),
        readMinutes: t.readMinutes ?? null,
        description: t.description?.trim() || '',
        points: (t.points ?? []).map((p) => p.trim()).filter(Boolean),
        items: (t.productIds ?? [])
          .map((id) => productById.get(id))
          .filter((r): r is ProductChannelWithProduct => !!r)
          .map((pc) => this.toPublicProduct(pc)),
      };
    });
  }

  // The /policy page's ("ডেলিভারি ও রিটার্ন নীতি") sections — admin-edited
  // via Settings → Policy, each a title + bulleted lines. A channel that's
  // never touched this tab falls back to the exact two sections the page
  // used to have hardcoded, so nothing changes on the live storefront until
  // an admin actually edits it here.
  getPolicy(channel: Channel) {
    type RawSection = { title?: string; points?: string[]; enabled?: boolean };
    const DEFAULT_SECTIONS: RawSection[] = [
      {
        title: 'ডেলিভারি',
        points: [
          'সারা বাংলাদেশে হোম ডেলিভারি।',
          'ক্যাশ অন ডেলিভারি — পণ্য হাতে পেয়ে টাকা দিন।',
          'পণ্য হাতে পাওয়ার সাথে সাথেই প্যাকেট যাচাই করে নিন।',
        ],
      },
      {
        title: 'রিটার্ন ও বদল',
        points: [
          'ভাঙা বা ভুল পণ্য পেলে দ্রুত আমাদের জানান — আমরা বদলে দেব।',
          'সিল করা প্যাকেট খোলা বা ব্যবহৃত পণ্যের ক্ষেত্রে বদল প্রযোজ্য নয়।',
        ],
      },
    ];
    const theme = channel.themeConfig as { policySections?: RawSection[] } | null;
    const saved = (theme?.policySections ?? []).filter(
      (s) => (s.enabled ?? true) && s.title?.trim(),
    );
    const sections = saved.length > 0 ? saved : DEFAULT_SECTIONS;
    return sections.map((s) => ({
      title: s.title!.trim(),
      points: (s.points ?? []).map((p) => p.trim()).filter(Boolean),
    }));
  }
}
