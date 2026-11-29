import { ForbiddenException, Injectable } from '@nestjs/common';
import { OrderSource, OrderStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryService } from '../inventory/inventory.service';
import { toNumber } from '../common/decimal.util';
import { ChannelScopeService } from '../common/channel-scope/channel-scope.service';
import { JwtPayload } from '../auth/types/jwt-payload.type';
import { ROLE_AGENT } from '../users/role-hierarchy';
import {
  BUSINESS_TIMEZONE,
  businessToday,
  resolveDateRange,
} from '../common/business-date.util';

const ALL_STATUSES: OrderStatus[] = [
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'SHIPPED',
  'PARTIAL',
  'DELIVERED',
  'PENDING_RETURN',
  'RETURNED',
  'PENDING_CANCEL',
  'CANCELLED',
  'PREORDER',
  'LOST',
];

const ALL_SOURCES: OrderSource[] = [
  'WEBSITE',
  'MANUAL',
  'FACEBOOK',
  'PHONE',
  'WHATSAPP',
  'OTHER',
  'UNKNOWN',
  'DIRECT',
  'INSTAGRAM',
  'TIKTOK',
  'EXCHANGE',
  'MESSENGER',
];

export type SalesPeriodUnit = 'day' | 'week' | 'month';
export type TopProductsSortBy = 'quantity' | 'revenue';

interface TodayRow {
  orderCount: bigint;
  salesTotal: string | null;
}

interface DailySalesRow {
  day: Date;
  orderCount: bigint;
  salesTotal: string | null;
}

interface PeriodSalesRow {
  period: Date;
  orderCount: bigint;
  salesTotal: string | null;
}

interface HourlyOrderRow {
  day: Date;
  hour: number;
  count: bigint;
}

// Pure calendar-date arithmetic on a YYYY-MM-DD string — no timezone
// conversion involved, just shifting the date part by one day, same as the
// default "compare to yesterday" pairing shown on the chart.
function dayBefore(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryService: InventoryService,
    private readonly channelScope: ChannelScopeService,
  ) {}

  // Every report is order- or product-driven, so scoping comes down to two
  // shapes: a Prisma `where` fragment for orders (channelId column exists
  // directly), and a raw-SQL fragment for the two $queryRaw dashboard
  // queries that can't take a Prisma where object — both derived from the
  // one `ChannelScopeService.resolveDirectFilter()` resolution (the same
  // resolver Orders/Channels use) so a requested `channelId` (the Store
  // Selector narrowing to one specific store) and the "all my assigned
  // stores" default can never drift out of sync between endpoints.
  private async orderWhereFilter(
    user: JwtPayload,
    requestedChannelId?: string,
  ): Promise<Prisma.OrderWhereInput> {
    return this.channelScope.resolveDirectFilter(user, requestedChannelId);
  }

  private async orderChannelSqlFragment(
    user: JwtPayload,
    requestedChannelId?: string,
  ): Promise<Prisma.Sql> {
    const resolved = await this.channelScope.resolveDirectFilter(
      user,
      requestedChannelId,
    );
    if (!resolved.channelId) return Prisma.empty;
    if (typeof resolved.channelId === 'string') {
      return Prisma.sql`AND "channelId" = ${resolved.channelId}`;
    }
    // Empty set must exclude every row, not match every row — an
    // unassigned/zero-channel restricted user must see zero orders here,
    // same fail-closed rule as everywhere else channel scope applies.
    return Prisma.sql`AND "channelId" = ANY(${resolved.channelId.in})`;
  }

  // Stock valuation has no channelId column (inventory is centralized) —
  // scoping goes through the same EXISTS(ProductChannel) rule Products/
  // Customers use elsewhere (ARCHITECTURE.md §16), not a direct column.
  private async productWhereFilter(
    user: JwtPayload,
    requestedChannelId?: string,
  ): Promise<Prisma.ProductWhereInput> {
    const resolved = await this.channelScope.resolveDirectFilter(
      user,
      requestedChannelId,
    );
    if (!resolved.channelId) return {};
    const channelFilter =
      typeof resolved.channelId === 'string'
        ? resolved.channelId
        : { in: resolved.channelId.in };
    return {
      channels: { some: { channelId: channelFilter, isPublished: true } },
    };
  }

  // Every query here either hits an indexed column (createdAt, status,
  // channelId — see schema) or scans a small, bounded result set (recent
  // orders, low stock). At real scale this is the first thing worth
  // moving to a materialized view refreshed on a schedule rather than
  // computed live on every dashboard load — not needed at current volume.
  async getDashboard(user: JwtPayload, channelId?: string) {
    // The broad dashboard.view check on the controller only says "granted
    // somewhere" — this is the one that actually matters: is it granted
    // for the store the request is scoped to right now (or "All Stores"
    // if none was requested)? A user can have it on for one and off for
    // the other.
    const allowedForScope = await this.channelScope.hasPermissionForScope(
      user,
      'dashboard.view',
      channelId,
    );
    if (!allowedForScope) {
      throw new ForbiddenException('Dashboard is not granted for this store');
    }

    const [orderWhere, channelSql] = await Promise.all([
      this.orderWhereFilter(user, channelId),
      this.orderChannelSqlFragment(user, channelId),
    ]);
    // An Agent's Dashboard summarizes only the orders they personally
    // created OR personally handled (webHandledById — a website order's
    // createdById is always null, so an approved one is only "theirs" via
    // this field) — every order-derived stat below, not the store-wide
    // totals other roles see. Kept local to getDashboard (not inside the
    // two shared helpers above) so Reports pages stay unaffected; and not
    // applied to lowStock, which isn't order-derived. The "Hourly Web
    // Orders" chart (getHourlyWebOrders) is also left unscoped — those
    // are real customer checkouts, essentially never created by staff, so
    // scoping it the same way would just always read zero.
    const scopedOrderWhere: Prisma.OrderWhereInput =
      user.roleName === ROLE_AGENT
        ? {
            ...orderWhere,
            OR: [{ createdById: user.sub }, { webHandledById: user.sub }],
          }
        : orderWhere;
    const agentSql: Prisma.Sql =
      user.roleName === ROLE_AGENT
        ? Prisma.sql`AND ("createdById" = ${user.sub} OR "webHandledById" = ${user.sub})`
        : Prisma.empty;

    const [
      todayRows,
      statusGroups,
      channelGroups,
      channels,
      sourceGroups,
      lowStock,
      recentOrders,
      dailySales,
    ] = await Promise.all([
      this.prisma.$queryRaw<TodayRow[]>`
        SELECT COUNT(*) as "orderCount", SUM(total) as "salesTotal"
        FROM orders
        WHERE status != 'CANCELLED'
          AND ("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})::date
              = (now() AT TIME ZONE ${BUSINESS_TIMEZONE})::date
          ${channelSql}
          ${agentSql}
      `,
      this.prisma.order.groupBy({
        by: ['status'],
        where: scopedOrderWhere,
        _count: true,
      }),
      this.prisma.order.groupBy({
        by: ['channelId'],
        where: scopedOrderWhere,
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.channel.findMany({ select: { id: true, name: true } }),
      this.prisma.order.groupBy({
        by: ['source'],
        // Same "not CANCELLED" rule as Total Orders/Order Counts above —
        // a cancelled order never happened as far as this breakdown is
        // concerned, so it shouldn't inflate a source's count or total.
        where: { ...scopedOrderWhere, status: { not: 'CANCELLED' } },
        _count: true,
        _sum: { total: true },
      }),
      this.inventoryService.findAll({ lowStockOnly: true }),
      this.prisma.order.findMany({
        where: scopedOrderWhere,
        take: 10,
        orderBy: { createdAt: 'desc' },
        include: {
          customer: { select: { name: true } },
          channel: { select: { name: true } },
        },
      }),
      this.prisma.$queryRaw<DailySalesRow[]>`
        SELECT (("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})::date) as day,
               COUNT(*) as "orderCount",
               SUM(total) as "salesTotal"
        FROM orders
        WHERE status != 'CANCELLED'
          AND ("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})
              >= (now() AT TIME ZONE ${BUSINESS_TIMEZONE})::date - interval '6 days'
          ${channelSql}
          ${agentSql}
        GROUP BY day
        ORDER BY day ASC
      `,
    ]);

    const channelNameById = new Map(channels.map((c) => [c.id, c.name]));
    const todayRow = todayRows[0];

    return {
      today: {
        orderCount: Number(todayRow?.orderCount ?? 0),
        salesTotal: Number(todayRow?.salesTotal ?? 0),
      },
      ordersByStatus: this.fillStatusCounts(statusGroups),
      ordersByChannel: channelGroups
        .map((g) => ({
          channelId: g.channelId,
          channelName: g.channelId
            ? (channelNameById.get(g.channelId) ?? 'Unknown channel')
            : 'No channel (manual)',
          orderCount: g._count,
          salesTotal: toNumber(g._sum.total),
        }))
        .sort((a, b) => b.orderCount - a.orderCount),
      ordersBySource: sourceGroups
        .map((g) => ({
          source: g.source,
          orderCount: g._count,
          salesTotal: toNumber(g._sum.total),
        }))
        .sort((a, b) => b.orderCount - a.orderCount),
      lowStock: {
        count: lowStock.length,
        products: lowStock.slice(0, 10),
      },
      recentOrders: recentOrders.map((o) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        total: toNumber(o.total),
        customerName: o.customer?.name ?? null,
        channelName: o.channel?.name ?? 'No channel (manual)',
        source: o.source,
        createdAt: o.createdAt,
      })),
      salesLast7Days: this.fillDailySales(dailySales),
    };
  }

  // Hour-by-hour count of website-sourced orders for one day vs. a second
  // day to compare against (defaults to the day right before it) — the
  // Dashboard's "Hourly Web Orders" chart. Business-timezone aware, same
  // convention as every other day-bucketed report here.
  async getHourlyWebOrders(
    user: JwtPayload,
    date?: string,
    compareDate?: string,
    channelId?: string,
  ) {
    const day = date ?? businessToday();
    const compareDay = compareDate ?? dayBefore(day);
    const channelSql = await this.orderChannelSqlFragment(user, channelId);

    const rows = await this.prisma.$queryRaw<HourlyOrderRow[]>`
      SELECT
        (("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})::date) as day,
        EXTRACT(HOUR FROM ("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE}))::int as hour,
        COUNT(*) as count
      FROM orders
      WHERE source = 'WEBSITE'
        AND (
          (("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})::date = ${day}::date)
          OR (("createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE})::date = ${compareDay}::date)
        )
        ${channelSql}
      GROUP BY day, hour
    `;

    const current = new Array<number>(24).fill(0);
    const previous = new Array<number>(24).fill(0);
    for (const r of rows) {
      const rowDay = r.day.toISOString().slice(0, 10);
      const hour = Number(r.hour);
      if (rowDay === day) current[hour] = Number(r.count);
      else if (rowDay === compareDay) previous[hour] = Number(r.count);
    }

    return {
      date: day,
      compareDate: compareDay,
      hours: current.map((count, hour) => ({
        hour,
        current: count,
        previous: previous[hour],
      })),
    };
  }

  // One channel's Orders by Source / Orders by Status / employee-discount
  // breakdown — the Dashboard's per-store report cards (one card trio per
  // active channel), all three independently filterable by the same
  // arbitrary date range. Source and employee-discount filter on when the
  // order was *created*; Status instead filters on when the order most
  // recently *entered its current status* (same idea as this file's own
  // getStatusEnteredAt, just counted instead of per-order) — a status is
  // an ongoing state, not a creation-time event, so "Today" here means
  // "currently in this status, and got there today" (a week-old order
  // marked Shipped just now counts), not "created today and happens to
  // still be in this status". Employee attribution reuses
  // getEmployeeReport's own rule exactly (manualDiscount summed by
  // createdById, WEBSITE orders excluded since they were never "handled"
  // by anyone — see that method's own comment) rather than inventing a
  // different one here.
  async getChannelBreakdown(
    user: JwtPayload,
    channelId: string,
    from?: string,
    to?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const where: Prisma.OrderWhereInput = {
      ...channelFilter,
      createdAt: { gte: range.gte, lte: range.lte },
    };

    const [sourceGroups, latestStatusChanges, discountGroups] =
      await Promise.all([
        this.prisma.order.groupBy({
          by: ['source'],
          // A cancelled order never happened as far as this breakdown is
          // concerned — same "not CANCELLED" rule the Dashboard's Total
          // Orders/Order Counts cards already use.
          where: { ...where, status: { not: 'CANCELLED' } },
          _count: true,
          _sum: { total: true },
        }),
        // The order's current status is always whichever row is latest —
        // every order gets one at creation (see createOrder's own "Order
        // created" row) and every later change appends another, never
        // edits in place. Fetched unfiltered by date on purpose (see this
        // method's own comment) and filtered in JS below instead, so an
        // order that moved again after `range` doesn't get miscounted
        // under a stale in-range row.
        this.prisma.orderStatusHistory.findMany({
          where: { order: channelFilter },
          orderBy: { createdAt: 'desc' },
          distinct: ['orderId'],
          select: { toStatus: true, createdAt: true },
        }),
        this.prisma.order.groupBy({
          by: ['createdById'],
          where: {
            ...where,
            createdById: { not: null },
            manualDiscount: { gt: 0 },
            // A cancelled order's discount never actually went out —
            // same "not CANCELLED" rule as bySource above.
            status: { not: 'CANCELLED' },
          },
          _count: true,
          _sum: { manualDiscount: true },
        }),
      ]);

    const statusCounts = Object.fromEntries(
      ALL_STATUSES.map((s) => [s, 0]),
    ) as Record<OrderStatus, number>;
    for (const h of latestStatusChanges) {
      if (h.createdAt >= range.gte && h.createdAt <= range.lte) {
        statusCounts[h.toStatus] += 1;
      }
    }

    const employeeIds = discountGroups
      .map((g) => g.createdById)
      .filter((id): id is string => !!id);
    const employees = employeeIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: employeeIds } },
          select: { id: true, name: true },
        })
      : [];
    const employeeNameById = new Map(employees.map((e) => [e.id, e.name]));

    return {
      bySource: sourceGroups
        .map((g) => ({
          source: g.source,
          orderCount: g._count,
          salesTotal: toNumber(g._sum.total),
        }))
        .sort((a, b) => b.orderCount - a.orderCount),
      byStatus: statusCounts,
      employeeDiscount: discountGroups
        .map((g) => ({
          employeeId: g.createdById as string,
          employeeName:
            employeeNameById.get(g.createdById as string) ?? 'Unknown',
          orderCount: g._count,
          discountTotal: toNumber(g._sum.manualDiscount),
        }))
        .sort((a, b) => b.discountTotal - a.discountTotal),
    };
  }

  // Revenue by channel over an arbitrary date range (business-timezone
  // aware — see common/business-date.util.ts). Distinct from the
  // dashboard's ordersByChannel, which intentionally includes cancelled
  // orders for activity visibility; this is a sales/revenue report, so
  // cancelled orders are excluded here, same as "today's sales".
  async getSalesByChannel(
    user: JwtPayload,
    from?: string,
    to?: string,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const orderWhere = await this.orderWhereFilter(user, channelId);
    const [groups, channels] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['channelId'],
        where: {
          ...orderWhere,
          status: { not: 'CANCELLED' },
          createdAt: { gte: range.gte, lte: range.lte },
        },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.channel.findMany({ select: { id: true, name: true } }),
    ]);
    const channelNameById = new Map(channels.map((c) => [c.id, c.name]));

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      channels: groups
        .map((g) => ({
          channelId: g.channelId,
          channelName: g.channelId
            ? (channelNameById.get(g.channelId) ?? 'Unknown channel')
            : 'No channel (manual)',
          orderCount: g._count,
          salesTotal: toNumber(g._sum.total),
        }))
        .sort((a, b) => b.salesTotal - a.salesTotal),
    };
  }

  // Sales bucketed into day/week/month periods over an arbitrary range —
  // the flexible counterpart to the dashboard's fixed last-7-days trend.
  // date_trunc does the calendar-period bucketing in Postgres (correct
  // week/month boundaries are genuinely fiddly to replicate correctly in
  // JS); AT TIME ZONE keeps those boundaries Dhaka-local.
  async getSalesByPeriod(
    user: JwtPayload,
    from?: string,
    to?: string,
    groupBy: SalesPeriodUnit = 'day',
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelSql = await this.orderChannelSqlFragment(user, channelId);
    const rows = await this.prisma.$queryRaw<PeriodSalesRow[]>`
      SELECT date_trunc(${groupBy}, "createdAt" AT TIME ZONE ${BUSINESS_TIMEZONE}) as period,
             COUNT(*) as "orderCount",
             SUM(total) as "salesTotal"
      FROM orders
      WHERE status != 'CANCELLED'
        AND "createdAt" >= ${range.gte} AND "createdAt" <= ${range.lte}
        ${channelSql}
      GROUP BY period
      ORDER BY period ASC
    `;

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      groupBy,
      periods: rows.map((r) => ({
        period: r.period.toISOString().slice(0, 10),
        orderCount: Number(r.orderCount),
        salesTotal: Number(r.salesTotal ?? 0),
      })),
    };
  }

  // Best-selling products by quantity or revenue over a date range.
  async getTopProducts(
    user: JwtPayload,
    from?: string,
    to?: string,
    limit = 10,
    sortBy: TopProductsSortBy = 'revenue',
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const orderWhere = await this.orderWhereFilter(user, channelId);
    // Same Agent-only-sees-their-own-orders rule as getDashboard (created
    // OR handled) — Top Products is still an order-derived Dashboard
    // widget, just a second endpoint the page happens to call separately.
    const scopedOrderWhere: Prisma.OrderWhereInput =
      user.roleName === ROLE_AGENT
        ? {
            ...orderWhere,
            OR: [{ createdById: user.sub }, { webHandledById: user.sub }],
          }
        : orderWhere;
    const rows = await this.prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        order: {
          ...scopedOrderWhere,
          status: { not: 'CANCELLED' },
          createdAt: { gte: range.gte, lte: range.lte },
        },
      },
      _sum: { quantity: true, total: true },
      orderBy:
        sortBy === 'quantity'
          ? { _sum: { quantity: 'desc' } }
          : { _sum: { total: 'desc' } },
      take: limit,
    });

    const [products, returnedRows] = await Promise.all([
      this.prisma.product.findMany({
        where: { id: { in: rows.map((r) => r.productId) } },
        select: {
          id: true,
          sku: true,
          name: true,
          thumbnailUrl: true,
          images: {
            take: 1,
            orderBy: { sortOrder: 'asc' },
            select: { url: true },
          },
        },
      }),
      // Same window, same scope, just narrowed to the statuses that mean
      // "came back" — Returned and the in-flight Pending Return, same
      // pairing Order Report uses for its own "Returned" metric.
      this.prisma.orderItem.groupBy({
        by: ['productId'],
        where: {
          productId: { in: rows.map((r) => r.productId) },
          order: {
            ...scopedOrderWhere,
            status: { in: ['RETURNED', 'PENDING_RETURN'] },
            createdAt: { gte: range.gte, lte: range.lte },
          },
        },
        _sum: { quantity: true },
      }),
    ]);
    const productById = new Map(products.map((p) => [p.id, p]));
    const returnedByProduct = new Map(
      returnedRows.map((r) => [r.productId, r._sum.quantity ?? 0]),
    );

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      sortBy,
      products: rows.map((r) => {
        const sold = r._sum.quantity ?? 0;
        const returned = returnedByProduct.get(r.productId) ?? 0;
        return {
          productId: r.productId,
          sku: productById.get(r.productId)?.sku ?? null,
          name: productById.get(r.productId)?.name ?? 'Unknown product',
          image:
            productById.get(r.productId)?.thumbnailUrl ??
            productById.get(r.productId)?.images[0]?.url ??
            null,
          quantitySold: sold,
          revenue: toNumber(r._sum.total),
          returnPct: sold > 0 ? (returned / sold) * 100 : 0,
        };
      }),
    };
  }

  // currentStock × costPrice per product — "how much money is sitting on
  // the shelves right now." A point-in-time snapshot, not date-ranged.
  async getStockValuation(user: JwtPayload, channelId?: string) {
    const productWhere = await this.productWhereFilter(user, channelId);
    const products = await this.prisma.product.findMany({
      where: { deletedAt: null, ...productWhere },
      include: { inventory: true },
    });

    const items = products
      .map((p) => {
        const currentStock = p.inventory?.currentStock ?? 0;
        const costPrice = toNumber(p.costPrice);
        return {
          productId: p.id,
          sku: p.sku,
          name: p.name,
          currentStock,
          costPrice,
          value: currentStock * costPrice,
        };
      })
      .sort((a, b) => b.value - a.value);

    return {
      asOf: new Date().toISOString(),
      totalValue: items.reduce((sum, i) => sum + i.value, 0),
      itemCount: items.length,
      items,
    };
  }

  // The funnel from website traffic to fulfilled orders, exactly mirroring
  // the Web Orders page's own definition of "web order" (an Order row with
  // source=WEBSITE, approved or not, PLUS a CheckoutLead that never made it
  // to an Order row at all — see OrdersService.listCheckoutLeads/findAll).
  // Dashboard "Total Orders" card: a count of real orders (same rule as the
  // main Order List — a website order still sitting unapproved in Web
  // Orders doesn't count) over an arbitrary range, excluding
  // CANCELLED/PENDING_CANCEL, plus the same count for the immediately
  // preceding period of equal length, so the card can show a vs-previous
  // delta for whatever range is selected.
  async getOrdersSummary(
    user: JwtPayload,
    from?: string,
    to?: string,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );

    const spanMs = range.lte.getTime() - range.gte.getTime();
    const previousTo = new Date(range.gte.getTime() - 1);
    const previousFrom = new Date(previousTo.getTime() - spanMs);

    const baseWhere: Prisma.OrderWhereInput = {
      ...channelFilter,
      status: { notIn: ['CANCELLED', 'PENDING_CANCEL'] },
      OR: [
        { source: { not: 'WEBSITE' } },
        { source: 'WEBSITE', webApprovedAt: { not: null } },
      ],
      // Same Agent-only-sees-their-own-orders rule as getDashboard (created
      // OR handled) — the "Total Orders" card is order-derived too, just
      // its own endpoint. AND (not a bare OR key) — this object already
      // has its own top-level OR above; a second one would collide.
      ...(user.roleName === ROLE_AGENT
        ? {
            AND: [
              { OR: [{ createdById: user.sub }, { webHandledById: user.sub }] },
            ],
          }
        : {}),
    };

    const [currentCount, previousCount] = await Promise.all([
      this.prisma.order.count({
        where: { ...baseWhere, createdAt: { gte: range.gte, lte: range.lte } },
      }),
      this.prisma.order.count({
        where: {
          ...baseWhere,
          createdAt: { gte: previousFrom, lte: previousTo },
        },
      }),
    ]);

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      current: { count: currentCount },
      previous: { count: previousCount },
    };
  }

  // "Approved" means the order has left the Web Orders queue and now shows
  // in the main Order List: for a website order that's `webApprovedAt` being
  // set; a non-website order needs no approval step, so its own `createdAt`
  // plays that role. Every box below is additive from these two building
  // blocks, matching the formulas the box layout is built from.
  async getOrderReport(
    user: JwtPayload,
    from?: string,
    to?: string,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const dateRange = { gte: range.gte, lte: range.lte };

    const [
      leads,
      websiteOrders,
      approvedFromWeb,
      approvedOutsideWeb,
      statusFromWeb,
      statusOutsideWeb,
    ] = await Promise.all([
      this.prisma.checkoutLead.findMany({
        where: { ...channelFilter, createdAt: dateRange },
        select: { items: true },
      }),
      this.prisma.order.aggregate({
        where: { ...channelFilter, source: 'WEBSITE', createdAt: dateRange },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.order.aggregate({
        where: {
          ...channelFilter,
          source: 'WEBSITE',
          webApprovedAt: dateRange,
        },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.order.aggregate({
        where: {
          ...channelFilter,
          source: { not: 'WEBSITE' },
          createdAt: dateRange,
        },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.order.groupBy({
        by: ['status'],
        where: {
          ...channelFilter,
          source: 'WEBSITE',
          webApprovedAt: dateRange,
        },
        _count: true,
        _sum: { total: true },
      }),
      this.prisma.order.groupBy({
        by: ['status'],
        where: {
          ...channelFilter,
          source: { not: 'WEBSITE' },
          createdAt: dateRange,
        },
        _count: true,
        _sum: { total: true },
      }),
    ]);

    const leadAmount = leads.reduce((sum, lead) => {
      const items = (lead.items ?? []) as {
        quantity: number;
        unitPrice: number;
      }[];
      return sum + items.reduce((s, i) => s + i.quantity * i.unitPrice, 0);
    }, 0);

    const fromWebsite = {
      count: leads.length + websiteOrders._count,
      amount: leadAmount + toNumber(websiteOrders._sum.total),
    };
    const approvedFromWebMetric = {
      count: approvedFromWeb._count,
      amount: toNumber(approvedFromWeb._sum.total),
    };
    const approvedOutsideWebMetric = {
      count: approvedOutsideWeb._count,
      amount: toNumber(approvedOutsideWeb._sum.total),
    };
    const totalIncoming = {
      count: fromWebsite.count + approvedOutsideWebMetric.count,
      amount: fromWebsite.amount + approvedOutsideWebMetric.amount,
    };
    const totalOrders = {
      count: approvedFromWebMetric.count + approvedOutsideWebMetric.count,
      amount: approvedFromWebMetric.amount + approvedOutsideWebMetric.amount,
    };

    const statusTotals = new Map<
      OrderStatus,
      { count: number; amount: number }
    >();
    for (const g of [...statusFromWeb, ...statusOutsideWeb]) {
      const cur = statusTotals.get(g.status) ?? { count: 0, amount: 0 };
      cur.count += g._count;
      cur.amount += toNumber(g._sum.total);
      statusTotals.set(g.status, cur);
    }
    const metric = (status: OrderStatus) =>
      statusTotals.get(status) ?? { count: 0, amount: 0 };
    const addMetrics = (
      a: { count: number; amount: number },
      b: { count: number; amount: number },
    ) => ({ count: a.count + b.count, amount: a.amount + b.amount });

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      totalIncoming,
      fromWebsite,
      approvedFromWeb: approvedFromWebMetric,
      approvedOutsideWeb: approvedOutsideWebMetric,
      totalOrders,
      delivered: metric('DELIVERED'),
      partial: metric('PARTIAL'),
      cancelled: addMetrics(metric('CANCELLED'), metric('PENDING_CANCEL')),
      returned: addMetrics(metric('RETURNED'), metric('PENDING_RETURN')),
    };
  }

  // Steadfast never exposes a real per-parcel delivery charge anywhere in
  // its API (checked /create_order, /status_by_cid, /payments — none carry
  // one), so this is the known flat rate charged on every parcel they
  // attempt, delivered or returned. The 1% COD handling fee is likewise
  // not exposed by the API — it's computed here, not fetched.
  private readonly STEADFAST_DELIVERY_CHARGE = 70;
  private readonly STEADFAST_COD_CHARGE_RATE = 0.01;

  // Compares what a customer was charged for delivery against what
  // Steadfast actually cost to run that delivery (flat fee + COD cut) —
  // scoped to orders actually booked through the Steadfast integration
  // (Shipment.provider), since that's the only courier this comparison
  // means anything for.
  async getCodReport(
    user: JwtPayload,
    from?: string,
    to?: string,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const dateRange = { gte: range.gte, lte: range.lte };
    const scopeStatuses: OrderStatus[] = [
      'DELIVERED',
      'PENDING_RETURN',
      'RETURNED',
    ];

    const [statusFromWeb, statusOutsideWeb, deliveredCod] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['status'],
        where: {
          ...channelFilter,
          source: 'WEBSITE',
          webApprovedAt: dateRange,
          status: { in: scopeStatuses },
          shipment: { provider: 'STEADFAST' },
        },
        _count: true,
        _sum: { shippingFee: true },
      }),
      this.prisma.order.groupBy({
        by: ['status'],
        where: {
          ...channelFilter,
          source: { not: 'WEBSITE' },
          createdAt: dateRange,
          status: { in: scopeStatuses },
          shipment: { provider: 'STEADFAST' },
        },
        _count: true,
        _sum: { shippingFee: true },
      }),
      // Only a DELIVERED parcel ever had COD money actually collected —
      // a returned/pending-return one never hands Steadfast anything to
      // take a 1% cut of.
      this.prisma.shipment.aggregate({
        where: {
          provider: 'STEADFAST',
          order: {
            ...channelFilter,
            status: 'DELIVERED',
            OR: [
              { source: 'WEBSITE', webApprovedAt: dateRange },
              { source: { not: 'WEBSITE' }, createdAt: dateRange },
            ],
          },
        },
        _sum: { codAmount: true },
      }),
    ]);

    const statusTotals = new Map<
      OrderStatus,
      { count: number; amount: number }
    >();
    for (const g of [...statusFromWeb, ...statusOutsideWeb]) {
      const cur = statusTotals.get(g.status) ?? { count: 0, amount: 0 };
      cur.count += g._count;
      cur.amount += toNumber(g._sum.shippingFee);
      statusTotals.set(g.status, cur);
    }
    const metric = (status: OrderStatus) =>
      statusTotals.get(status) ?? { count: 0, amount: 0 };
    const addMetrics = (
      a: { count: number; amount: number },
      b: { count: number; amount: number },
    ) => ({ count: a.count + b.count, amount: a.amount + b.amount });

    const delivered = metric('DELIVERED');
    const returned = addMetrics(metric('RETURNED'), metric('PENDING_RETURN'));
    const totalParcels = addMetrics(delivered, returned);

    const deliveryChargeAmount =
      totalParcels.count * this.STEADFAST_DELIVERY_CHARGE;
    const codChargeAmount =
      toNumber(deliveredCod._sum.codAmount) * this.STEADFAST_COD_CHARGE_RATE;

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      totalParcels,
      steadfastCharge: {
        count: totalParcels.count,
        amount: deliveryChargeAmount + codChargeAmount,
      },
      deliveryCharge: {
        count: totalParcels.count,
        amount: deliveryChargeAmount,
      },
      codCharge: { count: delivered.count, amount: codChargeAmount },
      delivered,
      returned,
    };
  }

  // The same 11 statuses the Orders list's own tabs track (ALL_STATUSES
  // minus CONFIRMED/PROCESSING, the two transient pipeline stages with no
  // tab of their own — see PIPELINE_LABEL in the frontend's order-pipeline
  // helper) — keeps this report's columns matching exactly what staff
  // already see as the list's own status buckets.
  private readonly EMPLOYEE_REPORT_STATUSES: OrderStatus[] = [
    'PENDING',
    'READY_TO_SHIP',
    'SHIPPED',
    'DELIVERED',
    'PENDING_RETURN',
    'RETURNED',
    'PARTIAL',
    'CANCELLED',
    'PENDING_CANCEL',
    'PREORDER',
    'LOST',
  ];

  // One row per staff member who has created at least one order in range —
  // their order count/total plus a breakdown across the same status buckets
  // the Orders list itself uses. WEBSITE orders (createdById is always
  // null — see Order.createdById's own comment) are excluded: this is a
  // staff-performance report, and a website order was never "handled" by
  // anyone to begin with.
  async getEmployeeReport(
    user: JwtPayload,
    from?: string,
    to?: string,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const where = {
      ...channelFilter,
      createdById: { not: null as string | null },
      createdAt: { gte: range.gte, lte: range.lte },
    };
    // Order Status and Order Sources are the same underlying orders, just
    // grouped a second way — both come back in one call so switching tabs
    // on the frontend is instant, not a second round trip.
    const [statusGroups, sourceGroups] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['createdById', 'status'],
        where,
        _count: true,
        _sum: { total: true, manualDiscount: true },
      }),
      this.prisma.order.groupBy({
        by: ['createdById', 'source'],
        where,
        _count: true,
        _sum: { total: true },
      }),
    ]);

    const employeeIds = [
      ...new Set(
        [...statusGroups, ...sourceGroups]
          .map((g) => g.createdById)
          .filter((id): id is string => !!id),
      ),
    ];
    const users = await this.prisma.user.findMany({
      where: { id: { in: employeeIds } },
      select: { id: true, name: true },
    });
    const nameById = new Map(users.map((u) => [u.id, u.name]));

    type Metric = { count: number; amount: number };
    const byEmployee = new Map<
      string,
      {
        id: string;
        name: string;
        total: Metric;
        // The admin-added slice of discount (Order.manualDiscount — never
        // the website's own portion, see its own schema comment) summed
        // across every order this employee created in range, however many
        // appear in CONFIRMED/PROCESSING too (same "total" rule as amount).
        totalDiscount: number;
        byStatus: Record<OrderStatus, Metric>;
        bySource: Record<OrderSource, Metric>;
      }
    >();
    const getEntry = (id: string) => {
      let entry = byEmployee.get(id);
      if (!entry) {
        entry = {
          id,
          name: nameById.get(id) ?? 'Unknown',
          total: { count: 0, amount: 0 },
          totalDiscount: 0,
          byStatus: Object.fromEntries(
            this.EMPLOYEE_REPORT_STATUSES.map((s) => [
              s,
              { count: 0, amount: 0 },
            ]),
          ) as Record<OrderStatus, Metric>,
          bySource: Object.fromEntries(
            ALL_SOURCES.map((s) => [s, { count: 0, amount: 0 }]),
          ) as Record<OrderSource, Metric>,
        };
        byEmployee.set(id, entry);
      }
      return entry;
    };

    for (const g of statusGroups) {
      const entry = getEntry(g.createdById as string);
      const amount = toNumber(g._sum.total);
      // The employee's own total is only tallied once (from the status
      // pass, arbitrarily) — summing it again from sourceGroups would
      // double it, since every order appears in both passes.
      entry.total.count += g._count;
      entry.total.amount += amount;
      entry.totalDiscount += toNumber(g._sum.manualDiscount);
      // CONFIRMED/PROCESSING rows (not in EMPLOYEE_REPORT_STATUSES) still
      // count toward the employee's own total above; they just don't get
      // their own column, same as the Orders list's own tabs.
      if (g.status in entry.byStatus) {
        entry.byStatus[g.status] = { count: g._count, amount };
      }
    }
    for (const g of sourceGroups) {
      const entry = getEntry(g.createdById as string);
      entry.bySource[g.source] = {
        count: g._count,
        amount: toNumber(g._sum.total),
      };
    }

    return {
      range: { from: range.gte.toISOString(), to: range.lte.toISOString() },
      statuses: this.EMPLOYEE_REPORT_STATUSES,
      sources: ALL_SOURCES,
      employees: Array.from(byEmployee.values()).sort(
        (a, b) => b.total.count - a.total.count,
      ),
    };
  }

  private fillStatusCounts(
    groups: { status: OrderStatus; _count: number }[],
  ): Record<OrderStatus, number> {
    const counts = Object.fromEntries(
      ALL_STATUSES.map((s) => [s, 0]),
    ) as Record<OrderStatus, number>;
    for (const g of groups) {
      counts[g.status] = g._count;
    }
    return counts;
  }

  // Backfills days with zero orders so the response is always exactly 7
  // consecutive dates — a frontend chart shouldn't have to guess about
  // gaps. `day` comes back from Postgres as a plain `date` (no time
  // component, already Dhaka-local per the query above), so
  // toISOString().slice(0,10) is safe here — there's no timezone left to
  // shift it.
  private fillDailySales(rows: DailySalesRow[]) {
    const byDate = new Map(
      rows.map((r) => [
        r.day.toISOString().slice(0, 10),
        {
          orderCount: Number(r.orderCount),
          salesTotal: Number(r.salesTotal ?? 0),
        },
      ]),
    );

    const todayKey = businessToday();
    const result: { date: string; orderCount: number; salesTotal: number }[] =
      [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(`${todayKey}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() - i);
      const key = d.toISOString().slice(0, 10);
      const found = byDate.get(key);
      result.push({
        date: key,
        orderCount: found?.orderCount ?? 0,
        salesTotal: found?.salesTotal ?? 0,
      });
    }
    return result;
  }
}
