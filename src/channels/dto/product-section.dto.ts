import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

// A single named, admin-curated product row on the homepage (e.g. "আচার",
// "চকলেট") — Settings → Product Sections. Order of productIds IS the
// display order; the storefront only ever previews the first 6, same as
// FlashSaleDto. The storefront resolves each id against this channel's
// live ProductChannel rows at read time, so an unpublished/deleted product
// just silently drops out — never a dead link.
export class ProductSectionDto {
  @IsString()
  @MaxLength(60)
  title: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  productIds?: string[];
}
