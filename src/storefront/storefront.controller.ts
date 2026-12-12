import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Channel } from '@prisma/client';
import { ChannelResolverGuard } from './guards/channel-resolver.guard';
import { CurrentChannel } from './decorators/current-channel.decorator';
import { StorefrontService } from './storefront.service';
import { StorefrontCreateOrderDto } from './dto/storefront-create-order.dto';
import { StorefrontCheckoutLeadDto } from './dto/storefront-checkout-lead.dto';
import { StorefrontAddUpsellItemDto } from './dto/storefront-add-upsell-item.dto';
import { CallRequestsService } from '../call-requests/call-requests.service';
import { CreateCallRequestDto } from '../call-requests/dto/create-call-request.dto';
import { AnalyticsService } from '../analytics/analytics.service';
import { TrackEventDto } from '../analytics/dto/track-event.dto';

// No JwtAuthGuard here — deliberately public. ChannelResolverGuard is the
// only guard, and it's what keeps this whole surface channel-isolated
// (see the guard's own comment for the mechanism).
@Controller('store/:channelSlug')
@UseGuards(ChannelResolverGuard)
export class StorefrontController {
  constructor(
    private readonly storefrontService: StorefrontService,
    private readonly callRequestsService: CallRequestsService,
    private readonly analyticsService: AnalyticsService,
  ) {}

  @Get()
  getConfig(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getConfig(channel);
  }

  @Get('categories')
  getCategories(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getCategories(channel);
  }

  @Get('flash-sale')
  getFlashSale(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getFlashSale(channel);
  }

  @Get('product-sections')
  getProductSections(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getProductSections(channel);
  }

  @Get('checkout-upsell')
  getCheckoutUpsell(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getCheckoutUpsell(channel);
  }

  @Post('orders/:orderId/upsell-items')
  addUpsellItem(
    @CurrentChannel() channel: Channel,
    @Param('orderId') orderId: string,
    @Body() dto: StorefrontAddUpsellItemDto,
  ) {
    return this.storefrontService.addUpsellItem(
      channel,
      orderId,
      dto.productId,
    );
  }

  @Get('cart-suggestions')
  getCartSuggestions(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getCartSuggestions(channel);
  }

  @Get('quiz')
  getQuiz(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getQuiz(channel);
  }

  @Get('reviews')
  getReviews(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getReviews(channel);
  }

  @Get('health-tips')
  getHealthTips(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getHealthTips(channel);
  }

  @Get('policy')
  getPolicy(@CurrentChannel() channel: Channel) {
    return this.storefrontService.getPolicy(channel);
  }

  @Get('products')
  getProducts(
    @CurrentChannel() channel: Channel,
    @Query('categoryId') categoryId?: string,
    @Query('search') search?: string,
    @Query('featured') featured?: string,
    @Query('minPrice') minPrice?: string,
    @Query('maxPrice') maxPrice?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.storefrontService.getProducts(channel.id, {
      categoryId,
      search,
      featured:
        featured === 'true' ? true : featured === 'false' ? false : undefined,
      minPrice: minPrice ? parseFloat(minPrice) : undefined,
      maxPrice: maxPrice ? parseFloat(maxPrice) : undefined,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  // Registered ahead of the `:slug` route below so "price-range" is never
  // swallowed as a slug lookup.
  @Get('products/price-range')
  getProductPriceRange(
    @CurrentChannel() channel: Channel,
    @Query('categoryId') categoryId?: string,
    @Query('search') search?: string,
  ) {
    return this.storefrontService.getPriceBounds(channel.id, {
      categoryId,
      search,
    });
  }

  @Get('products/:slug')
  getProduct(@CurrentChannel() channel: Channel, @Param('slug') slug: string) {
    return this.storefrontService.getProductBySlug(channel.id, slug);
  }

  // Order spam is the realistic abuse vector on a public, unauthenticated
  // mutating endpoint — tighter than the global default.
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('orders')
  createOrder(
    @CurrentChannel() channel: Channel,
    @Body() dto: StorefrontCreateOrderDto,
  ) {
    return this.storefrontService.createOrder(channel, dto);
  }

  // Called as the customer types a valid mobile number, so it is debounced on
  // the storefront; the limit is looser than order creation for that reason.
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Post('checkout-leads')
  saveCheckoutLead(
    @CurrentChannel() channel: Channel,
    @Body() dto: StorefrontCheckoutLeadDto,
  ) {
    return this.storefrontService.saveCheckoutLead(channel, dto);
  }

  // "ফ্রি কল-পরামর্শ নিন" — reviewed centrally in the admin's Counseling
  // page, not per-store (see CallRequest's schema comment), but still
  // recorded through the channel-scoped storefront surface like every
  // other public mutation here.
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('call-requests')
  createCallRequest(
    @CurrentChannel() channel: Channel,
    @Body() dto: CreateCallRequestDto,
  ) {
    return this.callRequestsService.create(channel, dto);
  }

  // Page views/product views/searches/add-to-cart — fired far more often
  // than any other public endpoint here (every navigation, not just a form
  // submit), so this gets a much looser limit than the rest of this
  // controller rather than the 10/min default suited to actual form posts.
  @Throttle({ default: { limit: 120, ttl: 60000 } })
  @Post('track')
  track(@CurrentChannel() channel: Channel, @Body() dto: TrackEventDto) {
    return this.analyticsService.record(channel, dto);
  }
}
