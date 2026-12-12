import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { HeroCouponDto } from './hero-coupon.dto';
import { HeroSlideDto } from './hero-slide.dto';
import { TrustBadgeDto } from './trust-badge.dto';
import { ComboBannerDto } from './combo-banner.dto';
import { FlashSaleDto } from './flash-sale.dto';
import { ProductSectionDto } from './product-section.dto';
import { CheckoutUpsellDto } from './checkout-upsell.dto';
import { CartSuggestionsDto } from './cart-suggestions.dto';
import { QuizProblemDto } from './quiz-problem.dto';
import { ReviewDto } from './review.dto';
import { HealthTipDto } from './health-tip.dto';
import { PolicySectionDto } from './policy-section.dto';
import { SocialLinkDto } from './social-link.dto';
import { BrandDto } from './brand.dto';
import { SpendingRewardDto } from './spending-reward.dto';
import { QuantityDiscountDto } from './quantity-discount.dto';
import { CouponDto } from './coupon.dto';
import { VipCouponSettingsDto } from './vip-coupon-settings.dto';

// Grows as more per-storefront cosmetic config lands (WhatsApp number,
// etc.) — each a validated optional sub-object here, merged (not replaced)
// into Channel.themeConfig by ChannelsService.update.
export class ChannelThemeConfigDto {
  // Default coupon pill — used whenever a hero slide doesn't define its own.
  @IsOptional()
  @ValidateNested()
  @Type(() => HeroCouponDto)
  heroCoupon?: HeroCouponDto;

  // Hero banner slideshow — each image optionally overrides the title,
  // description and/or coupon shown while it's active; unset fields fall
  // back to the storefront's defaults. Empty/omitted means the hero stays
  // the plain color background with just the default text.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => HeroSlideDto)
  heroSlides?: HeroSlideDto[];

  // Whole-section on/off switch — off hides the hero banner (the storefront
  // falls through to whatever's next, e.g. the trust badges) regardless of
  // whether heroSlides/heroCoupon are set. Missing (saved before this
  // toggle existed) means on, so already-configured channels keep showing
  // their banner unchanged.
  @IsOptional()
  @IsBoolean()
  heroBannerEnabled?: boolean;

  // The trust badges under the hero (e.g. "১০০% আসল পণ্য", delivery fee,
  // free-delivery threshold) — admin-controlled text + an icon picked from
  // TrustBadgeDto's fixed palette. Empty/omitted falls back to the
  // storefront's own defaults.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => TrustBadgeDto)
  trustBadges?: TrustBadgeDto[];

  // Which of the shared, global categories (Category is not channel-scoped
  // in this schema) this storefront's category grid/filters include.
  // Omitted/empty means "no restriction" — every published category shows,
  // matching the original behavior before this field existed.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  categorySlugs?: string[];

  // The homepage "Build your own combo" promo banner(s) — admin-controlled
  // title/description, the "নতুন" badge toggle, and pricing-tier cards, up
  // to 2 separate combos (shown side by side on larger screens once there
  // are 2). Omitted/empty means no banner renders at all (no hardcoded
  // fallback — see StorefrontService.getConfig).
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2)
  @ValidateNested({ each: true })
  @Type(() => ComboBannerDto)
  comboBanners?: ComboBannerDto[];

  // The homepage "Flash Deal" section — which products, in what order, and
  // the countdown deadline. Omitted means the section doesn't render.
  @IsOptional()
  @ValidateNested()
  @Type(() => FlashSaleDto)
  flashSale?: FlashSaleDto;

  // Additional named, admin-curated homepage product rows (e.g. "আচার",
  // "চকলেট", "কম্বো প্যাকেজ") — Settings → Product Sections. Each is its own
  // title + up to 6 shown products, same visual pattern as flashSale but
  // repeatable so the admin can add as many as they want. Omitted/empty
  // means no extra sections render.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ProductSectionDto)
  productSections?: ProductSectionDto[];

  // The order-confirmation page's "একই পার্সেলে যোগ করুন" upsell strip —
  // Settings → Checkout Management. Which products show, the relative
  // countdown length, and the extra discount percent advertised. Omitted
  // means the section doesn't render.
  @IsOptional()
  @ValidateNested()
  @Type(() => CheckoutUpsellDto)
  checkoutUpsell?: CheckoutUpsellDto;

  // The storefront cart drawer's "Suggested Products for you" row — which
  // products show, in what order. Omitted/empty means nothing shows there.
  @IsOptional()
  @ValidateNested()
  @Type(() => CartSuggestionsDto)
  cartSuggestions?: CartSuggestionsDto;

  // The storefront's "কোনটা নেবেন বুঝছেন না?" symptom-finder quiz — Settings
  // → Badge & Category → Problem. Each problem (e.g. "ব্যথা") holds its own
  // sub-categories (e.g. "মাথাব্যথা বা মাইগ্রেন"), each with real product
  // assignments — replaces the old hardcoded lib/quiz-data.ts list on the
  // storefront. Omitted/empty means the quiz has no questions to show.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => QuizProblemDto)
  quizProblems?: QuizProblemDto[];

  // Admin-entered customer testimonials — "কাস্টমারদের অভিজ্ঞতা" on the
  // homepage. Omitted/empty means the section doesn't render (no sample
  // reviews are ever shipped — see ReviewDto).
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReviewDto)
  reviews?: ReviewDto[];

  // Admin-entered article teasers — "স্বাস্থ্য টিপস" on the homepage.
  // Omitted/empty means the section doesn't render.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => HealthTipDto)
  healthTips?: HealthTipDto[];

  // The storefront's /policy page ("ডেলিভারি ও রিটার্ন নীতি") — admin-edited
  // sections, each a title + bulleted lines. Omitted/empty falls back to
  // the page's original two hardcoded sections (see StorefrontService).
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => PolicySectionDto)
  policySections?: PolicySectionDto[];

  // The side menu's "কাস্টমার কেয়ার" box — a single phone number shown
  // (and WhatsApp-linked/copyable) on the storefront. Omitted/blank hides
  // that box entirely.
  @IsOptional()
  @IsString()
  @MaxLength(30)
  customerCarePhone?: string;

  // The side menu's "আমাদের ফলো করুন" row — admin-picked platform (fixed
  // palette, see SocialLinkDto) + its URL. Omitted/empty means no row
  // renders.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @ValidateNested({ each: true })
  @Type(() => SocialLinkDto)
  socialLinks?: SocialLinkDto[];

  // The homepage's "আমাদের ব্র্যান্ড" row — logo cards that link out to each
  // brand's own website. Omitted/empty means that section doesn't render.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => BrandDto)
  brands?: BrandDto[];

  // The storefront cart's minimum order gate, in taka — the cart drawer
  // nudges the customer toward it, and StorefrontService.createOrder
  // rejects any order whose server-computed subtotal falls short.
  // Omitted/0 means no minimum.
  @IsOptional()
  @IsNumber()
  @Min(0)
  minimumOrderAmount?: number;

  // The storefront cart's stacked spend-more nudges, e.g.
  // { amount: 1300, description: 'ফ্রি ডেলিভারি', freeDelivery: true },
  // { amount: 2000, description: '১০% ছাড়', discountPercent: 10 } — the cart
  // drawer shows a progress bar toward whichever is next, and a standing
  // "অভিনন্দন…" success bar for each one already reached (stacked, lowest
  // amount first). `description` is just display text; `discountPercent`
  // and `freeDelivery` are real — see SpendingRewardDto. Omitted/empty
  // shows nothing.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => SpendingRewardDto)
  spendingRewards?: SpendingRewardDto[];

  // The product page's buy-box quantity tiers (and the cart drawer's "আর
  // ১টা নিলে …" hint) — e.g. { quantity: 2, discountPercent: 5 },
  // { quantity: 3, discountPercent: 10 }. Real: StorefrontService recomputes
  // and applies it server-side per line on order creation, same as
  // spendingRewards' discountPercent. Omitted/empty means every product's
  // buy-box only ever shows the single, undiscounted quantity-1 tile.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => QuantityDiscountDto)
  quantityDiscounts?: QuantityDiscountDto[];

  // The flat delivery charge (taka) the cart drawer and the real order
  // both add, unless the order already qualifies for a spendingRewards
  // tier with `freeDelivery` on — then it's waived in both places.
  // Omitted/0 means no delivery charge is ever added (same as today,
  // before this field existed).
  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryCharge?: number;

  // Settings → Other Settings → Coupons — admin-defined codes a customer
  // can type at checkout for a real, server-enforced percent off (see
  // CouponDto). Checked together with the hero banner's own coupon code
  // above (StorefrontService.createOrder merges both). Omitted/empty means
  // the checkout coupon field never matches anything.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(30)
  @ValidateNested({ each: true })
  @Type(() => CouponDto)
  coupons?: CouponDto[];

  // Settings → VIP কুপন — the discount percent behind every auto-generated
  // VIP coupon (see VipCoupon / ComboTierDto.vip). The codes themselves are
  // never set here; this is just the rate they're generated at.
  @IsOptional()
  @ValidateNested()
  @Type(() => VipCouponSettingsDto)
  vipCoupon?: VipCouponSettingsDto;

  // Settings → Marketing & SEO — this channel's own GA4 Measurement ID
  // (e.g. "G-XXXXXXXXXX"). The storefront only loads the gtag.js script when
  // this is set; each channel can report to its own separate GA4 property.
  @IsOptional()
  @IsString()
  @MaxLength(40)
  googleAnalyticsId?: string;

  // Settings → Marketing & SEO — this channel's own Meta (Facebook/
  // Instagram) Pixel ID. The storefront only loads the pixel base code when
  // this is set, and fires it with events (PageView automatically,
  // AddToCart/Purchase from the cart/checkout flow).
  @IsOptional()
  @IsString()
  @MaxLength(40)
  metaPixelId?: string;

  // Settings → Marketing & SEO — this channel's own Google Tag Manager
  // Container ID (e.g. "GTM-XXXXXXX"). An alternative to setting GA4/Pixel
  // IDs directly — tags can instead be managed entirely from the GTM
  // dashboard once this container is loaded.
  @IsOptional()
  @IsString()
  @MaxLength(40)
  googleTagManagerId?: string;

  // Settings → Marketing & SEO — the verification code Google Search
  // Console gives when verifying ownership via the HTML-tag method. Only
  // the code itself is stored; the storefront renders it as
  // <meta name="google-site-verification" content="...">.
  @IsOptional()
  @IsString()
  @MaxLength(100)
  googleSiteVerification?: string;
}
