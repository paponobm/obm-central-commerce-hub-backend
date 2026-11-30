import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUrl,
  MaxLength,
  MinLength,
} from 'class-validator';

// Admin-entered "Our Brands" row for the storefront homepage — a logo that
// links out to that brand's own website. Same curated-content, enabled-
// toggle pattern as trust badges/health tips.
export class BrandDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name: string;

  @IsUrl({ require_tld: false })
  @MaxLength(500)
  logoUrl: string;

  @IsString()
  @IsUrl({ require_protocol: true })
  @MaxLength(500)
  link: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}
