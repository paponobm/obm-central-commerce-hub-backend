import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { OrderSource, PaymentMethod } from '@prisma/client';
import { CreateOrderItemDto } from './create-order-item.dto';

export class CreateOrderDto {
  @IsEnum(OrderSource)
  source: OrderSource;

  // Only meaningful when source is TALKFUZE — which platform (FACEBOOK,
  // INSTAGRAM, OTHER) Talkfuze's own API says the order came in on.
  @IsOptional()
  @IsEnum(OrderSource)
  talkfuzePlatform?: OrderSource;

  // "None" per the manual-order spec — a phone/manual order isn't
  // necessarily tied to any storefront.
  @IsOptional()
  @IsString()
  channelId?: string;

  // Existing customer wins if provided; otherwise customerName+customerPhone
  // create (or, if that phone already exists, reuse) a customer.
  @IsOptional()
  @IsString()
  customerId?: string;

  // Set when the order is created from an Incomplete checkout lead. The lead
  // is removed and its notes move to the order, in the same transaction.
  @IsOptional()
  @IsString()
  checkoutLeadId?: string;

  @IsOptional()
  @IsString()
  customerName?: string;

  @IsOptional()
  @IsString()
  customerPhone?: string;

  @IsOptional()
  @IsEmail()
  customerEmail?: string;

  // Shipping snapshot — falls back to the customer's own info when omitted.
  @IsOptional()
  @IsString()
  shippingName?: string;

  @IsOptional()
  @IsString()
  shippingPhone?: string;

  @IsOptional()
  @IsString()
  shippingAddress?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateOrderItemDto)
  items: CreateOrderItemDto[];

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  discount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  shippingFee?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  // Informational only — see the matching column comment in schema.prisma.
  @IsOptional()
  @IsString()
  deliveryMethod?: string;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  // true = collected in full at order time (e.g. bKash confirmed up front).
  // Omitted/false = UNPAID (COD, "due" per the manual-order spec). Superseded
  // by advanceAmount when that's provided — kept for the storefront's guest
  // checkout, which only ever sends `isPaid: false`.
  @IsOptional()
  @IsBoolean()
  isPaid?: boolean;

  // A partial payment collected up front (e.g. a bKash booking advance),
  // balance due on delivery. 0/omitted = UNPAID, >= the order total = PAID,
  // anything in between = PARTIAL — see PaymentStatus in schema.prisma.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  advanceAmount?: number;

  // e.g. a bKash/Nagad reference number for the advance payment — recorded
  // on the Payment row, never used to identify/verify the payment itself.
  @IsOptional()
  @IsString()
  transactionId?: string;

  // true = the order starts life as PREORDER instead of PENDING (booked
  // ahead of stock arriving — see the OrderStatus enum comment). Reason and
  // notify-at are both optional even when this is true.
  @IsOptional()
  @IsBoolean()
  isPreorder?: boolean;

  // true = an in-person cash sale (New Order's "Cash Sell" toggle) — the
  // order is created straight into DELIVERED/PAID with a CS-### number,
  // overriding paymentMethod/isPaid/advanceAmount/isPreorder above. See
  // Order.isCashSell in schema.prisma.
  @IsOptional()
  @IsBoolean()
  isCashSell?: boolean;

  // true = an in-person sale rung up for a staff member (New Order's
  // "Employee Sell" toggle) — same DELIVERED/ES-### treatment as Cash Sell,
  // but paid via PaymentMethod.PAYROLL and mirrored into Teamtrack's
  // Product Buy (tied to payroll) instead of Income. Requires
  // employeeUserId. Mutually exclusive with isCashSell — see
  // Order.isEmployeeSell in schema.prisma.
  @IsOptional()
  @IsBoolean()
  isEmployeeSell?: boolean;

  // The staff member (OBM User id) this Employee Sell is rung up for —
  // required when isEmployeeSell is true, ignored otherwise.
  @IsOptional()
  @IsString()
  employeeUserId?: string;

  @IsOptional()
  @IsString()
  preorderReason?: string;

  @IsOptional()
  @IsDateString()
  preorderNotifyAt?: string;
}
