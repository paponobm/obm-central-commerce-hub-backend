import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CustomerResponseStatus,
  IntegrationProvider,
  OrderSource,
  OrderStatus,
  PaymentStatus,
  Prisma,
  PrismaClient,
  ScanMode,
  ShipmentStatus,
} from '@prisma/client';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { runTransaction } from '../common/prisma-transaction.util';
import { toNumber } from '../common/decimal.util';
import {
  businessDateStr,
  businessEndOfDay,
  businessToday,
  resolveDateRange,
} from '../common/business-date.util';
import {
  ALL_ACCESS_PERMISSION,
  ChannelScopeService,
} from '../common/channel-scope/channel-scope.service';
import { JwtPayload } from '../auth/types/jwt-payload.type';
import { ROLE_AGENT } from '../users/role-hierarchy';
import { CustomersService } from '../customers/customers.service';
import { IntegrationsService } from '../integrations/integrations.service';
import { ProviderRegistry } from '../integrations/providers/provider-registry';
import { CreateOrderDto } from './dto/create-order.dto';
import { CreateOrderShipmentDto } from './dto/create-order-shipment.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { UpdateCustomerResponseDto } from './dto/update-customer-response.dto';
import { UpdateOverdueResponseDto } from './dto/update-overdue-response.dto';
import { RecordPaymentDto } from './dto/record-payment.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { UpdateCheckoutLeadDto } from './dto/update-checkout-lead.dto';
import { CancelCheckoutLeadDto } from './dto/cancel-checkout-lead.dto';
import { CreateScanEventDto } from './dto/create-scan-event.dto';

// The order lifecycle (ARCHITECTURE.md §7.2). Empty array = terminal state.
// PENDING_CANCEL/PARTIAL/PENDING_RETURN/LOST/PREORDER are additive labels —
// none of them trigger a stock movement on their own (see the dispatch
// below): PENDING_CANCEL keeps stock reserved until the cancellation is
// actually finalized, PARTIAL/LOST/PENDING_RETURN all follow SHIPPED (which
// already deducted stock), and PREORDER reserves stock exactly like PENDING.
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['CONFIRMED', 'PREORDER', 'PENDING_CANCEL', 'CANCELLED'],
  // Each of these can only step back to its own immediate predecessor, not
  // jump multiple stages at once — same one-step-at-a-time rule as moving
  // forward. Safe either direction since stock only ever moves on SHIPPED
  // (see deductOnShip).
  CONFIRMED: ['PROCESSING', 'PENDING', 'PENDING_CANCEL', 'CANCELLED'],
  PROCESSING: ['READY_TO_SHIP', 'CONFIRMED', 'PENDING_CANCEL', 'CANCELLED'],
  // PENDING (not just PROCESSING) is allowed here too, mirroring the
  // forward direction's own PENDING -> RTS shortcut (which skips
  // CONFIRMED/PROCESSING since neither has its own tab) — the bulk
  // "move back" action targets PENDING directly for the same reason.
  READY_TO_SHIP: [
    'SHIPPED',
    'PROCESSING',
    'PENDING',
    'PENDING_CANCEL',
    'CANCELLED',
  ],
  // PENDING here is a genuine walk-back — a mis-shipped order, pulled back
  // for re-packing — not a return (the parcel never reached the customer,
  // so it restocks via the same rts_reversal-style path as leaving RTS
  // early, not the post-delivery RETURNED flow). See updateStatus below.
  SHIPPED: ['DELIVERED', 'PARTIAL', 'PENDING_RETURN', 'LOST', 'PENDING'],
  PARTIAL: ['DELIVERED', 'PENDING_RETURN', 'RETURNED'],
  DELIVERED: ['PENDING_RETURN', 'RETURNED'],
  PENDING_RETURN: ['RETURNED', 'LOST'],
  RETURNED: [],
  PENDING_CANCEL: ['PENDING', 'CANCELLED'],
  // Reactivating a cancelled order back to PENDING has no stock effect —
  // nothing was ever reserved for it to begin with (see deductOnShip).
  CANCELLED: ['PENDING'],
  PREORDER: ['PENDING', 'CANCELLED'],
  LOST: [],
};

// Content editing (items/customer/discount/etc, via updateOrder) is only
// offered pre-ship — the same set the frontend uses to decide when the
// row-level Cancel action is offered. Once SHIPPED, stock has actually been
// deducted against this exact item list, so changing items afterward would
// silently desync the deduction from what was really shipped.
const EDITABLE_STATUSES = new Set<OrderStatus>([
  'PENDING',
  'CONFIRMED',
  'PROCESSING',
  'READY_TO_SHIP',
  'PENDING_CANCEL',
  'PREORDER',
]);

interface StockRow {
  currentStock: number;
}

// Human-readable Activity log lines for the audit rows written by this service.
function describeOrderLog(action: string, after: unknown): string {
  const data = (after ?? {}) as {
    note?: string;
    customerResponse?: string;
    overdueResponse?: string;
  };
  switch (action) {
    case 'order.note':
      return `Note added: ${data.note ?? ''}`;
    case 'order.customer_response_change':
      return `Customer response changed to ${(data.customerResponse ?? 'none').replaceAll('_', ' ')}`;
    case 'order.overdue_response_change':
      return `Shipped action set to ${(data.overdueResponse ?? 'none').replaceAll('_', ' ')}${
        data.note ? `: ${data.note}` : ''
      }`;
    case 'order.web_approved':
      return 'Approved from Web Orders';
    case 'order.invoice_printed':
      return 'Invoice printed';
    case 'order.created_from_lead':
      return 'Order created from an incomplete checkout';
    case 'order.checkout_upsell_item_added': {
      const upsell = after as {
        productName?: string;
        discountPercent?: number;
      } | null;
      return `Customer added ${upsell?.productName ?? 'a product'} from the checkout upsell strip${
        upsell?.discountPercent ? ` (${upsell.discountPercent}% off)` : ''
      }`;
    }
    case 'order.suggested_item_added': {
      const added = after as {
        productName?: string;
        quantity?: number;
      } | null;
      return `Added suggested product: ${added?.productName ?? 'a product'} (${added?.quantity ?? 1}x)`;
    }
    default:
      return action;
  }
}

function describeLeadLog(action: string, after: unknown): string {
  const data = (after ?? {}) as {
    note?: string;
    customerResponse?: string;
    items?: unknown;
  };
  switch (action) {
    case 'order.note':
      return `Note added: ${data.note ?? ''}`;
    case 'checkout_lead.response_change':
      return `Customer response changed to ${(data.customerResponse ?? 'none').replaceAll('_', ' ')}`;
    case 'checkout_lead.update':
      return data.items ? 'Products edited' : 'Details updated';
    case 'checkout_lead.cancel':
      return 'Checkout cancelled';
    default:
      return action;
  }
}

// Sources that behave like a website order: nobody "creates" one (it lands
// in the admin already PENDING, from an API/checkout rather than a staff
// member), so it stays open to every Agent and sits in its own Web-Orders-
// style unapproved-until-approved stage rather than straight on the Order
// List. Talkfuze is the same shape as the website, just without the
// checkout-lead/Incomplete step (see OrderSource's own schema comment).
const WEB_ORDER_LIKE_SOURCES: OrderSource[] = ['WEBSITE', 'TALKFUZE'];

// Which Teamtrack "Business / Page" a Cash Sell order's income row is
// tagged with, by this app's own Channel.slug — matches the two entries
// added to Teamtrack's Income Hub business picker. A channel with no entry
// here (including no channel at all) is posted with no business tag; the
// user tags it manually in Teamtrack afterward.
const CASH_SELL_TEAMTRACK_BUSINESS: Record<string, string> = {
  'relief-care-bd': 'Relief Care BD',
  'online-burmese-market': 'Online Burmese Market',
};

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customersService: CustomersService,
    private readonly channelScope: ChannelScopeService,
    private readonly integrationsService: IntegrationsService,
    private readonly providerRegistry: ProviderRegistry,
  ) {}

  async findAll(
    filters: {
      channelId?: string;
      status?: OrderStatus;
      source?: OrderSource;
      paymentStatus?: PaymentStatus;
      shipmentStatus?: ShipmentStatus;
      customerId?: string;
      productId?: string;
      from?: string;
      to?: string;
      search?: string;
      // The Web Orders page asks for these; the Order List does not.
      includeWebUnapproved?: boolean;
    },
    user: JwtPayload,
  ) {
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      filters.channelId,
    );
    const orders = await this.prisma.order.findMany({
      where: {
        ...channelFilter,
        // An Agent only ever sees orders they personally created OR
        // personally handled (webHandledById — a website order's
        // createdById is always null, so once approved it's only "theirs"
        // via this field) on the Order List. includeWebUnapproved=true
        // means a Dashboard widget or the Web Orders page itself is
        // asking for website orders too (approved or not) — those stay
        // unrestricted for everyone, Agent included, same philosophy as
        // the Hourly Web Orders chart. A caller requesting that flag
        // without also filtering source=WEBSITE (e.g. the Dashboard's
        // Orders-by-Source breakdown, which wants every source) still
        // gets its non-website rows agent-scoped — only the website ones
        // inside that same result stay open.
        // AND (not a bare OR key) — this `where` object has its own
        // later OR for `search`; two top-level OR keys in one object
        // literal would collide and silently drop the first.
        ...(user.roleName === ROLE_AGENT
          ? filters.includeWebUnapproved
            ? {
                AND: [
                  {
                    OR: [
                      { createdById: user.sub },
                      { source: { in: WEB_ORDER_LIKE_SOURCES } },
                    ],
                  },
                ],
              }
            : {
                AND: [
                  {
                    OR: [
                      { createdById: user.sub },
                      { webHandledById: user.sub },
                    ],
                  },
                ],
              }
          : {}),
        // A website/Talkfuze order stays in its own Web-Orders-style tab
        // until it is approved.
        ...(filters.includeWebUnapproved
          ? {}
          : {
              NOT: {
                source: { in: WEB_ORDER_LIKE_SOURCES },
                status: 'PENDING',
                webApprovedAt: null,
              },
            }),
        ...(filters.status ? { status: filters.status } : {}),
        ...(filters.source ? { source: filters.source } : {}),
        ...(filters.paymentStatus
          ? { paymentStatus: filters.paymentStatus }
          : {}),
        ...(filters.shipmentStatus
          ? { shipmentStatus: filters.shipmentStatus }
          : {}),
        ...(filters.customerId ? { customerId: filters.customerId } : {}),
        ...(filters.productId
          ? { items: { some: { productId: filters.productId } } }
          : {}),
        ...(filters.from || filters.to
          ? {
              createdAt: {
                ...(filters.from ? { gte: new Date(filters.from) } : {}),
                ...(filters.to ? { lte: new Date(filters.to) } : {}),
              },
            }
          : {}),
        ...(filters.search
          ? {
              OR: [
                {
                  orderNumber: {
                    contains: filters.search,
                    mode: 'insensitive',
                  },
                },
                {
                  shippingName: {
                    contains: filters.search,
                    mode: 'insensitive',
                  },
                },
                {
                  shippingPhone: {
                    contains: filters.search,
                    mode: 'insensitive',
                  },
                },
                {
                  customer: {
                    name: { contains: filters.search, mode: 'insensitive' },
                  },
                },
                {
                  customer: {
                    phone: { contains: filters.search, mode: 'insensitive' },
                  },
                },
              ],
            }
          : {}),
      },
      // Join loading fetches the relations in the same round trip instead of
      // one extra query per relation.
      relationLoadStrategy: 'join',
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        channel: { select: { id: true, name: true, slug: true } },
        createdBy: { select: { id: true, name: true } },
        webHandledBy: { select: { id: true, name: true } },
        shipment: {
          select: {
            id: true,
            provider: true,
            status: true,
            externalConsignmentId: true,
          },
        },
        items: {
          include: {
            product: {
              select: {
                thumbnailUrl: true,
                images: {
                  take: 1,
                  orderBy: { sortOrder: 'asc' },
                  select: { url: true },
                },
              },
            },
          },
        },
        payments: { select: { amount: true, status: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const customerIds = orders.map((o) => o.customerId);
    const orderIds = orders.map((o) => o.id);
    // The lookups are independent, so they run together.
    const [
      customerStats,
      orderSequence,
      auditFlags,
      adminNotes,
      lastActivity,
      statusEnteredAt,
      responseEnteredAt,
      previousStageChange,
    ] = await Promise.all([
      this.getCustomerStats(customerIds),
      this.getOrderSequenceNumbers(customerIds),
      this.getAuditFlags(orderIds, [
        'order.invoice_printed',
        'order.web_approved',
      ]),
      this.getAdminNotes(orderIds),
      this.getLastOrderActivity(orderIds),
      this.getStatusEnteredAt(orderIds),
      this.getCustomerResponseEnteredAt(orderIds),
      this.getPreviousStageChange(orderIds),
    ]);
    return orders.map((o) => {
      const stats = customerStats.get(o.customerId);
      const flags = auditFlags.get(o.id);
      const enteredStatusAt = this.resolveStatusEnteredAt(
        statusEnteredAt.get(o.id) ?? o.createdAt,
        o.webApprovedAt,
      );
      // Order List / Scan To Update's Total column and the printed invoice
      // both showed the full order total even once an advance payment had
      // been collected against it — this is what's actually still owed.
      const amountPaid = o.payments
        .filter((p) => p.status !== 'REFUNDED')
        .reduce((sum, p) => sum + toNumber(p.amount), 0);
      return {
        ...o,
        amountPaid,
        invoicePrinted: flags?.has('order.invoice_printed') ?? false,
        webApproved: flags?.has('order.web_approved') ?? false,
        adminNotes: adminNotes.get(o.id) ?? [],
        lastUpdate: lastActivity.get(o.id) ?? { at: o.updatedAt, by: null },
        // When the order most recently entered its CURRENT status — e.g. the
        // Pending tab's Date column should show when it became Pending (a
        // reactivated order included), not its original creation time.
        statusEnteredAt: enteredStatusAt,
        // Same idea for the Web Orders page's response-based tabs (Good But
        // No Response, No Response, On Hold, Advance Payment): when it never
        // had a response set, falls back to statusEnteredAt (not createdAt)
        // — it's just been sitting wherever it landed on becoming Pending.
        responseEnteredAt: responseEnteredAt.get(o.id) ?? enteredStatusAt,
        // Web Orders list's "From: {stage}" line — null for an order that's
        // never transitioned. See getPreviousStageChange.
        previousStageChange: previousStageChange.get(o.id) ?? null,
        customer: {
          ...o.customer,
          successRate: stats?.successRate ?? null,
          orderCount: orderSequence.get(o.id) ?? stats?.orderCount ?? 0,
        },
      };
    });
  }

  // Exact-match lookup by the human-readable order number (unique in the
  // schema) — what Scan To Update resolves a barcode scan against. Kept
  // separate from `search` (which does a `contains` match across several
  // fields) since a scan needs a fast, unambiguous single-row result, not a
  // fuzzy list. Returns the same shape as findAll's rows so the frontend
  // can reuse OrderListItem for both.
  async findByOrderNumber(orderNumber: string, user: JwtPayload) {
    const channelFilter = await this.channelScope.resolveDirectFilter(user);
    const order = await this.prisma.order.findFirst({
      where: {
        ...channelFilter,
        orderNumber: orderNumber.trim(),
        // Same Agent-only-sees-their-own-orders rule as findAll/findOne —
        // a scanned order number is still direct access, not a list.
        // Website/Talkfuze orders stay open to every agent, same exception
        // as everywhere else (nobody "creates" one).
        ...(user.roleName === ROLE_AGENT
          ? { OR: [{ createdById: user.sub }, { source: { in: WEB_ORDER_LIKE_SOURCES } }] }
          : {}),
      },
      relationLoadStrategy: 'join',
      include: {
        customer: { select: { id: true, name: true, phone: true } },
        channel: { select: { id: true, name: true, slug: true } },
        createdBy: { select: { id: true, name: true } },
        webHandledBy: { select: { id: true, name: true } },
        shipment: {
          select: {
            id: true,
            provider: true,
            status: true,
            externalConsignmentId: true,
          },
        },
        items: {
          include: {
            product: {
              select: {
                thumbnailUrl: true,
                images: {
                  take: 1,
                  orderBy: { sortOrder: 'asc' },
                  select: { url: true },
                },
              },
            },
          },
        },
        payments: { select: { amount: true, status: true } },
      },
    });
    if (!order) {
      throw new NotFoundException(`No order found for "${orderNumber}"`);
    }
    const [
      stats,
      orderSequence,
      flags,
      adminNotes,
      lastActivity,
      statusEnteredAt,
      responseEnteredAt,
    ] = await Promise.all([
      this.getCustomerStats([order.customerId]),
      this.getOrderSequenceNumbers([order.customerId]),
      this.getAuditFlags(
        [order.id],
        ['order.invoice_printed', 'order.web_approved'],
      ),
      this.getAdminNotes([order.id]),
      this.getLastOrderActivity([order.id]),
      this.getStatusEnteredAt([order.id]),
      this.getCustomerResponseEnteredAt([order.id]),
    ]);
    const orderFlags = flags.get(order.id);
    const enteredStatusAt = this.resolveStatusEnteredAt(
      statusEnteredAt.get(order.id) ?? order.createdAt,
      order.webApprovedAt,
    );
    const amountPaid = order.payments
      .filter((p) => p.status !== 'REFUNDED')
      .reduce((sum, p) => sum + toNumber(p.amount), 0);
    return {
      ...order,
      amountPaid,
      invoicePrinted: orderFlags?.has('order.invoice_printed') ?? false,
      webApproved: orderFlags?.has('order.web_approved') ?? false,
      adminNotes: adminNotes.get(order.id) ?? [],
      lastUpdate: lastActivity.get(order.id) ?? {
        at: order.updatedAt,
        by: null,
      },
      statusEnteredAt: enteredStatusAt,
      responseEnteredAt: responseEnteredAt.get(order.id) ?? enteredStatusAt,
      customer: {
        ...order.customer,
        successRate: stats.get(order.customerId)?.successRate ?? null,
        orderCount:
          orderSequence.get(order.id) ??
          stats.get(order.customerId)?.orderCount ??
          0,
      },
    };
  }

  // Records one Scan To Update attempt — success or failure — for the Scan
  // History page. Deliberately not transactional with the status-update
  // call that precedes it (the frontend already did the lookup + PATCH
  // chain itself): a scan that changed the order but somehow failed to log
  // should never roll back real inventory/status work just to keep this
  // audit trail complete.
  async recordScanEvent(dto: CreateScanEventDto, user: JwtPayload) {
    return this.prisma.scanEvent.create({
      data: {
        mode: dto.mode,
        query: dto.query,
        orderId: dto.orderId,
        orderNumber: dto.orderNumber,
        fromStatus: dto.fromStatus,
        toStatus: dto.toStatus,
        success: dto.success,
        message: dto.message,
        channelId: dto.channelId,
        provider: dto.provider,
        scannedById: user.sub,
      },
      select: { id: true },
    });
  }

  // Scan History — one card per day, aggregate counts plus a breakdown of
  // which (mode, from status, to status) transitions actually happened
  // that day. Grouped in application code rather than a raw SQL GROUP BY:
  // scan volume is human-paced (nothing like order/product catalog scale),
  // so this stays simple and type-safe instead of hand-writing SQL for a
  // three-column group-by, unlike the dashboard's day-bucketed charts.
  async getScanHistory(
    user: JwtPayload,
    from?: string,
    to?: string,
    provider?: IntegrationProvider,
    channelId?: string,
  ) {
    const range = resolveDateRange(from, to, 30);
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const events = await this.prisma.scanEvent.findMany({
      where: {
        ...channelFilter,
        createdAt: { gte: range.gte, lte: range.lte },
        ...(provider ? { provider } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: {
        mode: true,
        fromStatus: true,
        toStatus: true,
        success: true,
        createdAt: true,
      },
    });

    type Row = {
      mode: ScanMode;
      fromStatus: OrderStatus | null;
      toStatus: OrderStatus | null;
      parcels: number;
    };
    type Day = {
      date: string;
      scanned: number;
      updated: number;
      failed: number;
      rows: Map<string, Row>;
    };
    const byDay = new Map<string, Day>();
    for (const e of events) {
      const date = businessDateStr(e.createdAt);
      let day = byDay.get(date);
      if (!day) {
        day = { date, scanned: 0, updated: 0, failed: 0, rows: new Map() };
        byDay.set(date, day);
      }
      day.scanned++;
      if (e.success) {
        day.updated++;
        const key = `${e.mode}:${e.fromStatus}:${e.toStatus}`;
        const row = day.rows.get(key) ?? {
          mode: e.mode,
          fromStatus: e.fromStatus,
          toStatus: e.toStatus,
          parcels: 0,
        };
        row.parcels++;
        day.rows.set(key, row);
      } else {
        day.failed++;
      }
    }

    return Array.from(byDay.values())
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((d) => ({
        date: d.date,
        scanned: d.scanned,
        updated: d.updated,
        failed: d.failed,
        rows: Array.from(d.rows.values()).sort((a, b) => b.parcels - a.parcels),
      }));
  }

  private async getAuditedOrderIds(
    action: string,
    orderIds: string[],
  ): Promise<Set<string>> {
    if (orderIds.length === 0) return new Set();
    const logs = await this.prisma.auditLog.findMany({
      where: {
        action,
        entityType: 'Order',
        entityId: { in: orderIds },
      },
      select: { entityId: true },
      distinct: ['entityId'],
    });
    return new Set(logs.map((l) => l.entityId));
  }

  // Approving a website order keeps it Pending, so it appears in the Order List's
  // Pending tab; the approval itself is recorded in the audit log.
  async approveWebOrder(
    id: string,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        id: true,
        status: true,
        channelId: true,
        webHandledById: true,
      },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);
    if (order.status !== 'PENDING') {
      throw new BadRequestException(
        `Only pending orders can be approved (status: ${order.status})`,
      );
    }
    const already = await this.getAuditedOrderIds('order.web_approved', [id]);
    if (already.has(id)) {
      throw new BadRequestException('This order is already approved');
    }
    // Credits whoever approves it, same "last action wins" rule as
    // updateCustomerResponse — no exception for Advance Payment: the
    // approver takes over credit even when someone else set that
    // response earlier.
    const webHandledById = actorUserId ?? order.webHandledById;
    // Approval is when the order gets its real OBM number, so it appears in
    // the Pending list with the regular sequence.
    const orderNumber = await this.prisma.$transaction(async (tx) => {
      const next = await this.generateOrderNumber(tx);
      await tx.order.update({
        where: { id },
        data: { orderNumber: next, webApprovedAt: new Date(), webHandledById },
      });
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'order.web_approved',
          entityType: 'Order',
          entityId: id,
        },
      });
      return next;
    });
    return { id, webApproved: true, orderNumber };
  }

  // Free-text notes on an order. Stored as audit rows so no schema change is
  // needed; the order's history shows who wrote each note and when.
  async addOrderNote(
    id: string,
    note: string,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { id: true, channelId: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);
    return this.prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: 'order.note',
        entityType: 'Order',
        entityId: id,
        after: { note },
      },
      select: {
        id: true,
        createdAt: true,
        after: true,
        user: { select: { id: true, name: true } },
      },
    });
  }

  async listOrderNotes(id: string, user: JwtPayload) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { channelId: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);
    return this.prisma.auditLog.findMany({
      where: { entityType: 'Order', entityId: id, action: 'order.note' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        after: true,
        user: { select: { id: true, name: true } },
      },
    });
  }

  // Incomplete storefront checkouts (see StorefrontService.saveCheckoutLead),
  // scoped to the user's stores like the order list — and, same as
  // findAll's own channelId param, narrowed further to one specific store
  // when the topbar's Store Selector has one active.
  async listCheckoutLeads(user: JwtPayload, channelId?: string) {
    const channelFilter = await this.channelScope.resolveDirectFilter(
      user,
      channelId,
    );
    const leads = await this.prisma.checkoutLead.findMany({
      where: channelFilter,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        channelId: true,
        phone: true,
        name: true,
        address: true,
        items: true,
        adminItems: true,
        customerResponse: true,
        cancelledAt: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    type StoredLeadItem = {
      productId: string;
      quantity: number;
      unitPrice: number;
    };
    const storedItems = (stored: unknown) => (stored ?? []) as StoredLeadItem[];
    const productIds = [
      ...new Set(
        leads
          .flatMap((l) => [
            ...storedItems(l.items),
            ...storedItems(l.adminItems),
          ])
          .map((i) => i.productId),
      ),
    ];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds } },
      select: {
        id: true,
        name: true,
        sku: true,
        thumbnailUrl: true,
        images: {
          orderBy: { sortOrder: 'asc' },
          take: 1,
          select: { url: true },
        },
      },
    });
    const productById = new Map(products.map((p) => [p.id, p]));
    const leadIds = leads.map((l) => l.id);
    const [responseLogs, responseOnlyLogs, noteLogs] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'CheckoutLead',
          entityId: { in: leadIds },
          action: {
            in: ['checkout_lead.response_change', 'checkout_lead.update'],
          },
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['entityId'],
        select: {
          entityId: true,
          createdAt: true,
          user: { select: { name: true } },
        },
      }),
      // Strictly the response-category change itself (not mixed with plain
      // detail/item edits like the lastUpdate map above) — same "when did
      // this most recently enter its current response" idea as the Web
      // Orders list's response-based tabs already use for real orders.
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'CheckoutLead',
          entityId: { in: leadIds },
          action: 'checkout_lead.response_change',
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['entityId'],
        select: { entityId: true, createdAt: true },
      }),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'CheckoutLead',
          entityId: { in: leadIds },
          action: 'order.note',
        },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          entityId: true,
          createdAt: true,
          after: true,
          user: { select: { name: true } },
        },
      }),
    ]);
    const notesByLead = new Map<
      string,
      {
        id: string;
        note: string;
        createdAt: Date;
        user: { name: string } | null;
      }[]
    >();
    for (const n of noteLogs) {
      const list = notesByLead.get(n.entityId) ?? [];
      list.push({
        id: n.id,
        note: (n.after as { note?: string } | null)?.note ?? '',
        createdAt: n.createdAt,
        user: n.user,
      });
      notesByLead.set(n.entityId, list);
    }
    const lastResponse = new Map(
      responseLogs.map((l) => [
        l.entityId,
        { at: l.createdAt, by: l.user?.name ?? null },
      ]),
    );
    const responseEnteredAt = new Map(
      responseOnlyLogs.map((l) => [l.entityId, l.createdAt]),
    );
    return leads.map((lead) => {
      const toLeadItems = (stored: StoredLeadItem[]) =>
        stored.map((i) => {
          const product = productById.get(i.productId);
          return {
            productId: i.productId,
            productName: product?.name ?? 'Unknown product',
            sku: product?.sku ?? '',
            image: product?.thumbnailUrl ?? product?.images[0]?.url ?? null,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
          };
        });
      const items = toLeadItems(storedItems(lead.items));
      const adminItems = lead.adminItems
        ? toLeadItems(storedItems(lead.adminItems))
        : null;
      const total = items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
      const lastUpdate = lastResponse.get(lead.id) ?? {
        at: lead.updatedAt,
        by: null,
      };
      return {
        ...lead,
        items,
        adminItems,
        total,
        lastUpdate,
        adminNotes: notesByLead.get(lead.id) ?? [],
        cancelled: lead.cancelledAt !== null,
        responseEnteredAt: responseEnteredAt.get(lead.id) ?? lead.createdAt,
      };
    });
  }

  // Everything logged against an order, newest first: status changes,
  // customer-response changes, notes and web approval.
  async listOrderActivity(id: string, user: JwtPayload) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: { channelId: true, source: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    const [logs, statusChanges] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'Order',
          entityId: id,
          action: {
            in: [
              'order.note',
              'order.customer_response_change',
              'order.overdue_response_change',
              'order.web_approved',
              'order.invoice_printed',
              'order.created_from_lead',
              'order.checkout_upsell_item_added',
              'order.suggested_item_added',
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          action: true,
          after: true,
          createdAt: true,
          user: { select: { name: true } },
        },
      }),
      this.prisma.orderStatusHistory.findMany({
        where: { orderId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          toStatus: true,
          createdAt: true,
          changedBy: { select: { name: true } },
          note: true,
        },
      }),
    ]);

    // The "move to next status"/scan-to-RTS shortcuts walk an order through
    // several intermediate statuses with back-to-back API calls (e.g.
    // Pending -> Confirmed -> Processing -> Ready to ship). Each hop is a
    // real, separately-stored history row, but showing all of them in the
    // feed just reads as noise — collapse a same-actor burst of status
    // changes into the single, final one.
    const STATUS_BURST_WINDOW_MS = 15_000;
    const collapsedStatusChanges: typeof statusChanges = [];
    for (const h of statusChanges) {
      const prev = collapsedStatusChanges[collapsedStatusChanges.length - 1];
      if (
        prev &&
        prev.changedBy?.name === h.changedBy?.name &&
        prev.createdAt.getTime() - h.createdAt.getTime() <=
          STATUS_BURST_WINDOW_MS
      ) {
        continue;
      }
      collapsedStatusChanges.push(h);
    }

    const entries = [
      ...collapsedStatusChanges.map((h) => {
        // A website/Talkfuze order is created already PENDING, before it's
        // even been approved from its own Web-Orders-style list — the same
        // "Processing" stage shown elsewhere for an unapproved order (e.g.
        // its Source column), not the literal PENDING column it'll only
        // truly reach once approved. Only this very first, order-creation
        // row gets relabelled — any later, real PENDING transition (e.g. a
        // reactivation) still reads as PENDING.
        const isWebsiteCreationRow =
          WEB_ORDER_LIKE_SOURCES.includes(order.source) &&
          h.note === 'Order created' &&
          h.toStatus === 'PENDING';
        return {
          key: `status-${h.id}`,
          at: h.createdAt,
          by: h.changedBy?.name ?? null,
          text: `Order status changed to ${isWebsiteCreationRow ? 'PROCESSING' : h.toStatus.replaceAll('_', ' ')}`,
          // Lets the frontend give a cancellation its own highlighted card,
          // with the reason/note recorded on the status change itself.
          toStatus: h.toStatus,
          note: h.note,
        };
      }),
      ...logs.map((l) => ({
        key: `log-${l.id}`,
        at: l.createdAt,
        by: l.user?.name ?? null,
        text: describeOrderLog(l.action, l.after),
      })),
    ];
    return entries.sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  // Everything logged against an Incomplete lead, newest first.
  async listCheckoutLeadActivity(leadId: string, user: JwtPayload) {
    await this.assertCheckoutLeadAccess(leadId, user);
    const logs = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'CheckoutLead',
        entityId: leadId,
        action: {
          in: [
            'order.note',
            'checkout_lead.response_change',
            'checkout_lead.update',
            'checkout_lead.cancel',
          ],
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        action: true,
        after: true,
        createdAt: true,
        user: { select: { name: true } },
      },
    });
    return logs.map((l) => {
      const data = (l.after ?? {}) as { note?: string };
      return {
        key: `log-${l.id}`,
        at: l.createdAt,
        by: l.user?.name ?? null,
        text: describeLeadLog(l.action, l.after),
        // Lets the frontend give a cancellation the same highlighted card
        // an order's cancellation gets.
        toStatus: l.action === 'checkout_lead.cancel' ? 'CANCELLED' : undefined,
        note: l.action === 'checkout_lead.cancel' ? data.note : undefined,
      };
    });
  }

  // Notes on an Incomplete lead. They move to the order if it is created
  // from the lead (see createOrder).
  async addCheckoutLeadNote(
    leadId: string,
    note: string,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    await this.assertCheckoutLeadAccess(leadId, user);
    return this.prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: 'order.note',
        entityType: 'CheckoutLead',
        entityId: leadId,
        after: { note },
      },
      select: {
        id: true,
        createdAt: true,
        after: true,
        user: { select: { id: true, name: true } },
      },
    });
  }

  async listCheckoutLeadNotes(leadId: string, user: JwtPayload) {
    await this.assertCheckoutLeadAccess(leadId, user);
    return this.prisma.auditLog.findMany({
      where: {
        entityType: 'CheckoutLead',
        entityId: leadId,
        action: 'order.note',
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        after: true,
        user: { select: { id: true, name: true } },
      },
    });
  }

  async updateCheckoutLeadResponse(
    leadId: string,
    dto: UpdateCustomerResponseDto,
    user: JwtPayload,
  ) {
    await this.assertCheckoutLeadAccess(leadId, user);
    const [lead] = await this.prisma.$transaction([
      this.prisma.checkoutLead.update({
        where: { id: leadId },
        // Picking a response is working the lead again, so it leaves the
        // Cancel tab — same as reactivating a cancelled order does.
        data: { customerResponse: dto.customerResponse, cancelledAt: null },
        select: { id: true, customerResponse: true },
      }),
      this.prisma.auditLog.create({
        data: {
          userId: user.sub,
          action: 'checkout_lead.response_change',
          entityType: 'CheckoutLead',
          entityId: leadId,
          after: { customerResponse: dto.customerResponse },
        },
      }),
    ]);
    return lead;
  }

  // Cancels an Incomplete checkout. The lead is kept (not deleted), so it
  // stays visible, now in the Cancel tab.
  async cancelCheckoutLead(
    leadId: string,
    dto: CancelCheckoutLeadDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    await this.assertCheckoutLeadAccess(leadId, user);
    const [lead] = await this.prisma.$transaction([
      this.prisma.checkoutLead.update({
        where: { id: leadId },
        data: { cancelledAt: new Date() },
        select: { id: true, cancelledAt: true },
      }),
      this.prisma.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'checkout_lead.cancel',
          entityType: 'CheckoutLead',
          entityId: leadId,
          after: { note: dto.note },
        },
      }),
    ]);
    return lead;
  }

  // Saves the admin's edits to an Incomplete checkout. The customer's own
  // cart (items) is left as it was; the edits are kept separately as adminItems.
  async updateCheckoutLead(
    leadId: string,
    dto: UpdateCheckoutLeadDto,
    user: JwtPayload,
  ) {
    await this.assertCheckoutLeadAccess(leadId, user);
    const lead = await this.prisma.checkoutLead.findUnique({
      where: { id: leadId },
      select: { channelId: true },
    });
    if (!lead) {
      throw new NotFoundException(`Checkout lead ${leadId} not found`);
    }

    let adminItems:
      { productId: string; quantity: number; unitPrice: number }[] | undefined;
    if (dto.items) {
      const ids = dto.items.map((i) => i.productId);
      const listed = await this.prisma.productChannel.findMany({
        where: { channelId: lead.channelId, productId: { in: ids } },
        select: { productId: true, price: true },
      });
      const priceById = new Map(
        listed.map((pc) => [pc.productId, toNumber(pc.price)]),
      );
      adminItems = dto.items.map((i) => {
        const price = priceById.get(i.productId);
        if (price === undefined) {
          throw new BadRequestException(
            `Product ${i.productId} is not available on this store`,
          );
        }
        return {
          productId: i.productId,
          quantity: i.quantity,
          unitPrice: i.unitPrice ?? price,
        };
      });
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.checkoutLead.update({
        where: { id: leadId },
        data: {
          name: dto.customerName,
          address: dto.shippingAddress,
          adminItems: adminItems as Prisma.InputJsonValue | undefined,
        },
        select: { id: true, updatedAt: true },
      }),
      this.prisma.auditLog.create({
        data: {
          userId: user.sub,
          action: 'checkout_lead.update',
          entityType: 'CheckoutLead',
          entityId: leadId,
          after: { items: adminItems ?? null },
        },
      }),
    ]);
    return updated;
  }

  private async assertCheckoutLeadAccess(leadId: string, user: JwtPayload) {
    const lead = await this.prisma.checkoutLead.findUnique({
      where: { id: leadId },
      select: { channelId: true },
    });
    if (!lead) {
      throw new NotFoundException(`Checkout lead ${leadId} not found`);
    }
    await this.assertChannelAccess(user, lead.channelId);
  }

  async markInvoicesPrinted(
    orderIds: string[],
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const orders = await this.prisma.order.findMany({
      where: { id: { in: orderIds } },
      select: { id: true, channelId: true },
    });
    for (const order of orders) {
      await this.assertChannelAccess(user, order.channelId);
    }

    // The print dialog's "Print Invoice" and "Download PDF" options both
    // run the same print action (the browser dialog's "Save as PDF" covers
    // the PDF case), so picking both for the same selection shouldn't log
    // two "Invoice printed" entries. Skip orders logged as printed moments ago.
    const PRINT_DEDUPE_WINDOW_MS = 10_000;
    const recent = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'Order',
        entityId: { in: orders.map((o) => o.id) },
        action: 'order.invoice_printed',
        createdAt: { gte: new Date(Date.now() - PRINT_DEDUPE_WINDOW_MS) },
      },
      select: { entityId: true },
    });
    const recentlyPrinted = new Set(recent.map((l) => l.entityId));
    const toLog = orders.filter((o) => !recentlyPrinted.has(o.id));

    if (toLog.length > 0) {
      await this.prisma.auditLog.createMany({
        data: toLog.map((o) => ({
          userId: actorUserId,
          action: 'order.invoice_printed',
          entityType: 'Order',
          entityId: o.id,
        })),
      });
    }
    return { marked: orders.length };
  }

  // One grouped query gives both figures the order list shows per customer:
  // total orders, and delivery success rate. CANCELLED/LOST are left out of
  // the rate on both sides, since those never had a real chance to be delivered,
  // so counting them would understate an otherwise-reliable customer.
  private async getCustomerStats(
    customerIds: string[],
  ): Promise<Map<string, { successRate: number | null; orderCount: number }>> {
    const stats = new Map<
      string,
      { successRate: number | null; orderCount: number }
    >();
    const uniqueIds = [...new Set(customerIds)];
    if (uniqueIds.length === 0) return stats;

    const grouped = await this.prisma.order.groupBy({
      by: ['customerId', 'status'],
      where: { customerId: { in: uniqueIds } },
      _count: true,
    });

    const totals = new Map<
      string,
      { total: number; eligible: number; delivered: number }
    >();
    for (const row of grouped) {
      const entry = totals.get(row.customerId) ?? {
        total: 0,
        eligible: 0,
        delivered: 0,
      };
      entry.total += row._count;
      if (row.status !== 'CANCELLED' && row.status !== 'LOST') {
        entry.eligible += row._count;
        if (row.status === 'DELIVERED') entry.delivered += row._count;
      }
      totals.set(row.customerId, entry);
    }

    for (const [customerId, t] of totals) {
      stats.set(customerId, {
        successRate:
          t.eligible > 0 ? Math.round((t.delivered / t.eligible) * 100) : null,
        orderCount: t.total,
      });
    }
    return stats;
  }

  // Per-order (not per-customer) — which number this particular order was
  // in that customer's own history, across every channel/source/status
  // (same scope getCustomerStats' flat total already counted). The REPEAT
  // tag on an order row shows this, not the customer's current grand
  // total, so their 2nd order always reads REPEAT (2) and their 6th always
  // reads REPEAT (6), instead of every one of their rows repeating
  // whatever their count happens to be today.
  private async getOrderSequenceNumbers(
    customerIds: string[],
  ): Promise<Map<string, number>> {
    const sequence = new Map<string, number>();
    const uniqueIds = [...new Set(customerIds)];
    if (uniqueIds.length === 0) return sequence;

    const allOrders = await this.prisma.order.findMany({
      where: { customerId: { in: uniqueIds } },
      select: { id: true, customerId: true },
      orderBy: { createdAt: 'asc' },
    });

    const perCustomerCount = new Map<string, number>();
    for (const o of allOrders) {
      const next = (perCustomerCount.get(o.customerId) ?? 0) + 1;
      perCustomerCount.set(o.customerId, next);
      sequence.set(o.id, next);
    }
    return sequence;
  }

  // The latest change to each order (status, customer response, note or
  // approval) and who made it. Orders with no logged change fall back to
  // their own updatedAt in the caller.
  private async getLastOrderActivity(orderIds: string[]) {
    const last = new Map<string, { at: Date; by: string | null }>();
    if (orderIds.length === 0) return last;

    const [audits, statusChanges] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'Order',
          entityId: { in: orderIds },
          action: {
            in: [
              'order.note',
              'order.customer_response_change',
              'order.web_approved',
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['entityId'],
        select: {
          entityId: true,
          createdAt: true,
          user: { select: { name: true } },
        },
      }),
      this.prisma.orderStatusHistory.findMany({
        where: { orderId: { in: orderIds } },
        orderBy: { createdAt: 'desc' },
        distinct: ['orderId'],
        select: {
          orderId: true,
          createdAt: true,
          changedBy: { select: { name: true } },
        },
      }),
    ]);

    const consider = (id: string, at: Date, by: string | null) => {
      const current = last.get(id);
      if (!current || at > current.at) last.set(id, { at, by });
    };
    for (const a of audits)
      consider(a.entityId, a.createdAt, a.user?.name ?? null);
    for (const c of statusChanges)
      consider(c.orderId, c.createdAt, c.changedBy?.name ?? null);
    return last;
  }

  // When each order most recently entered its current status — every status
  // change (updateStatus) writes exactly one OrderStatusHistory row, so the
  // newest row per order is always that order's current status taking
  // effect. The caller falls back to the order's own createdAt when absent
  // (a brand-new order's very first status is never itself written as a row).
  private async getStatusEnteredAt(orderIds: string[]) {
    const entered = new Map<string, Date>();
    if (orderIds.length === 0) return entered;

    const latest = await this.prisma.orderStatusHistory.findMany({
      where: { orderId: { in: orderIds } },
      orderBy: { createdAt: 'desc' },
      distinct: ['orderId'],
      select: { orderId: true, createdAt: true },
    });
    for (const h of latest) entered.set(h.orderId, h.createdAt);
    return entered;
  }

  // A website order's "Order created" history row is written the instant
  // the customer checks out — before it is approved from Web Orders, while
  // it's still hidden from the main Orders list entirely. So the moment it
  // actually becomes a visible, workable Pending order is the later of the
  // two: that history row, or (if later) when it was approved.
  private resolveStatusEnteredAt(
    historyBased: Date,
    webApprovedAt: Date | null,
  ): Date {
    return webApprovedAt && webApprovedAt > historyBased
      ? webApprovedAt
      : historyBased;
  }

  // When each order most recently entered its current customerResponse —
  // same trick as getStatusEnteredAt, over the audit log instead of a
  // dedicated history table: updateCustomerResponse writes exactly one
  // 'order.customer_response_change' row per change, so the newest row per
  // order always matches its current value. Falls back to the caller's own
  // statusEnteredAt (not createdAt) when absent, since an order that has
  // never had a response set is simply still sitting wherever it landed on
  // becoming Pending — not at its original, possibly much earlier, creation.
  private async getCustomerResponseEnteredAt(orderIds: string[]) {
    const entered = new Map<string, Date>();
    if (orderIds.length === 0) return entered;

    const latest = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'Order',
        entityId: { in: orderIds },
        action: 'order.customer_response_change',
      },
      orderBy: { createdAt: 'desc' },
      distinct: ['entityId'],
      select: { entityId: true, createdAt: true },
    });
    for (const l of latest) entered.set(l.entityId, l.createdAt);
    return entered;
  }

  // For each order, whichever of its status / customerResponse / "became
  // approved" most recently actually changed, and what it changed FROM —
  // the raw material the Web Orders list's "From: {stage}" line is built
  // from (frontend lib/web-orders.ts's previousWebOrderStage, run against
  // this plus the row's own current fields). Compares timestamps across
  // all three change types and keeps only the single newest one per order,
  // since each of this app's endpoints only ever changes one of them at a
  // time (updateStatus / updateCustomerResponse / approveWebOrder).
  //
  // An order that has never transitioned gets no entry here — a brand-new
  // order sitting in its very first stage has no "from" to show. That's
  // also why the very first OrderStatusHistory row ever written for an
  // order (fromStatus: null, "Order created" — see createOrder) is
  // excluded: it marks creation, not a transition.
  private async getPreviousStageChange(orderIds: string[]) {
    type Change =
      | { field: 'status'; previousStatus: OrderStatus }
      | {
          field: 'customerResponse';
          previousCustomerResponse: CustomerResponseStatus | null;
        }
      | { field: 'webApproved' };
    const result = new Map<string, Change>();
    if (orderIds.length === 0) return result;

    const [statusChanges, responseChanges, approvals] = await Promise.all([
      this.prisma.orderStatusHistory.findMany({
        where: { orderId: { in: orderIds }, fromStatus: { not: null } },
        orderBy: { createdAt: 'desc' },
        distinct: ['orderId'],
        select: { orderId: true, fromStatus: true, createdAt: true },
      }),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'Order',
          entityId: { in: orderIds },
          action: 'order.customer_response_change',
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['entityId'],
        select: { entityId: true, before: true, createdAt: true },
      }),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'Order',
          entityId: { in: orderIds },
          action: 'order.web_approved',
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['entityId'],
        select: { entityId: true, createdAt: true },
      }),
    ]);

    const latestAt = new Map<string, Date>();
    const apply = (orderId: string, at: Date, change: Change) => {
      const current = latestAt.get(orderId);
      if (current && current >= at) return;
      latestAt.set(orderId, at);
      result.set(orderId, change);
    };

    for (const s of statusChanges) {
      apply(s.orderId, s.createdAt, {
        field: 'status',
        previousStatus: s.fromStatus!,
      });
    }
    for (const r of responseChanges) {
      const before = r.before as {
        customerResponse?: CustomerResponseStatus | null;
      } | null;
      apply(r.entityId, r.createdAt, {
        field: 'customerResponse',
        previousCustomerResponse: before?.customerResponse ?? null,
      });
    }
    for (const a of approvals) {
      apply(a.entityId, a.createdAt, { field: 'webApproved' });
    }

    return result;
  }

  // Notes added from Order actions, grouped by order, oldest first.
  private async getAdminNotes(orderIds: string[]) {
    const notes = new Map<
      string,
      {
        id: string;
        note: string;
        createdAt: Date;
        user: { name: string } | null;
      }[]
    >();
    if (orderIds.length === 0) return notes;

    const logs = await this.prisma.auditLog.findMany({
      where: {
        action: 'order.note',
        entityType: 'Order',
        entityId: { in: orderIds },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        entityId: true,
        createdAt: true,
        after: true,
        user: { select: { name: true } },
      },
    });
    for (const log of logs) {
      const note = (log.after as { note?: string } | null)?.note ?? '';
      const list = notes.get(log.entityId) ?? [];
      list.push({ id: log.id, note, createdAt: log.createdAt, user: log.user });
      notes.set(log.entityId, list);
    }
    return notes;
  }

  // Which of the given orders carry each audit action, in one query.
  private async getAuditFlags(
    orderIds: string[],
    actions: string[],
  ): Promise<Map<string, Set<string>>> {
    const flags = new Map<string, Set<string>>();
    if (orderIds.length === 0) return flags;

    const logs = await this.prisma.auditLog.findMany({
      where: {
        action: { in: actions },
        entityType: 'Order',
        entityId: { in: orderIds },
      },
      select: { entityId: true, action: true },
      distinct: ['entityId', 'action'],
    });
    for (const log of logs) {
      const set = flags.get(log.entityId) ?? new Set<string>();
      set.add(log.action);
      flags.set(log.entityId, set);
    }
    return flags;
  }

  async findOne(id: string, user: JwtPayload) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      relationLoadStrategy: 'join',
      include: {
        customer: true,
        channel: true,
        webHandledBy: { select: { id: true, name: true } },
        items: {
          include: {
            product: {
              select: {
                thumbnailUrl: true,
                images: {
                  take: 1,
                  orderBy: { sortOrder: 'asc' },
                  select: { url: true },
                },
              },
            },
          },
        },
        statusHistory: {
          orderBy: { createdAt: 'asc' },
          include: { changedBy: { select: { id: true, name: true } } },
        },
        payments: true,
        shipment: true,
      },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    // Direct-ID access must be scope-checked too, not just the list
    // endpoint — otherwise a restricted user could reach another store's
    // order simply by guessing/enumerating its id.
    await this.assertChannelAccess(user, order.channelId);
    this.assertAgentOwnsOrder(user, order.createdById, order.source);

    const [timeline, auditFlags, statusEnteredAt, responseEnteredAt] =
      await Promise.all([
        this.buildTimeline(order.id, order.statusHistory),
        this.getAuditFlags(
          [order.id],
          ['order.web_approved', 'order.created_from_lead'],
        ),
        this.getStatusEnteredAt([order.id]),
        this.getCustomerResponseEnteredAt([order.id]),
      ]);
    const flags = auditFlags.get(order.id);
    const enteredStatusAt = this.resolveStatusEnteredAt(
      statusEnteredAt.get(order.id) ?? order.createdAt,
      order.webApprovedAt,
    );
    return {
      ...order,
      timeline,
      webApproved: flags?.has('order.web_approved') ?? false,
      createdFromLead: flags?.has('order.created_from_lead') ?? false,
      statusEnteredAt: enteredStatusAt,
      responseEnteredAt: responseEnteredAt.get(order.id) ?? enteredStatusAt,
    };
  }

  // Merges OrderStatusHistory (dedicated table) with CustomerResponse
  // changes (logged to the generic AuditLog, not a second history table —
  // ARCHITECTURE.md §17) into one chronological feed for the Order Detail
  // page. Each entry carries its own `type` so the frontend can render the
  // two kinds of change differently without losing the shared timeline.
  private async buildTimeline(
    orderId: string,
    statusHistory: {
      id: string;
      fromStatus: OrderStatus | null;
      toStatus: OrderStatus;
      note: string | null;
      createdAt: Date;
      changedBy: { id: string; name: string } | null;
    }[],
  ) {
    const responseLogs = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'Order',
        entityId: orderId,
        action: 'order.customer_response_change',
      },
      orderBy: { createdAt: 'asc' },
      include: { user: { select: { id: true, name: true } } },
    });

    const statusEntries = statusHistory.map((h) => ({
      type: 'status' as const,
      id: h.id,
      fromStatus: h.fromStatus,
      toStatus: h.toStatus,
      note: h.note,
      changedBy: h.changedBy,
      createdAt: h.createdAt,
    }));

    const responseEntries = responseLogs.map((l) => {
      const before = l.before as { customerResponse?: string } | null;
      const after = l.after as {
        customerResponse?: string;
        note?: string;
      } | null;
      return {
        type: 'customer_response' as const,
        id: l.id,
        fromResponse: before?.customerResponse ?? null,
        toResponse: after?.customerResponse ?? null,
        note: after?.note ?? null,
        changedBy: l.user,
        createdAt: l.createdAt,
      };
    });

    return [...statusEntries, ...responseEntries].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }

  // A channel-restricted user can only touch orders whose channel is in
  // their assigned set; a null-channel (manual, no-store) order is only
  // reachable by an unrestricted (`channels.all_access`) user, per
  // ARCHITECTURE.md §26 — it doesn't belong to any store a restricted
  // user could be assigned to.
  private async assertChannelAccess(
    user: JwtPayload,
    channelId: string | null,
  ) {
    if (user.permissions.includes(ALL_ACCESS_PERMISSION)) return;
    if (!channelId) {
      throw new ForbiddenException(
        'This order has no store — restricted to unrestricted users',
      );
    }
    const allowed = await this.channelScope.getAssignedChannelIds(user.sub);
    if (!allowed.includes(channelId)) {
      throw new ForbiddenException('You are not assigned to this store');
    }
  }

  // Same spirit as assertChannelAccess, one dimension narrower — an Agent
  // reaching an order directly (by id or scanned order number) must still
  // be its own creator, not just assigned to the right store. A website
  // (or Talkfuze) order is the one exception, same as findAll's own
  // list-level rule — nobody "creates" it, and its own Web-Orders-style
  // list stays open to every agent, not just whoever happens to approve it.
  private assertAgentOwnsOrder(
    user: JwtPayload,
    createdById: string | null,
    source: OrderSource,
  ) {
    if (user.roleName !== ROLE_AGENT || WEB_ORDER_LIKE_SOURCES.includes(source))
      return;
    if (createdById !== user.sub) {
      throw new ForbiddenException('You can only view orders you created');
    }
  }

  // The single entry point for every order regardless of where it comes
  // from — website checkout (Phase 9) and manual/phone/Facebook/WhatsApp
  // orders created from the admin all call this same method, differing
  // only in `source`/`channelId`/`createdById`. That guarantees a manual
  // order can never accidentally bypass the stock-reservation logic that
  // protects the website.
  // `user` is only present for admin-created orders (manual/phone/etc.) —
  // the storefront's own guest checkout calls this with no admin user at
  // all (it's unauthenticated), so the channel-access check below only
  // runs when there's actually an admin identity to check it against. A
  // restricted admin user needs `dto.channelId` set to one of their
  // assigned stores; they can't create a no-store order either, since
  // they'd then be unable to see it again (findOne enforces the same rule).
  async createOrder(
    dto: CreateOrderDto,
    actorUserId?: string,
    user?: JwtPayload,
  ) {
    if (user) {
      await this.assertChannelAccess(user, dto.channelId ?? null);
    }

    let channel = null;
    if (dto.channelId) {
      channel = await this.prisma.channel.findFirst({
        where: { id: dto.channelId, deletedAt: null, isActive: true },
      });
      if (!channel) {
        throw new NotFoundException(
          `Channel ${dto.channelId} not found or inactive`,
        );
      }
    }

    if (dto.isCashSell && dto.isEmployeeSell) {
      throw new BadRequestException(
        'An order cannot be both Cash Sell and Employee Sell',
      );
    }

    // Resolved up front (not inside the transaction) since it's only ever
    // read, and its employeeCode is needed again after commit for the
    // Teamtrack Product Buy post — see postEmployeeSellToTeamtrack.
    let employeeSellUser: {
      id: string;
      name: string;
      employeeCode: string | null;
    } | null = null;
    if (dto.isEmployeeSell) {
      if (!dto.employeeUserId) {
        throw new BadRequestException(
          'employeeUserId is required for an Employee Sell order',
        );
      }
      employeeSellUser = await this.prisma.user.findFirst({
        where: {
          id: dto.employeeUserId,
          deletedAt: null,
          isActive: true,
        },
        select: { id: true, name: true, employeeCode: true },
      });
      if (!employeeSellUser) {
        throw new NotFoundException(
          `User ${dto.employeeUserId} not found or inactive`,
        );
      }
    }

    const productIds = [...new Set(dto.items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, deletedAt: null },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));
    for (const item of dto.items) {
      if (!productMap.has(item.productId)) {
        throw new NotFoundException(`Product ${item.productId} not found`);
      }
    }

    const channelPrices = new Map<string, number>();
    if (dto.channelId) {
      const overrides = await this.prisma.productChannel.findMany({
        where: { channelId: dto.channelId, productId: { in: productIds } },
      });
      for (const o of overrides) {
        channelPrices.set(o.productId, toNumber(o.price));
      }
    }

    // Variants have no channel-specific price override (no such model
    // exists) — a variant line always prices off its own basePrice,
    // skipping the channel-price lookup entirely.
    const variantIds = [
      ...new Set(
        dto.items.map((i) => i.variantId).filter((id): id is string => !!id),
      ),
    ];
    const variants = variantIds.length
      ? await this.prisma.productVariant.findMany({
          where: { id: { in: variantIds }, deletedAt: null, isActive: true },
        })
      : [];
    const variantMap = new Map(variants.map((v) => [v.id, v]));
    for (const item of dto.items) {
      if (!item.variantId) continue;
      const variant = variantMap.get(item.variantId);
      if (!variant) {
        throw new NotFoundException(`Variant ${item.variantId} not found`);
      }
      if (variant.productId !== item.productId) {
        throw new BadRequestException(
          `Variant ${item.variantId} does not belong to product ${item.productId}`,
        );
      }
    }

    const lineItems = dto.items.map((item) => {
      const product = productMap.get(item.productId)!;
      const variant = item.variantId ? variantMap.get(item.variantId) : null;
      const unitPrice =
        item.unitPrice ??
        (variant
          ? toNumber(variant.basePrice)
          : (channelPrices.get(item.productId) ?? toNumber(product.basePrice)));
      const discount = item.discount ?? 0;
      const total = item.quantity * unitPrice - discount;
      if (total < 0) {
        throw new BadRequestException(
          `Discount exceeds line total for ${variant?.sku ?? product.sku}`,
        );
      }
      return {
        productId: product.id,
        productName: product.name,
        sku: variant?.sku ?? product.sku,
        variantId: variant?.id ?? null,
        variantLabel: variant?.unitLabel ?? null,
        quantity: item.quantity,
        unitPrice,
        discount,
        total,
      };
    });

    const subtotal = lineItems.reduce((sum, li) => sum + li.total, 0);
    const orderDiscount = dto.discount ?? 0;
    const shippingFee = dto.shippingFee ?? 0;
    const total = subtotal - orderDiscount + shippingFee;
    if (total < 0) {
      throw new BadRequestException('Order total cannot be negative');
    }

    // advanceAmount is the richer primitive; isPaid (full payment) is just
    // "advance == total" expressed as a boolean, kept for the storefront's
    // guest checkout which only ever sends `isPaid: false`. A Cash Sell
    // order ignores all of that — it's always collected in full, in cash,
    // on the spot. An Employee Sell order is the same, except it's settled
    // via payroll deduction instead of cash.
    const isSpecialSale = dto.isCashSell || dto.isEmployeeSell;
    const advanceAmount = isSpecialSale
      ? total
      : (dto.advanceAmount ?? (dto.isPaid ? total : 0));
    const paymentStatus = isSpecialSale
      ? 'PAID'
      : advanceAmount <= 0
        ? 'UNPAID'
        : advanceAmount >= total
          ? 'PAID'
          : 'PARTIAL';

    const created = await runTransaction(
      this.prisma,
      async (tx) => {
        const customer = await this.customersService.resolveCustomer(
          {
            customerId: dto.customerId,
            name: dto.customerName,
            phone: dto.customerPhone,
            email: dto.customerEmail,
          },
          tx,
          actorUserId,
        );

        const shippingName = dto.shippingName ?? customer.name;
        const shippingPhone = dto.shippingPhone ?? customer.phone;
        const shippingAddress = dto.shippingAddress ?? customer.address;
        if (!shippingAddress) {
          throw new BadRequestException(
            'shippingAddress is required (customer has no default address on file)',
          );
        }

        // Web orders get a temporary WEB- number, Talkfuze orders a
        // temporary TLK- number; the OBM number is assigned when the order
        // is approved (see approveWebOrder). A Cash Sell or Employee Sell
        // order gets its own permanent CS-###/ES-### number instead — it
        // never goes through that approval step.
        const orderNumber = dto.isEmployeeSell
          ? await this.generateEmployeeSellNumber(tx)
          : dto.isCashSell
            ? await this.generateCashSellNumber(tx)
            : dto.source === 'WEBSITE'
              ? await this.generateWebOrderNumber(tx)
              : dto.source === 'TALKFUZE'
                ? await this.generateTalkfuzeOrderNumber(tx)
                : await this.generateOrderNumber(tx);

        const order = await tx.order.create({
          data: {
            orderNumber,
            channelId: dto.channelId ?? null,
            source: dto.source,
            talkfuzePlatform: dto.source === 'TALKFUZE' ? (dto.talkfuzePlatform ?? null) : null,
            isCashSell: dto.isCashSell ?? false,
            isEmployeeSell: dto.isEmployeeSell ?? false,
            employeeSellUserId: dto.isEmployeeSell
              ? (employeeSellUser?.id ?? null)
              : null,
            customerId: customer.id,
            status: isSpecialSale
              ? 'DELIVERED'
              : dto.isPreorder
                ? 'PREORDER'
                : 'PENDING',
            paymentStatus,
            shipmentStatus: isSpecialSale ? 'DELIVERED' : 'NOT_SHIPPED',
            subtotal,
            discount: orderDiscount,
            // A real storefront checkout's own discount (or Talkfuze's own,
            // same idea) is never "employee" discount. Everything else — a
            // MANUAL/PHONE/etc. order typed in directly, or a checkout lead
            // an admin is completing by hand (same WEBSITE source, but
            // checkoutLeadId marks it as staff-driven, not a real checkout)
            // — has no storefront discount behind it, so any discount here
            // is manual.
            manualDiscount:
              WEB_ORDER_LIKE_SOURCES.includes(dto.source) && !dto.checkoutLeadId
                ? 0
                : orderDiscount,
            shippingFee,
            total,
            shippingName,
            shippingPhone,
            shippingAddress,
            notes: dto.notes,
            deliveryMethod: dto.deliveryMethod,
            preorderReason: dto.isPreorder
              ? (dto.preorderReason ?? null)
              : null,
            preorderNotifyAt:
              dto.isPreorder && dto.preorderNotifyAt
                ? new Date(dto.preorderNotifyAt)
                : null,
            createdById: actorUserId,
            items: {
              create: lineItems.map((li) => ({
                productId: li.productId,
                productName: li.productName,
                sku: li.sku,
                variantId: li.variantId,
                variantLabel: li.variantLabel,
                quantity: li.quantity,
                unitPrice: li.unitPrice,
                discount: li.discount,
                total: li.total,
              })),
            },
          },
          include: { items: true },
        });

        // Turning a lead into an order: the lead is removed here, so a second
        // submit of the same lead fails and rolls this whole order back.
        if (dto.checkoutLeadId) {
          const lead = await tx.checkoutLead.findFirst({
            where: { id: dto.checkoutLeadId, channelId: dto.channelId },
            select: { customerResponse: true },
          });
          if (!lead) {
            throw new ConflictException(
              'This checkout is no longer incomplete',
            );
          }
          await tx.checkoutLead.delete({ where: { id: dto.checkoutLeadId } });
          if (lead.customerResponse) {
            await tx.order.update({
              where: { id: order.id },
              data: { customerResponse: lead.customerResponse },
            });
          }
          await tx.auditLog.updateMany({
            where: { entityType: 'CheckoutLead', entityId: dto.checkoutLeadId },
            data: { entityType: 'Order', entityId: order.id },
          });
          // Records where the order first came from: an Incomplete lead.
          await tx.auditLog.create({
            data: {
              userId: actorUserId,
              action: 'order.created_from_lead',
              entityType: 'Order',
              entityId: order.id,
            },
          });
        }

        // Stock is deliberately untouched here — placing an order doesn't
        // move inventory at all. It's only counted as leaving the warehouse
        // when the order actually ships (see deductOnShip), since that's
        // when physical stock really changes hands. A Cash Sell or Employee
        // Sell order has already "shipped" the moment it's rung up, so it
        // runs that same deduction immediately below instead of waiting for
        // a status change that will never come.
        let payment = null;
        if (advanceAmount > 0) {
          payment = await tx.payment.create({
            data: {
              orderId: order.id,
              method: dto.isEmployeeSell
                ? 'PAYROLL'
                : dto.isCashSell
                  ? 'CASH'
                  : (dto.paymentMethod ?? 'OTHER'),
              amount: advanceAmount,
              status: paymentStatus === 'PAID' ? 'PAID' : 'PARTIAL',
              transactionId: dto.transactionId,
              paidAt: new Date(),
            },
          });
        }

        if (isSpecialSale) {
          await this.deductOnShip(
            tx,
            { id: order.id, orderNumber, items: lineItems },
            actorUserId,
            dto.isEmployeeSell
              ? {
                  errorPrefix: 'Cannot complete Employee Sell',
                  note: 'Employee Sell',
                }
              : {
                  errorPrefix: 'Cannot complete Cash Sell',
                  note: 'Cash Sell',
                },
          );
        }

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: null,
            toStatus: isSpecialSale ? 'DELIVERED' : 'PENDING',
            note: dto.isEmployeeSell
              ? 'Employee Sell order created'
              : dto.isCashSell
                ? 'Cash Sell order created'
                : 'Order created',
            changedById: actorUserId,
          },
        });

        // Assembled from data already in hand rather than a final refetch —
        // one less round trip on the hot path.
        return {
          ...order,
          customer,
          channel,
          payments: payment ? [payment] : [],
        };
      },
      { timeout: 15000, maxWait: 5000 },
    );

    if (created.isCashSell) {
      // Deliberately after the transaction has committed, and never
      // awaited into a failure — see the method's own comment.
      await this.postCashSellIncomeToTeamtrack({
        orderNumber: created.orderNumber,
        total: created.total,
        channelSlug: channel?.slug ?? null,
      });
    } else if (created.isEmployeeSell && employeeSellUser) {
      await this.postEmployeeSellToTeamtrack({
        orderNumber: created.orderNumber,
        total: created.total,
        employeeCode: employeeSellUser.employeeCode,
      });
    }

    return created;
  }

  // Content-only edit — customer/shipping info, line items, discount,
  // delivery charge. Mirrors createOrder's pricing/stock logic exactly
  // (same channel-price fallback, same reserve-per-item loop) since it's
  // effectively re-deriving the order from a new item set. Status and
  // payments are untouched here — status has its own endpoint, and a
  // payment is only ever added via recordPayment, never overwritten.
  async updateOrder(
    id: string,
    dto: UpdateOrderDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { items: true, payments: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    if (!EDITABLE_STATUSES.has(order.status)) {
      throw new BadRequestException(
        `Order ${order.orderNumber} can no longer be edited (status: ${order.status})`,
      );
    }

    const productIds = [...new Set(dto.items.map((i) => i.productId))];
    const products = await this.prisma.product.findMany({
      where: { id: { in: productIds }, deletedAt: null },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));
    for (const item of dto.items) {
      if (!productMap.has(item.productId)) {
        throw new NotFoundException(`Product ${item.productId} not found`);
      }
    }

    const channelPrices = new Map<string, number>();
    if (order.channelId) {
      const overrides = await this.prisma.productChannel.findMany({
        where: { channelId: order.channelId, productId: { in: productIds } },
      });
      for (const o of overrides) {
        channelPrices.set(o.productId, toNumber(o.price));
      }
    }

    const variantIds = [
      ...new Set(
        dto.items.map((i) => i.variantId).filter((id): id is string => !!id),
      ),
    ];
    const variants = variantIds.length
      ? await this.prisma.productVariant.findMany({
          where: { id: { in: variantIds }, deletedAt: null, isActive: true },
        })
      : [];
    const variantMap = new Map(variants.map((v) => [v.id, v]));
    for (const item of dto.items) {
      if (!item.variantId) continue;
      const variant = variantMap.get(item.variantId);
      if (!variant) {
        throw new NotFoundException(`Variant ${item.variantId} not found`);
      }
      if (variant.productId !== item.productId) {
        throw new BadRequestException(
          `Variant ${item.variantId} does not belong to product ${item.productId}`,
        );
      }
    }

    // isSuggested lives per (product, variant) quantity, not per row, so an
    // existing line can already be split across two DB rows — one kept from
    // the original order, one from an earlier suggested add. Both are
    // collapsed here into one total and one already-suggested total per key,
    // which is what lets a later edit tell "more of what was already there"
    // apart from "a genuinely new addition".
    const lineKey = (productId: string, variantId: string | null) =>
      `${productId}:${variantId ?? ''}`;
    const existingTotalQtyByKey = new Map<string, number>();
    const existingSuggestedQtyByKey = new Map<string, number>();
    for (const i of order.items) {
      const key = lineKey(i.productId, i.variantId);
      existingTotalQtyByKey.set(key, (existingTotalQtyByKey.get(key) ?? 0) + i.quantity);
      if (i.isSuggested) {
        existingSuggestedQtyByKey.set(
          key,
          (existingSuggestedQtyByKey.get(key) ?? 0) + i.quantity,
        );
      }
    }
    // Filled in below, one entry per (product, variant) that picked up new
    // suggested quantity in THIS edit — a brand-new line, or more units
    // added to one that already existed — so the Activity log can report
    // exactly what was added, not the line's full accumulated total.
    const newlySuggestedAdditions: {
      productName: string;
      sku: string;
      quantity: number;
    }[] = [];

    const lineItems = dto.items.flatMap((item) => {
      const product = productMap.get(item.productId)!;
      const variant = item.variantId ? variantMap.get(item.variantId) : null;
      const unitPrice =
        item.unitPrice ??
        (variant
          ? toNumber(variant.basePrice)
          : (channelPrices.get(item.productId) ?? toNumber(product.basePrice)));
      const discount = item.discount ?? 0;
      const sku = variant?.sku ?? product.sku;

      const key = lineKey(item.productId, variant?.id ?? null);
      const prevTotal = existingTotalQtyByKey.get(key) ?? 0;
      const prevSuggested = existingSuggestedQtyByKey.get(key) ?? 0;
      const prevOriginal = prevTotal - prevSuggested;

      // A brand-new line is entirely a suggested addition. Raising an
      // existing line's quantity leaves its original portion untouched and
      // adds the increase on top of whatever was already suggested — e.g.
      // "customer ordered 2, agent added 1 more" becomes 2 original + 1
      // suggested, not 3 suggested. Lowering it comes off the suggested
      // portion first, only reaching into the original once that's used up.
      let originalQty: number;
      let suggestedQty: number;
      if (prevTotal === 0) {
        originalQty = 0;
        suggestedQty = item.quantity;
      } else if (item.quantity >= prevTotal) {
        originalQty = prevOriginal;
        suggestedQty = prevSuggested + (item.quantity - prevTotal);
      } else {
        const removed = prevTotal - item.quantity;
        suggestedQty = Math.max(0, prevSuggested - removed);
        originalQty = item.quantity - suggestedQty;
      }

      const addedSuggestedQty = suggestedQty - prevSuggested;
      if (addedSuggestedQty > 0) {
        newlySuggestedAdditions.push({
          productName: product.name,
          sku,
          quantity: addedSuggestedQty,
        });
      }

      const rows = [
        { quantity: originalQty, isSuggested: false },
        { quantity: suggestedQty, isSuggested: true },
      ].filter((r) => r.quantity > 0);
      // Only possible if item.quantity itself is 0, which validItems on the
      // frontend already filters out before this ever arrives — kept as a
      // fallback so a stray 0 still produces a sane single row instead of
      // silently vanishing.
      if (rows.length === 0) {
        rows.push({ quantity: item.quantity, isSuggested: prevSuggested > 0 });
      }

      // The line's own (e.g. website checkout) discount belongs with the
      // portion the customer actually drove — split isn't worth doing for
      // a figure this is only ever the whole line's.
      return rows.map((row) => {
        const rowDiscount = rows.length === 1 || !row.isSuggested ? discount : 0;
        const total = row.quantity * unitPrice - rowDiscount;
        if (total < 0) {
          throw new BadRequestException(`Discount exceeds line total for ${sku}`);
        }
        return {
          productId: product.id,
          productName: product.name,
          sku,
          variantId: variant?.id ?? null,
          variantLabel: variant?.unitLabel ?? null,
          quantity: row.quantity,
          unitPrice,
          discount: rowDiscount,
          total,
          isSuggested: row.isSuggested,
        };
      });
    });

    const subtotal = lineItems.reduce((sum, li) => sum + li.total, 0);
    const orderDiscount = dto.discount ?? toNumber(order.discount);
    // Tracked purely for the "Employee Discount Order" tag — never read
    // back into the total formula itself (orderDiscount already is the
    // real, combined figure that does that).
    const manualDiscount = dto.manualDiscount ?? toNumber(order.manualDiscount);
    const shippingFee = dto.shippingFee ?? toNumber(order.shippingFee);
    const total = subtotal - orderDiscount + shippingFee;
    if (total < 0) {
      throw new BadRequestException('Order total cannot be negative');
    }

    // The edit itself never touches payments, but a smaller total after
    // editing (e.g. removing an item) can turn an already-PARTIAL order
    // PAID, or vice versa — so paymentStatus is re-derived against the
    // existing payments rather than left stale.
    const paidSoFar = order.payments
      .filter((p) => p.status !== 'REFUNDED')
      .reduce((sum, p) => sum + toNumber(p.amount), 0);
    const paymentStatus: PaymentStatus =
      paidSoFar <= 0 ? 'UNPAID' : paidSoFar >= total ? 'PAID' : 'PARTIAL';

    return runTransaction(
      this.prisma,
      async (tx) => {
        let customerId = order.customerId;
        if (dto.customerId || dto.customerName || dto.customerPhone) {
          const customer = await this.customersService.resolveCustomer(
            {
              customerId: dto.customerId,
              name: dto.customerName,
              phone: dto.customerPhone,
              email: dto.customerEmail,
            },
            tx,
            actorUserId,
          );
          customerId = customer.id;
        }

        // Stock is untouched here too, same as createOrder — editing an
        // order's items has no inventory effect until it actually ships.
        await tx.orderItem.deleteMany({ where: { orderId: id } });
        await tx.orderItem.createMany({
          data: lineItems.map((li) => ({
            orderId: id,
            productId: li.productId,
            productName: li.productName,
            sku: li.sku,
            variantId: li.variantId,
            variantLabel: li.variantLabel,
            quantity: li.quantity,
            unitPrice: li.unitPrice,
            discount: li.discount,
            total: li.total,
            isSuggested: li.isSuggested,
          })),
        });

        // One Activity log row per product/variant that picked up new
        // suggested quantity in this edit (not the whole edit, and not the
        // line's full accumulated total) — "who added what", same detail an
        // agent upselling a non-responsive customer would want to see later.
        for (const addition of newlySuggestedAdditions) {
          await tx.auditLog.create({
            data: {
              userId: actorUserId,
              action: 'order.suggested_item_added',
              entityType: 'Order',
              entityId: id,
              after: addition,
            },
          });
        }

        const updated = await tx.order.update({
          where: { id },
          data: {
            customerId,
            shippingName: dto.customerName ?? order.shippingName,
            shippingPhone: dto.customerPhone ?? order.shippingPhone,
            shippingAddress: dto.shippingAddress ?? order.shippingAddress,
            deliveryMethod: dto.deliveryMethod ?? order.deliveryMethod,
            source: dto.source ?? order.source,
            notes: dto.notes ?? order.notes,
            preorderReason: dto.preorderReason ?? order.preorderReason,
            preorderNotifyAt: dto.preorderNotifyAt
              ? new Date(dto.preorderNotifyAt)
              : order.preorderNotifyAt,
            subtotal,
            discount: orderDiscount,
            manualDiscount,
            shippingFee,
            total,
            paymentStatus,
          },
          include: {
            items: true,
            customer: true,
            channel: true,
            payments: true,
          },
        });

        await tx.auditLog.create({
          data: {
            userId: actorUserId,
            action: 'order.edited',
            entityType: 'Order',
            entityId: id,
            before: {
              subtotal: toNumber(order.subtotal),
              total: toNumber(order.total),
            },
            after: { subtotal, total },
          },
        });

        return updated;
      },
      { timeout: 15000, maxWait: 5000 },
    );
  }

  // The order-confirmation page's "একই পার্সেলে যোগ করুন" strip — adds one
  // admin-curated product (Settings → Checkout Management) to an order the
  // customer just placed, at that feature's advertised discount, with no
  // added delivery charge (shippingFee is left exactly as it was). Called
  // from the public, unauthenticated storefront API — channel ownership,
  // order status, and the countdown window are all re-checked here
  // server-side, never trusted from the client's own (cosmetic) timer.
  async addCheckoutUpsellItem(
    orderId: string,
    channelId: string,
    item: {
      productId: string;
      productName: string;
      sku: string;
      unitPrice: number;
      discountPercent: number;
      durationMinutes: number;
    },
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true },
    });
    if (!order || order.channelId !== channelId) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }
    // Once approved (or moved past PENDING some other way), it's already
    // being packed — same "no longer editable" line Web Orders itself draws.
    if (order.status !== 'PENDING' || order.webApprovedAt) {
      throw new BadRequestException(
        'This order has already moved on to packing — it can no longer be added to.',
      );
    }
    const deadline = new Date(
      order.createdAt.getTime() + item.durationMinutes * 60_000,
    );
    if (new Date() > deadline) {
      throw new BadRequestException('This offer has expired for this order.');
    }

    const lineDiscount = Math.round(
      (item.unitPrice * item.discountPercent) / 100,
    );
    const lineTotal = item.unitPrice - lineDiscount;

    return runTransaction(
      this.prisma,
      async (tx) => {
        // Adding the same upsell product twice (e.g. a retried click)
        // increases that one line's quantity rather than creating a
        // duplicate row — same "merge into the existing line" behavior the
        // cart itself uses before an order even exists.
        const existing = order.items.find(
          (i) => i.productId === item.productId && !i.variantId,
        );
        if (existing) {
          await tx.orderItem.update({
            where: { id: existing.id },
            data: {
              quantity: existing.quantity + 1,
              discount: toNumber(existing.discount) + lineDiscount,
              total: toNumber(existing.total) + lineTotal,
            },
          });
        } else {
          await tx.orderItem.create({
            data: {
              orderId: order.id,
              productId: item.productId,
              productName: item.productName,
              sku: item.sku,
              quantity: 1,
              unitPrice: item.unitPrice,
              discount: lineDiscount,
              total: lineTotal,
            },
          });
        }

        const items = await tx.orderItem.findMany({
          where: { orderId: order.id },
        });
        const subtotal = items.reduce((sum, i) => sum + toNumber(i.total), 0);
        // shippingFee is read, never recomputed — this is exactly the "no
        // added delivery charge" the strip advertises.
        const total =
          subtotal - toNumber(order.discount) + toNumber(order.shippingFee);

        const updated = await tx.order.update({
          where: { id: order.id },
          data: { subtotal, total },
          include: { items: true },
        });

        await tx.auditLog.create({
          data: {
            action: 'order.checkout_upsell_item_added',
            entityType: 'Order',
            entityId: order.id,
            after: {
              productId: item.productId,
              productName: item.productName,
              discountPercent: item.discountPercent,
            },
          },
        });

        return updated;
      },
      { timeout: 15000, maxWait: 5000 },
    );
  }

  // Adds a payment against an existing order without touching its items or
  // status — the counterpart to createOrder's initial-advance handling, for
  // money collected after the fact (e.g. a bKash advance sent later, or a
  // COD balance settled on delivery). paymentStatus is re-derived from the
  // running total of every non-refunded payment, not just this one.
  async recordPayment(
    id: string,
    dto: RecordPaymentDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { payments: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    if (order.status === 'CANCELLED') {
      throw new BadRequestException(
        'Cannot record a payment on a cancelled order',
      );
    }

    const total = toNumber(order.total);
    const paidSoFar = order.payments
      .filter((p) => p.status !== 'REFUNDED')
      .reduce((sum, p) => sum + toNumber(p.amount), 0);
    const newPaidTotal = paidSoFar + dto.amount;
    const paymentStatus: PaymentStatus =
      newPaidTotal <= 0 ? 'UNPAID' : newPaidTotal >= total ? 'PAID' : 'PARTIAL';

    const [, updatedOrder] = await this.prisma.$transaction([
      this.prisma.payment.create({
        data: {
          orderId: id,
          method: dto.method,
          amount: dto.amount,
          status: paymentStatus === 'PAID' ? 'PAID' : 'PARTIAL',
          transactionId: dto.transactionId,
          paidAt: new Date(),
        },
      }),
      this.prisma.order.update({
        where: { id },
        data: { paymentStatus },
        include: { items: true, customer: true, channel: true, payments: true },
      }),
    ]);

    return updatedOrder;
  }

  async updatePayment(
    orderId: string,
    paymentId: string,
    dto: UpdatePaymentDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { payments: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    const payment = order.payments.find((p) => p.id === paymentId);
    if (!payment) {
      throw new NotFoundException(
        `Payment ${paymentId} not found on this order`,
      );
    }

    if (order.status === 'CANCELLED') {
      throw new BadRequestException(
        'Cannot edit a payment on a cancelled order',
      );
    }

    const total = toNumber(order.total);
    // Re-derive paymentStatus against every OTHER payment plus this one's
    // new amount, same re-derivation recordPayment does for a fresh payment.
    const otherPaid = order.payments
      .filter((p) => p.id !== paymentId && p.status !== 'REFUNDED')
      .reduce((sum, p) => sum + toNumber(p.amount), 0);
    const newAmount = dto.amount ?? toNumber(payment.amount);
    const newPaidTotal = otherPaid + newAmount;
    const paymentStatus: PaymentStatus =
      newPaidTotal <= 0 ? 'UNPAID' : newPaidTotal >= total ? 'PAID' : 'PARTIAL';

    const [, updatedOrder] = await this.prisma.$transaction([
      this.prisma.payment.update({
        where: { id: paymentId },
        data: {
          amount: dto.amount,
          method: dto.method,
          transactionId:
            dto.transactionId !== undefined
              ? dto.transactionId || null
              : undefined,
          status: paymentStatus === 'PAID' ? 'PAID' : 'PARTIAL',
        },
      }),
      this.prisma.order.update({
        where: { id: orderId },
        data: { paymentStatus },
        include: { items: true, customer: true, channel: true, payments: true },
      }),
    ]);

    return updatedOrder;
  }

  async updateStatus(
    id: string,
    dto: UpdateOrderStatusDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { items: true },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    const allowed = TRANSITIONS[order.status];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(
        `Cannot transition order from ${order.status} to ${dto.status}`,
      );
    }

    return runTransaction(
      this.prisma,
      async (tx) => {
        // Stock is committed to an order the moment it's marked Ready to
        // Ship — not when it's later marked Shipped — since that's when its
        // items actually get pulled aside for packing. SHIPPED itself does
        // nothing to stock below: it's only reachable from READY_TO_SHIP,
        // so the deduction already happened on the way in. Leaving RTS for
        // anything other than actually shipping (back to Pending/
        // Processing, or cancelling) puts that same stock straight back —
        // same as a post-shipment RETURNED does once it's gone further.
        if (dto.status === 'READY_TO_SHIP') {
          await this.deductOnShip(tx, order, actorUserId);
        } else if (
          order.status === 'READY_TO_SHIP' &&
          dto.status !== 'SHIPPED'
        ) {
          await this.restockOnReturn(
            tx,
            order,
            'restock',
            actorUserId,
            'rts_reversal',
          );
        } else if (order.status === 'SHIPPED' && dto.status === 'PENDING') {
          // Pulled back from SHIPPED, not a post-delivery return — same
          // stock restoration as leaving RTS early, just a later point in
          // the pipeline to be reversing out of.
          await this.restockOnReturn(
            tx,
            order,
            'restock',
            actorUserId,
            'shipped_reversal',
          );
        } else if (dto.status === 'RETURNED') {
          await this.restockOnReturn(
            tx,
            order,
            dto.returnAction ?? 'restock',
            actorUserId,
          );
        }

        const shipmentStatus =
          dto.status === 'SHIPPED'
            ? 'SHIPPED'
            : dto.status === 'DELIVERED'
              ? 'DELIVERED'
              : dto.status === 'RETURNED'
                ? 'RETURNED'
                : dto.status === 'LOST'
                  ? 'FAILED'
                  : order.status === 'SHIPPED' && dto.status === 'PENDING'
                    ? 'NOT_SHIPPED'
                    : undefined;

        const updated = await tx.order.update({
          where: { id },
          data: {
            status: dto.status,
            ...(shipmentStatus ? { shipmentStatus } : {}),
          },
          include: { items: true, customer: true, channel: true },
        });

        const note =
          dto.status === 'RETURNED'
            ? [dto.note, `[${dto.returnAction ?? 'restock'}]`]
                .filter(Boolean)
                .join(' ')
            : dto.note;

        await tx.orderStatusHistory.create({
          data: {
            orderId: id,
            fromStatus: order.status,
            toStatus: dto.status,
            note,
            changedById: actorUserId,
          },
        });

        return updated;
      },
      { timeout: 10000, maxWait: 5000 },
    );
  }

  // Automatically advances a PREORDER order to PENDING once its
  // notification date has arrived — the same target as the manual
  // "Convert to Pending" action, just clock-triggered instead of a click.
  // Fires exactly at the *start* of that calendar day, Asia/Dhaka midnight
  // — not the specific clock time originally picked for preorderNotifyAt,
  // which is informational only, not a precise countdown target. Runs
  // once a day, at midnight, rather than polling — the trigger genuinely
  // is "has this day started", not "has N minutes passed". No stock side
  // effect either way — PREORDER already reserves stock exactly like
  // PENDING (see TRANSITIONS' own comment). changedById stays null, same
  // convention as the Steadfast webhook's own auto-sync history rows —
  // shows as "—" in the activity log, not a user.
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, { timeZone: 'Asia/Dhaka' })
  async processDuePreorders() {
    const cutoff = businessEndOfDay(businessToday());
    const due = await this.prisma.order.findMany({
      where: { status: 'PREORDER', preorderNotifyAt: { lte: cutoff } },
      select: { id: true },
    });
    for (const order of due) {
      const { count } = await this.prisma.order.updateMany({
        where: { id: order.id, status: 'PREORDER' },
        data: { status: 'PENDING' },
      });
      // Someone already moved it by hand in the meantime — skip the
      // history row rather than recording a change that didn't happen.
      if (count === 0) continue;
      await this.prisma.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: 'PREORDER',
          toStatus: 'PENDING',
          note: 'Preorder notification date reached — moved to Pending automatically',
          changedById: null,
        },
      });
    }
  }

  // Independent of Order.status — a plain field update with no state
  // machine (any value can follow any value, ARCHITECTURE.md §17). Never
  // touches status, stock, or the shipment/payment state; logged to the
  // generic AuditLog rather than a dedicated history table so the Order
  // Detail timeline can merge it with OrderStatusHistory by timestamp.
  async updateCustomerResponse(
    id: string,
    dto: UpdateCustomerResponseDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    const [updated] = await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id },
        // Always credits whoever makes this change — the one exception
        // (approving out of Advance Payment keeps the original setter) is
        // approveWebOrder's own rule, not this one; every customerResponse
        // change, including moving OUT of Advance Payment into something
        // else, is this actor's own action.
        data: {
          customerResponse: dto.customerResponse,
          webHandledById: actorUserId ?? order.webHandledById,
        },
      }),
      this.prisma.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'order.customer_response_change',
          entityType: 'Order',
          entityId: id,
          before: { customerResponse: order.customerResponse },
          after: {
            customerResponse: dto.customerResponse,
            note: dto.note ?? null,
          },
        },
      }),
    ]);
    return updated;
  }

  // Manual triage of an overdue SHIPPED order (see OverdueResponse's schema
  // comment) — only meaningful while the order is still SHIPPED, since once
  // it's actually delivered/returned/etc. (whether by hand or Steadfast's
  // webhook auto-sync) it stops being "overdue" by definition.
  async updateOverdueResponse(
    id: string,
    dto: UpdateOverdueResponseDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);
    if (order.status !== 'SHIPPED') {
      throw new BadRequestException(
        `Order ${order.orderNumber} is not Shipped (status: ${order.status})`,
      );
    }

    const [updated] = await this.prisma.$transaction([
      this.prisma.order.update({
        where: { id },
        data: { overdueResponse: dto.overdueResponse },
      }),
      this.prisma.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'order.overdue_response_change',
          entityType: 'Order',
          entityId: id,
          before: { overdueResponse: order.overdueResponse },
          after: {
            overdueResponse: dto.overdueResponse,
            note: dto.note ?? null,
          },
        },
      }),
    ]);
    return updated;
  }

  // Books a real shipment with the chosen courier integration. Deliberately
  // separate from updateStatus/the SHIPPED transition — an admin can still
  // mark an order SHIPPED by hand with no courier involved at all, exactly
  // as before this existed; this only ever runs when explicitly asked to
  // book via a specific integration, and never touches Order.status or
  // Order.shipmentStatus or the stock-deduction logic in deductOnShip.
  async createShipment(
    id: string,
    dto: CreateOrderShipmentDto,
    actorUserId: string | undefined,
    user: JwtPayload,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: { select: { productName: true, quantity: true } },
        payments: { select: { amount: true, status: true } },
      },
    });
    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    await this.assertChannelAccess(user, order.channelId);

    const existingShipment = await this.prisma.shipment.findUnique({
      where: { orderId: id },
    });
    // A double-click or retried request must never book twice — once a
    // consignment id comes back from the courier, this order is done.
    if (existingShipment?.externalConsignmentId) {
      throw new ConflictException(
        'A shipment has already been booked for this order',
      );
    }

    const { provider, credentials } =
      await this.integrationsService.getDecryptedCredentials(dto.integrationId);
    const adapter = this.providerRegistry.get(provider);

    // What's actually still owed — an advance already collected (see
    // Payment) comes off the total before asking the courier to collect
    // the rest as COD, same fix as the Order List/Order Details/invoice
    // totals (those display it; this is the one place it affects real
    // money collected on delivery).
    const paidSoFar = order.payments
      .filter((p) => p.status !== 'REFUNDED')
      .reduce((sum, p) => sum + toNumber(p.amount), 0);
    const codAmount = Math.max(0, toNumber(order.total) - paidSoFar);

    // Lets the courier (and the merchant, browsing their own Steadfast
    // panel) see what's actually in the parcel — shows up as "Contents &
    // note" there. Steadfast truncates notes over 480 characters rather
    // than rejecting them, so no length handling needed here.
    const note = order.items
      .map((item) => `${item.productName} x${item.quantity}`)
      .join(', ');

    const result = await adapter.createShipment(credentials, {
      invoice: order.orderNumber,
      recipientName: order.shippingName,
      recipientPhone: order.shippingPhone,
      recipientAddress: order.shippingAddress,
      codAmount,
      note,
    });

    if (!result.success) {
      throw new BadRequestException(result.message);
    }

    const shipment = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.shipment.upsert({
        where: { orderId: id },
        create: {
          orderId: id,
          provider,
          integrationId: dto.integrationId,
          courierName: provider,
          status: 'PROCESSING',
          externalConsignmentId: result.externalConsignmentId,
          externalTrackingCode: result.externalTrackingCode,
          trackingNumber: result.externalTrackingCode,
          codAmount,
          rawResponse: result.raw as Prisma.InputJsonValue,
          lastSyncedAt: new Date(),
        },
        update: {
          provider,
          integrationId: dto.integrationId,
          courierName: provider,
          status: 'PROCESSING',
          externalConsignmentId: result.externalConsignmentId,
          externalTrackingCode: result.externalTrackingCode,
          trackingNumber: result.externalTrackingCode,
          codAmount,
          rawResponse: result.raw as Prisma.InputJsonValue,
          lastSyncedAt: new Date(),
        },
      });
      await tx.shipmentEvent.create({
        data: {
          shipmentId: saved.id,
          status: 'PROCESSING',
          note: `Booked via ${provider}`,
          rawResponse: result.raw as Prisma.InputJsonValue,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actorUserId,
          action: 'shipment.created_via_courier',
          entityType: 'Order',
          entityId: id,
          after: {
            provider,
            integrationId: dto.integrationId,
            externalConsignmentId: result.externalConsignmentId,
          } as Prisma.InputJsonValue,
        },
      });
      return saved;
    });

    return shipment;
  }

  private async deductOnShip(
    tx: Prisma.TransactionClient,
    order: {
      id: string;
      orderNumber: string;
      items: {
        productId: string;
        variantId: string | null;
        quantity: number;
        sku: string;
        productName: string;
      }[];
    },
    actorUserId?: string,
    // The RTS caller leaves this at its default so its error text and
    // StockMovement note read exactly as before; only the Cash Sell caller
    // passes its own.
    reason: { errorPrefix: string; note: string } = {
      errorPrefix: 'Cannot mark Ready to Ship',
      note: 'Ready to Ship',
    },
  ) {
    // Fires once an order reaches READY_TO_SHIP — only has to check against
    // and deduct from currentStock itself (no reservedStock bookkeeping).
    // A variant line deducts from that ProductVariant's own `stock` column
    // instead of the product-level `inventory` row — the two are separate,
    // unreconciled numbers in this schema (Inventory has no per-variant
    // breakdown), so a variant sale was never going to move the product's
    // aggregate currentStock correctly anyway. No StockMovement is logged
    // for variant lines: that ledger's `balanceAfter` is an Inventory
    // snapshot, and Inventory isn't what changed here.
    const movements: Prisma.StockMovementCreateManyInput[] = [];
    for (const item of order.items) {
      if (item.variantId) {
        const rows = await tx.$queryRaw<{ stock: number }[]>`
          UPDATE product_variants
          SET "stock" = "stock" - ${item.quantity}, "updatedAt" = now()
          WHERE "id" = ${item.variantId}
            AND "stock" >= ${item.quantity}
          RETURNING "stock"
        `;
        if (rows.length === 0) {
          throw new ConflictException(
            `${reason.errorPrefix} — insufficient stock for ${item.sku} (${item.productName})`,
          );
        }
        continue;
      }
      const rows = await tx.$queryRaw<StockRow[]>`
        UPDATE inventory
        SET "currentStock" = "currentStock" - ${item.quantity}, "updatedAt" = now()
        WHERE "productId" = ${item.productId}
          AND "currentStock" >= ${item.quantity}
        RETURNING "currentStock"
      `;
      if (rows.length === 0) {
        throw new ConflictException(
          `${reason.errorPrefix} — insufficient stock for ${item.sku} (${item.productName})`,
        );
      }
      movements.push({
        productId: item.productId,
        type: 'DEDUCT',
        quantity: -item.quantity,
        balanceAfter: rows[0].currentStock,
        referenceType: 'ORDER',
        referenceId: order.id,
        note: `${reason.note} — order ${order.orderNumber}`,
        createdById: actorUserId,
      });
    }
    await tx.stockMovement.createMany({ data: movements });
  }

  private async restockOnReturn(
    tx: Prisma.TransactionClient,
    order: {
      id: string;
      orderNumber: string;
      items: {
        productId: string;
        variantId: string | null;
        quantity: number;
      }[];
    },
    action: 'restock' | 'write_off',
    actorUserId?: string,
    // Lets the ledger note say what actually happened — an order reversed
    // out of READY_TO_SHIP (back to Pending/Processing, or cancelled) never
    // physically left the building, so it isn't a "return" in the normal,
    // post-shipment sense even though the stock movement is identical.
    // shipped_reversal is the SHIPPED -> PENDING bulk action: the order did
    // physically ship, but is being walked all the way back for re-packing,
    // so the stock deducted on entering RTS needs to go back too.
    reason: 'returned' | 'rts_reversal' | 'shipped_reversal' = 'returned',
  ) {
    // write_off intentionally writes no StockMovement — nothing changed in
    // Inventory, so there's nothing to log in a ledger whose whole purpose
    // is explaining currentStock changes. The write-off itself is recorded
    // on the OrderStatusHistory note instead.
    if (action === 'write_off') return;

    const movements: Prisma.StockMovementCreateManyInput[] = [];
    for (const item of order.items) {
      if (item.variantId) {
        await tx.$executeRaw`
          UPDATE product_variants
          SET "stock" = "stock" + ${item.quantity}, "updatedAt" = now()
          WHERE "id" = ${item.variantId}
        `;
        continue;
      }
      const rows = await tx.$queryRaw<StockRow[]>`
        UPDATE inventory
        SET "currentStock" = "currentStock" + ${item.quantity}, "updatedAt" = now()
        WHERE "productId" = ${item.productId}
        RETURNING "currentStock"
      `;
      movements.push({
        productId: item.productId,
        type: 'RETURN',
        quantity: item.quantity,
        balanceAfter: rows[0].currentStock,
        referenceType: 'ORDER',
        referenceId: order.id,
        note:
          reason === 'rts_reversal'
            ? `Moved out of Ready to Ship — order ${order.orderNumber}`
            : reason === 'shipped_reversal'
              ? `Moved back from Shipped to Pending — order ${order.orderNumber}`
              : `Returned & restocked — order ${order.orderNumber}`,
        createdById: actorUserId,
      });
    }
    await tx.stockMovement.createMany({ data: movements });
  }

  private async generateOrderNumber(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const result = await tx.$queryRaw<{ nextval: bigint }[]>`
      SELECT nextval('order_number_seq') as nextval
    `;
    return `OBM-${result[0].nextval.toString()}`;
  }

  private async generateWebOrderNumber(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const result = await tx.$queryRaw<{ nextval: bigint }[]>`
      SELECT nextval('web_order_number_seq') as nextval
    `;
    return `WEB-${result[0].nextval.toString()}`;
  }

  private async generateTalkfuzeOrderNumber(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const result = await tx.$queryRaw<{ nextval: bigint }[]>`
      SELECT nextval('talkfuze_order_number_seq') as nextval
    `;
    return `TLK-${result[0].nextval.toString()}`;
  }

  private async generateCashSellNumber(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const result = await tx.$queryRaw<{ nextval: bigint }[]>`
      SELECT nextval('cash_sell_number_seq') as nextval
    `;
    return `CS-${result[0].nextval.toString().padStart(3, '0')}`;
  }

  private async generateEmployeeSellNumber(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const result = await tx.$queryRaw<{ nextval: bigint }[]>`
      SELECT nextval('employee_sell_number_seq') as nextval
    `;
    return `ES-${result[0].nextval.toString().padStart(3, '0')}`;
  }

  // Mirrors a Cash Sell order into Teamtrack's own Finance > Income table —
  // a completely separate app/database (see ~/teamtrack), reached directly
  // since there's no API/auth path between the two apps for this. Best
  // effort: this runs after the order's own transaction has already
  // committed, and any failure here is only logged, never thrown — a
  // Teamtrack outage must never fail or roll back the order itself.
  //
  // Uses a one-off PrismaClient pointed at Teamtrack's own database (not
  // this app's PrismaService — a completely different schema/project)
  // rather than a raw `pg` connection: in this environment, `pg`'s own TCP
  // connect to Neon unexplainably hangs/times out even for this app's own
  // database, while Prisma's engine connects to either database instantly.
  private async postCashSellIncomeToTeamtrack(order: {
    orderNumber: string;
    total: Prisma.Decimal;
    channelSlug: string | null;
  }) {
    const url = process.env.TEAMTRACK_DATABASE_URL;
    if (!url) return;

    const client = new PrismaClient({ datasources: { db: { url } } });
    try {
      await client.$executeRaw`
        INSERT INTO income (date, description, amount, source, invoice_id, note, business_name)
        VALUES (
          CURRENT_DATE,
          ${`Cash sale — Order ${order.orderNumber}`},
          ${toNumber(order.total)},
          'Cash Sell',
          ${order.orderNumber},
          'OBM Commerce Hub',
          ${
            order.channelSlug
              ? (CASH_SELL_TEAMTRACK_BUSINESS[order.channelSlug] ?? null)
              : null
          }
        )
      `;
    } catch (err) {
      this.logger.error(
        `Failed to post Cash Sell order ${order.orderNumber} to Teamtrack income: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      await client.$disconnect().catch(() => undefined);
    }
  }

  // Mirrors an Employee Sell order into Teamtrack's own Product Buy table
  // (tied to payroll — see getProductBuyDetailsForMonth in Teamtrack's own
  // src/lib/productBuys.ts) — same cross-app/direct-DB approach as
  // postCashSellIncomeToTeamtrack, for the same reasons (no API/auth path
  // between the two apps, `pg` unreliable in this environment, best-effort
  // so a Teamtrack outage never fails or rolls back the order itself).
  //
  // The OBM User selected in the Employee Sell dropdown is matched to a
  // Teamtrack employee by Employee ID (User.employeeCode <-> Teamtrack's
  // own employees.employee_id, both unique) rather than email — Teamtrack
  // assigns every employee a unique Employee ID specifically for this kind
  // of cross-reference, and it's set on the same New/Edit User form the
  // "Emp Code" field already exposes. If the picked user has no
  // employeeCode set, or no Teamtrack employee has that employee_id, this
  // just logs and does nothing; the OBM order itself is unaffected either
  // way.
  private async postEmployeeSellToTeamtrack(order: {
    orderNumber: string;
    total: Prisma.Decimal;
    employeeCode: string | null;
  }) {
    const url = process.env.TEAMTRACK_DATABASE_URL;
    if (!url) return;

    if (!order.employeeCode) {
      this.logger.error(
        `Cannot post Employee Sell order ${order.orderNumber} to Teamtrack: picked user has no Employee ID (Emp Code) set`,
      );
      return;
    }

    const client = new PrismaClient({ datasources: { db: { url } } });
    try {
      const employees = await client.$queryRaw<{ id: string }[]>`
        SELECT id FROM employees WHERE employee_id = ${order.employeeCode} LIMIT 1
      `;
      const employeeId = employees[0]?.id;
      if (!employeeId) {
        this.logger.error(
          `Cannot post Employee Sell order ${order.orderNumber} to Teamtrack: no Teamtrack employee with Employee ID ${order.employeeCode}`,
        );
        return;
      }

      const amount = toNumber(order.total);
      await client.$executeRaw`
        INSERT INTO product_buys (employee_id, amount, product_price, discount_price, purchase_date, item, note, payment_status)
        VALUES (
          ${employeeId}::uuid,
          ${amount},
          ${amount},
          0,
          CURRENT_DATE,
          ${`Employee Sell — Order ${order.orderNumber}`},
          'OBM Commerce Hub',
          'Unpaid'
        )
      `;
    } catch (err) {
      this.logger.error(
        `Failed to post Employee Sell order ${order.orderNumber} to Teamtrack product buy: ${err instanceof Error ? err.message : err}`,
      );
    } finally {
      await client.$disconnect().catch(() => undefined);
    }
  }
}
