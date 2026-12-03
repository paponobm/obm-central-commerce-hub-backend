import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { FileStorageService } from '../common/file-storage/file-storage.service';
import { CreateCategoryDto } from './dto/create-category.dto';
import { UpdateCategoryDto } from './dto/update-category.dto';
import { SetCategoryChannelsDto } from './dto/set-category-channels.dto';

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fileStorage: FileStorageService,
  ) {}

  async create(dto: CreateCategoryDto) {
    if (dto.parentId) {
      await this.findOne(dto.parentId);
    }
    await this.assertSlugAvailable(dto.slug);
    return this.prisma.category.create({ data: dto });
  }

  async findAll() {
    return this.prisma.category.findMany({
      where: { deletedAt: null },
      orderBy: { name: 'asc' },
    });
  }

  async findOne(id: string) {
    const category = await this.prisma.category.findFirst({
      where: { id, deletedAt: null },
    });
    if (!category) {
      throw new NotFoundException(`Category ${id} not found`);
    }
    return category;
  }

  async update(id: string, dto: UpdateCategoryDto) {
    const existing = await this.findOne(id);

    if (dto.parentId) {
      if (dto.parentId === id) {
        throw new BadRequestException('A category cannot be its own parent');
      }
      await this.findOne(dto.parentId);
      await this.assertNoCycle(id, dto.parentId);
    }
    if (dto.slug !== undefined && dto.slug !== existing.slug) {
      await this.assertSlugAvailable(dto.slug, id);
    }

    const updated = await this.prisma.category.update({
      where: { id },
      data: dto,
    });
    // A replaced (or cleared) image leaves its old file orphaned on disk
    // otherwise — only once the swap has actually succeeded, and only the
    // old file, never the new one.
    if (dto.imageUrl !== undefined && dto.imageUrl !== existing.imageUrl) {
      this.fileStorage.deleteUploadedFile(existing.imageUrl);
    }
    return updated;
  }

  // reassignTo: when this category still has products (as their primary
  // category or an extra tag — published or not, both count), the admin
  // must say where those products go instead; omitted, the delete is
  // refused with the product count so the UI can prompt for one. Provided,
  // every one of those products is moved there first, then the delete
  // proceeds — a category is never deleted out from under live products.
  async remove(id: string, reassignTo?: string) {
    const category = await this.findOne(id);
    const childCount = await this.prisma.category.count({
      where: { parentId: id, deletedAt: null },
    });
    if (childCount > 0) {
      throw new BadRequestException(
        'Cannot delete a category that still has subcategories',
      );
    }
    if (await this.isPublishedAnywhere(category)) {
      throw new BadRequestException(
        'Unpublish this category from every storefront before deleting it',
      );
    }

    const productWhere: Prisma.ProductWhereInput = {
      deletedAt: null,
      OR: [{ categoryId: id }, { categories: { some: { categoryId: id } } }],
    };
    const productCount = await this.prisma.product.count({
      where: productWhere,
    });
    if (productCount > 0) {
      if (!reassignTo) {
        throw new BadRequestException({
          message: `${productCount} product(s) are still in this category — choose another category to move them to first`,
          code: 'CATEGORY_HAS_PRODUCTS',
          productCount,
        });
      }
      if (reassignTo === id) {
        throw new BadRequestException(
          'Choose a different category to move these products to',
        );
      }
      await this.findOne(reassignTo); // 404s if missing/deleted

      await this.prisma.$transaction(async (tx) => {
        // Primary category — a straight reassignment, no collision possible.
        await tx.product.updateMany({
          where: { categoryId: id },
          data: { categoryId: reassignTo },
        });

        // Extra category tags — ProductCategory has a (productId, categoryId)
        // unique constraint, so a product already tagged with `reassignTo`
        // as well as this category can't just have its row's categoryId
        // swapped (that would collide); that tag is redundant now and gets
        // dropped instead, everything else moves over normally.
        const [targetTags, tagsToMove] = await Promise.all([
          tx.productCategory.findMany({
            where: { categoryId: reassignTo },
            select: { productId: true },
          }),
          tx.productCategory.findMany({
            where: { categoryId: id },
            select: { id: true, productId: true },
          }),
        ]);
        const targetProductIds = new Set(targetTags.map((t) => t.productId));
        const idsToDelete = tagsToMove
          .filter((t) => targetProductIds.has(t.productId))
          .map((t) => t.id);
        const idsToUpdate = tagsToMove
          .filter((t) => !targetProductIds.has(t.productId))
          .map((t) => t.id);
        if (idsToDelete.length > 0) {
          await tx.productCategory.deleteMany({
            where: { id: { in: idsToDelete } },
          });
        }
        if (idsToUpdate.length > 0) {
          await tx.productCategory.updateMany({
            where: { id: { in: idsToUpdate } },
            data: { categoryId: reassignTo },
          });
        }
      });
    }

    const deleted = await this.prisma.category.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
    this.fileStorage.deleteUploadedFile(category.imageUrl);
    return deleted;
  }

  // Mirrors the Categories page's own isCategoryOnChannel exactly (and
  // StorefrontService.getCategories' filter) — true the moment any active
  // channel would actually show this category on its real storefront.
  private async isPublishedAnywhere(category: {
    isPublished: boolean;
    slug: string;
  }): Promise<boolean> {
    if (!category.isPublished) return false;
    const channels = await this.prisma.channel.findMany({
      where: { deletedAt: null, isActive: true },
      select: { themeConfig: true },
    });
    return channels.some((channel) => {
      const slugs = (channel.themeConfig as { categorySlugs?: string[] } | null)
        ?.categorySlugs;
      return !slugs || slugs.includes(category.slug);
    });
  }

  // Which active channels this category is currently published to —
  // themeConfig.categorySlugs is unset/empty (null here, materialized from
  // either) when a channel is "unrestricted" (every published category
  // shows), so inclusion there means "every published category, including
  // this one" rather than an explicit listing. Mirrors
  // StorefrontService.getCategories' own filter exactly.
  async setCategoryChannels(id: string, dto: SetCategoryChannelsDto) {
    const category = await this.findOne(id);
    const channels = await this.prisma.channel.findMany({
      where: { deletedAt: null, isActive: true },
    });
    const publishedSlugs = (
      await this.prisma.category.findMany({
        where: { deletedAt: null, isPublished: true },
        select: { slug: true },
      })
    ).map((c) => c.slug);
    const wanted = new Set(dto.channelIds);

    const writes = channels
      .map((channel) => {
        const theme = (channel.themeConfig as Prisma.JsonObject | null) ?? {};
        const existingSlugs =
          (theme.categorySlugs as string[] | undefined) ?? null;
        const currentlyIncluded =
          existingSlugs === null ? true : existingSlugs.includes(category.slug);
        const shouldInclude = wanted.has(channel.id);
        if (currentlyIncluded === shouldInclude) return null;

        let nextSlugs: string[];
        if (shouldInclude) {
          // Only reachable when existingSlugs is a real (restricted) array
          // not yet containing this category — null already means included.
          nextSlugs = [...(existingSlugs ?? []), category.slug];
        } else if (existingSlugs === null) {
          // Was unrestricted (every published category shown, this one
          // included) — materialize the full current set minus this
          // category, so every other category's visibility here is
          // unaffected by this one category's publish state changing.
          nextSlugs = publishedSlugs.filter((s) => s !== category.slug);
        } else {
          nextSlugs = existingSlugs.filter((s) => s !== category.slug);
        }

        return this.prisma.channel.update({
          where: { id: channel.id },
          data: {
            themeConfig: {
              ...theme,
              categorySlugs: nextSlugs,
            } as Prisma.InputJsonValue,
          },
        });
      })
      .filter((op): op is NonNullable<typeof op> => op !== null);

    if (writes.length > 0) {
      await this.prisma.$transaction(writes);
    }
    return { success: true };
  }

  // Walk up from the proposed new parent; if we ever reach `id`, setting
  // that parent would make this category an ancestor of itself.
  private async assertNoCycle(id: string, proposedParentId: string) {
    let currentId: string | null = proposedParentId;
    while (currentId) {
      if (currentId === id) {
        throw new BadRequestException(
          'This would create a circular category hierarchy',
        );
      }
      const current: { parentId: string | null } | null =
        await this.prisma.category.findUnique({
          where: { id: currentId },
          select: { parentId: true },
        });
      currentId = current?.parentId ?? null;
    }
  }

  // slug has no DB-level unique constraint (see the schema comment) —
  // only an ACTIVE category can block another one from taking its slug;
  // a soft-deleted one's slug is free to reuse. excludeId skips the row
  // being updated itself, so leaving its own slug untouched never
  // conflicts with itself.
  private async assertSlugAvailable(slug: string, excludeId?: string) {
    const conflict = await this.prisma.category.findFirst({
      where: { slug, deletedAt: null, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true },
    });
    if (conflict) {
      throw new ConflictException('Category with this slug already exists');
    }
  }
}
