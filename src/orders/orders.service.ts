import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ulid } from 'ulid';

import { DynamoDbService } from '../dynamodb/dynamodb.service';
import { Keys, Gsi } from '../dynamodb/keys';
import { OrderRecord, OrderPublic, toOrderPublic } from './entities/order.entity';
import type { ListingRecord } from '../listings/entities/listing.entity';
import type { CouponRecord } from '../coupons/entities/coupon.entity';
import type { CreateOrderDto } from './dto/create-order.dto';
import type { ShippingEstimateDto } from './dto/shipping-estimate.dto';
import { ShippingService, type ShippingOption } from '../shipping/shipping.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { EmailService } from '../email/email.service';
import { withCurrentPagarmeIds, type PagarmeIds } from '../payments/pagarme-mode';
import {
  deliveryConfirmedSellerEmail,
  disputeOpenedSellerEmail,
  disputeOpenedBuyerEmail,
  disputeOpenedAdminEmail,
  disputeResolvedEmail,
  orderDeliveredBuyerEmail,
  orderDeliveredSellerEmail,
  deliveryReminderBuyerEmail,
  postReminderSellerEmail,
  orderCompletedBuyerEmail,
  orderShippedBuyerEmail,
  paymentReleasedSellerEmail,
  rateReminderEmail,
  type OrderEmailData,
} from '../email/email.templates';
import { DELIVERY_DEADLINE_DAYS, DELIVERY_REMINDER_DAYS_BEFORE, dayMonthBr } from './deadlines';

/**
 * When the seller gets paid: only after a registered delivery (buyer
 * confirmation or the Correios' "entregue"), plus 7 days for the buyer to
 * report a problem or regret the purchase.
 *
 * Without a registered delivery the money is never released automatically —
 * a package the Correios never delivered was lost or never sent, and paying
 * the seller then would be exactly wrong. Instead reminders go out at 7 days,
 * and at 14 days the order becomes a dispute for Arena to decide.
 */
const DAY_MS = 24 * 3_600_000;
/** New-account wall: purchases in progress allowed before the first completed one. */
const NEW_ACCOUNT_OPEN_ORDERS = 2;
const OPEN_ORDER_STATUSES: string[] = ['PENDING_PAYMENT', 'PAID', 'SHIPPED', 'DELIVERED', 'DISPUTED'];
/** Where Arena is told about things that need a human (disputes). */
const ADMIN_ALERT_EMAIL = process.env.ADMIN_ALERT_EMAIL ?? 'contato@arenadosmantos.app.br';
const RELEASE_AFTER_DELIVERY_MS = 7 * DAY_MS;
const DELIVERY_DEADLINE_MS        = DELIVERY_DEADLINE_DAYS * DAY_MS;        // no posting/delivery by then → dispute
const DELIVERY_REMINDER_BEFORE_MS = DELIVERY_REMINDER_DAYS_BEFORE * DAY_MS; // reminders that long before it
/** Correios tracking codes look like AA123456789BR. */
const CORREIOS_TRACKING = /^[A-Z]{2}\d{9}[A-Z]{2}$/;

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly db:            DynamoDbService,
    private readonly shipping:      ShippingService,
    private readonly notifications: NotificationsService,
    private readonly users:         UsersService,
    private readonly email:         EmailService,
  ) {}

  /** Shape an order record for the email templates. */
  private emailData(order: OrderRecord): OrderEmailData {
    return {
      orderId:    order.orderId,
      teamName:   order.teamName,
      season:     order.season,
      priceCents: order.priceCents,
      totalCents: order.totalCents,
      buyerName:  order.buyerName,
      sellerName: order.sellerName,
      tracking:   order.correiosTracking,
      deliveryMethod: order.deliveryMethod,
      paymentMethod:  order.paymentMethod,
      photoUrl:   order.photoKeys?.[0] && process.env.R2_PUBLIC_URL
        ? `${process.env.R2_PUBLIC_URL.replace(/\/$/, '')}/${order.photoKeys[0]}`
        : undefined,
    };
  }

  /**
   * Anti-fraud wall for new accounts: until a buyer has completed one
   * purchase, they may have at most NEW_ACCOUNT_OPEN_ORDERS purchases in
   * progress. Unpaid orders count — they reserve jerseys too. One completed
   * purchase lifts the limit.
   */
  private async assertWithinNewAccountLimit(buyerId: string): Promise<void> {
    const mine = await this.db.query<OrderRecord>({
      IndexName:                 'GSI1',
      KeyConditionExpression:    'GSI1PK = :pk',
      ExpressionAttributeValues: { ':pk': Gsi.ordersAsBuyer(buyerId).GSI1PK },
    });
    if (mine.some((o) => o.status === 'COMPLETED')) return;
    const open = mine.filter((o) => OPEN_ORDER_STATUSES.includes(o.status)).length;
    if (open >= NEW_ACCOUNT_OPEN_ORDERS) {
      throw new BadRequestException(
        `Contas novas podem ter até ${NEW_ACCOUNT_OPEN_ORDERS} compras em andamento. ` +
        'Assim que uma compra for concluída, você poderá comprar mais.',
      );
    }
  }

  async create(buyerId: string, dto: CreateOrderDto): Promise<OrderPublic> {
    // Fetch buyer
    const buyerKey = Keys.user(buyerId);
    const buyer = await this.db.get<{ displayName: string; cpf?: string }>(buyerKey.PK, buyerKey.SK);
    if (!buyer) throw new NotFoundException('Buyer not found');
    if (!buyer.cpf) throw new BadRequestException('CPF obrigatório para realizar uma compra. Preencha em Dados Pessoais.');

    await this.assertWithinNewAccountLimit(buyerId);

    // Fetch listing
    const listingKey = Keys.listing(dto.listingId);
    const listing = await this.db.get<ListingRecord>(listingKey.PK, listingKey.SK);
    if (!listing) throw new NotFoundException('Listing not found');
    if (listing.status !== 'ACTIVE') throw new BadRequestException('Listing is not available');
    if (buyerId === listing.sellerId) throw new ForbiddenException('Cannot buy your own listing');

    // Fetch seller
    const sellerKey = Keys.user(listing.sellerId);
    const storedSeller = await this.db.get<PagarmeIds & { displayName: string; sellerCep?: string; status?: string }>(sellerKey.PK, sellerKey.SK);
    const seller = storedSeller && withCurrentPagarmeIds(storedSeller);
    // A seller who cannot receive money (no bank details under the current
    // Pagar.me keys, or no longer active) cannot be paid through the split —
    // refuse before any money moves.
    if (!seller?.pagarmeRecipientId || (seller.status && seller.status !== 'ACTIVE')) {
      throw new BadRequestException('Este anúncio não está disponível para compra no momento.');
    }
    const sellerName = seller?.displayName ?? 'Vendedor';
    const sellerCep  = seller?.sellerCep;

    // Em Mãos has no shipping.
    let shippingCents = 0;

    // A Correios order must carry a complete delivery address — without it no
    // label can be bought and the jersey cannot be posted.
    if (dto.deliveryMethod === 'CORREIOS') {
      const cep = (dto.buyerCep ?? '').replace(/\D/g, '');
      const incomplete =
        cep.length !== 8 ||
        !dto.buyerRua?.trim() || !dto.buyerNumero?.trim() ||
        !dto.buyerBairro?.trim() || !dto.buyerCidade?.trim() ||
        (dto.buyerEstado ?? '').trim().length !== 2;
      if (incomplete) {
        throw new BadRequestException(
          'Endereço de entrega incompleto. Atualize o app e preencha rua, número, bairro, cidade e UF.',
        );
      }

      // The label is paid from Arena's Melhor Envio wallet, so the service and
      // its price must be ones our own quote offers, not whatever the request says.
      const offered = await this.estimateShipping({ listingId: dto.listingId, toCep: cep });
      const chosen = offered.find((o) => o.id === dto.shippingServiceId);
      if (!chosen || chosen.priceCents !== dto.shippingCents) {
        throw new BadRequestException('O frete mudou. Calcule o frete novamente e escolha uma opção.');
      }
      shippingCents = chosen.priceCents;
    }

    // Apply coupon discount if provided
    let discountPct   = 0;
    let discountCents = 0;
    let couponCode: string | undefined;

    if (dto.couponCode) {
      const code = dto.couponCode.trim().toUpperCase();
      const ck   = Keys.coupon(code);
      const coupon = await this.db.get<CouponRecord>(ck.PK, ck.SK);

      if (!coupon || !coupon.active) throw new BadRequestException('Cupom inválido ou expirado');
      if (coupon.redemptionCount >= coupon.maxRedemptions) throw new BadRequestException('Cupom esgotado');

      const rk = Keys.couponRedemption(code, buyerId);
      const existing = await this.db.get(rk.PK, rk.SK);
      if (existing) throw new BadRequestException('Você já utilizou este cupom');

      discountPct   = coupon.discountPct;
      discountCents = Math.round(listing.priceCents * (discountPct / 100));
      couponCode    = code;
    }

    const totalCents = listing.priceCents + shippingCents - discountCents;
    const now        = new Date().toISOString();
    const orderId    = ulid();
    const orderKey   = Keys.order(orderId) as { PK: string; SK: 'METADATA' };

    const order: OrderRecord = {
      ...orderKey,
      entityType:     'Order',
      orderId,
      buyerId,
      buyerName:      buyer.displayName,
      sellerId:       listing.sellerId,
      sellerName,
      listingId:      listing.listingId,
      teamName:       listing.teamName,
      supplier:       listing.supplier,
      season:         listing.season,
      size:           listing.size,
      condition:      listing.condition,
      priceCents:     listing.priceCents,
      photoKeys:      listing.photoKeys,
      deliveryMethod: dto.deliveryMethod,
      shippingCents,
      totalCents,
      buyerCep:          dto.buyerCep,
      buyerRua:          dto.buyerRua?.trim(),
      buyerNumero:       dto.buyerNumero?.trim(),
      buyerComplemento:  dto.buyerComplemento?.trim() || undefined,
      buyerBairro:       dto.buyerBairro?.trim(),
      buyerCidade:       dto.buyerCidade?.trim(),
      buyerEstado:       dto.buyerEstado?.trim().toUpperCase(),
      shippingServiceId: dto.shippingServiceId,
      sellerCep,
      couponCode,
      discountPct:    discountPct || undefined,
      discountCents:  discountCents || undefined,
      status:         'PENDING_PAYMENT',
      GSI1PK:         Gsi.ordersAsBuyer(buyerId).GSI1PK,
      GSI1SK:         `${now}#${orderId}`,
      GSI2PK:         Gsi.ordersAsSeller(listing.sellerId).GSI2PK,
      GSI2SK:         `${now}#${orderId}`,
      createdAt:      now,
      updatedAt:      now,
    };

    const sellerKey2 = Keys.user(listing.sellerId);

    await this.db.transactWrite([
      {
        Put: {
          TableName: this.db.tableName,
          Item:      order as unknown as Record<string, unknown>,
          ConditionExpression: 'attribute_not_exists(PK)',
        },
      },
      {
        Update: {
          TableName:                 this.db.tableName,
          Key:                       { PK: listingKey.PK, SK: listingKey.SK },
          UpdateExpression:          'SET #s = :sold, GSI1PK = :gsi1pk, updatedAt = :now',
          ConditionExpression:       '#s = :active',
          ExpressionAttributeNames:  { '#s': 'status' },
          ExpressionAttributeValues: {
            ':sold':   'SOLD',
            ':active': 'ACTIVE',
            ':gsi1pk': Gsi.listingFeed('SOLD').GSI1PK,
            ':now':    now,
          },
        },
      },
      {
        Update: {
          TableName:                 this.db.tableName,
          Key:                       { PK: sellerKey2.PK, SK: sellerKey2.SK },
          UpdateExpression:          'SET listingsActiveCount = listingsActiveCount - :one, updatedAt = :now',
          ConditionExpression:       'listingsActiveCount > :zero',
          ExpressionAttributeValues: { ':one': 1, ':zero': 0, ':now': now },
        },
      },
      // Record coupon redemption if coupon was used
      ...(couponCode ? (() => {
        const ck = Keys.coupon(couponCode);
        const rk = Keys.couponRedemption(couponCode, buyerId);
        return [
          {
            Put: {
              TableName: this.db.tableName,
              Item: { ...rk, entityType: 'CouponRedemption', code: couponCode, userId: buyerId, discountPct, redeemedAt: now },
              ConditionExpression: 'attribute_not_exists(PK)',
            },
          },
          {
            Update: {
              TableName:                 this.db.tableName,
              Key:                       { PK: ck.PK, SK: ck.SK },
              UpdateExpression:          'SET redemptionCount = redemptionCount + :one',
              ConditionExpression:       'redemptionCount < maxRedemptions',
              ExpressionAttributeValues: { ':one': 1 },
            },
          },
        ];
      })() : []),
    ]);

    return toOrderPublic(order);
  }

  async listMine(userId: string): Promise<OrderPublic[]> {
    const [buyerOrders, sellerOrders] = await Promise.all([
      this.db.query<OrderRecord>({
        IndexName:                 'GSI1',
        KeyConditionExpression:    'GSI1PK = :pk',
        ExpressionAttributeValues: { ':pk': Gsi.ordersAsBuyer(userId).GSI1PK },
        ScanIndexForward:          false,
      }),
      this.db.query<OrderRecord>({
        IndexName:                 'GSI2',
        KeyConditionExpression:    'GSI2PK = :pk',
        ExpressionAttributeValues: { ':pk': Gsi.ordersAsSeller(userId).GSI2PK },
        ScanIndexForward:          false,
      }),
    ]);

    // Deduplicate by orderId
    const seen = new Set<string>();
    const combined: OrderRecord[] = [];
    for (const o of [...buyerOrders, ...sellerOrders]) {
      if (!seen.has(o.orderId)) {
        seen.add(o.orderId);
        combined.push(o);
      }
    }

    // Sort by createdAt desc
    combined.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return combined.map((o) => this.forViewer(o, userId));
  }

  /** The printable label is the seller's business; buyers only see the tracking code. */
  private forViewer(order: OrderRecord, userId: string): OrderPublic {
    const pub = toOrderPublic(order);
    return order.sellerId === userId ? pub : { ...pub, shippingLabelUrl: undefined };
  }

  /**
   * Mark as SHIPPED the paid orders whose label Melhor Envio now reports as
   * posted or delivered, and tell the buyer. Runs hourly; the seller can also
   * confirm by hand (addTracking), whichever happens first.
   */
  async syncCarrierStatus(): Promise<void> {
    const open = await this.db.scanAll<OrderRecord>({
      FilterExpression: 'entityType = :o AND #s IN (:paid, :shipped) AND attribute_exists(melhorEnvioOrderId)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':o': 'Order', ':paid': 'PAID', ':shipped': 'SHIPPED' },
    });
    if (open.length === 0) return;

    const statuses = await this.shipping.trackingStatus(open.map((o) => o.melhorEnvioOrderId!));
    for (const order of open) {
      const s = statuses[order.melhorEnvioOrderId!]?.status;
      if (s !== 'posted' && s !== 'delivered') continue;
      try {
        if (order.status === 'PAID') {
          const code = order.shippingTrackingCode ?? statuses[order.melhorEnvioOrderId!]?.tracking;
          if (code) await this.addTracking(order.sellerId, order.orderId, code);
          else await this.markShipped(order.sellerId, order.orderId);
          this.logger.log(`Order ${order.orderId} posted per Melhor Envio — marked SHIPPED`);
        }
        if (s === 'delivered') await this.markDeliveredByCarrier(order.orderId);
      } catch (err) {
        this.logger.warn(`Could not apply carrier status '${s}' to ${order.orderId}`, err);
      }
    }
  }

  /** The Correios registered the delivery: the buyer's 7-day window starts now. */
  private async markDeliveredByCarrier(orderId: string): Promise<void> {
    const k = Keys.order(orderId);
    const now = new Date().toISOString();
    try {
      await this.db.update({
        Key: { PK: k.PK, SK: k.SK },
        UpdateExpression: 'SET #s = :delivered, deliveredAt = :now, escrowReleaseAt = :era, updatedAt = :now',
        ConditionExpression: '#s = :shipped',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':delivered': 'DELIVERED', ':shipped': 'SHIPPED', ':now': now,
          ':era': new Date(Date.now() + RELEASE_AFTER_DELIVERY_MS).toISOString(),
        },
      });
    } catch {
      return; // already delivered, disputed or confirmed by the buyer
    }
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) return;
    const buyer = await this.users.findById(order.buyerId).catch(() => null);
    void this.notifications.send(
      buyer?.expoPushToken,
      '📬 Sua camisa foi entregue!',
      `Confira ${order.teamName}. Você tem 7 dias para relatar qualquer problema.`,
      { orderId, screen: 'OrderDetail' },
    );
    const mail = orderDeliveredBuyerEmail(this.emailData(order));
    void this.email.send(buyer?.email, mail.subject, mail.html);
    // The seller only heard about deliveries the buyer confirmed by hand.
    const seller = await this.users.findById(order.sellerId).catch(() => null);
    const releaseAt = new Date(Date.now() + RELEASE_AFTER_DELIVERY_MS);
    void this.notifications.send(
      seller?.expoPushToken,
      '📬 Camisa entregue!',
      `Os Correios entregaram ${order.teamName}. O pagamento fica disponível em ${dayMonthBr(releaseAt)}, se não houver problemas.`,
      { orderId, screen: 'OrderDetail' },
    );
    const sellerMail = orderDeliveredSellerEmail(this.emailData(order), releaseAt);
    void this.email.send(seller?.email, sellerMail.subject, sellerMail.html);
    this.logger.log(`Order ${orderId} delivered per Melhor Envio — releases in 7 days`);
  }

  async findOne(userId: string, orderId: string): Promise<OrderPublic> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== userId && order.sellerId !== userId) {
      throw new ForbiddenException('Not your order');
    }
    return this.forViewer(order, userId);
  }

  async confirmReceipt(buyerId: string, orderId: string): Promise<void> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== buyerId) throw new ForbiddenException('Not your order');
    if (order.status !== 'SHIPPED' && order.status !== 'PAID') {
      throw new BadRequestException('Order cannot be confirmed in its current status');
    }

    const now = new Date().toISOString();
    await this.db.update({
      Key:                       { PK: k.PK, SK: k.SK },
      UpdateExpression:          'SET #s = :delivered, deliveredAt = :now, escrowReleaseAt = :era, updatedAt = :now',
      ExpressionAttributeNames:  { '#s': 'status' },
      ExpressionAttributeValues: {
        ':delivered': 'DELIVERED',
        ':now':       now,
        ':era':       new Date(Date.now() + RELEASE_AFTER_DELIVERY_MS).toISOString(),
      },
    });

    // Notify seller that buyer confirmed
    const seller = await this.users.findById(order.sellerId).catch(() => null);
    void this.notifications.send(
      seller?.expoPushToken,
      '✅ Recebimento confirmado!',
      `${order.buyerName} confirmou o recebimento de ${order.teamName}. O pagamento é liberado em 7 dias.`,
      { orderId: order.orderId, screen: 'OrderDetail' },
    );
    const confirmedMail = deliveryConfirmedSellerEmail(this.emailData(order));
    void this.email.send(seller?.email, confirmedMail.subject, confirmedMail.html);

    // Both sides can rate once delivery is confirmed — without a nudge here
    // almost nobody returns to the app to do it.
    const buyerForRating = await this.users.findById(order.buyerId).catch(() => null);
    const rateSeller = rateReminderEmail(this.emailData(order), order.sellerName);
    void this.email.send(buyerForRating?.email, rateSeller.subject, rateSeller.html);
    const rateBuyer = rateReminderEmail(this.emailData(order), order.buyerName);
    void this.email.send(seller?.email, rateBuyer.subject, rateBuyer.html);
  }

  /**
   * Seller confirms the package is with the Correios. Uses the label's tracking
   * code when there is one — Melhor Envio sometimes has none yet, and the sale
   * must not be stuck because of that.
   */
  async markShipped(sellerId: string, orderId: string): Promise<OrderPublic> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.sellerId !== sellerId) throw new ForbiddenException('Not your order');
    if (order.shippingTrackingCode) return this.addTracking(sellerId, orderId, order.shippingTrackingCode);
    if (order.status !== 'PAID') throw new BadRequestException('Order is not awaiting shipment');

    const now = new Date().toISOString();
    await this.db.update({
      Key: { PK: k.PK, SK: k.SK },
      UpdateExpression: 'SET #s = :shipped, escrowReleaseAt = :era, updatedAt = :now',
      ConditionExpression: '#s = :paid',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':shipped': 'SHIPPED',
        ':paid':    'PAID',
        ':era':     new Date(Date.now() + DELIVERY_DEADLINE_MS).toISOString(),
        ':now':     now,
      },
    });

    const buyer = await this.users.findById(order.buyerId).catch(() => null);
    void this.notifications.send(
      buyer?.expoPushToken,
      '📦 Seu pedido foi enviado!',
      `${order.teamName} está a caminho.`,
      { orderId: order.orderId, screen: 'OrderDetail' },
    );
    const shippedMail = orderShippedBuyerEmail(this.emailData(order));
    void this.email.send(buyer?.email, shippedMail.subject, shippedMail.html);

    return toOrderPublic({ ...order, status: 'SHIPPED', updatedAt: now });
  }

  async addTracking(sellerId: string, orderId: string, correiosTracking: string): Promise<OrderPublic> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.sellerId !== sellerId) throw new ForbiddenException('Not your order');
    if (order.status !== 'PAID' && order.status !== 'SHIPPED') {
      throw new BadRequestException('Tracking can only be added when order is PAID or SHIPPED');
    }
    // The buyer is told this code, so it has to be the label's own or at least
    // a real Correios one, not whatever was typed.
    const code = correiosTracking.trim().toUpperCase();
    if (order.shippingTrackingCode && code !== order.shippingTrackingCode.toUpperCase()) {
      throw new BadRequestException(
        `Este pedido já tem o código da etiqueta: ${order.shippingTrackingCode}. Basta postar o pacote — o status atualiza sozinho.`,
      );
    }
    if (!CORREIOS_TRACKING.test(code)) {
      throw new BadRequestException('Código de rastreio inválido. O formato dos Correios é AA123456789BR.');
    }

    const now = new Date().toISOString();
    // Not a release date: the deadline for a delivery to be registered, after
    // which the order goes to Arena as a dispute (see flagUndelivered).
    const escrowReleaseAt = new Date(Date.now() + DELIVERY_DEADLINE_MS).toISOString();
    await this.db.update({
      Key:                       { PK: k.PK, SK: k.SK },
      UpdateExpression:          'SET correiosTracking = :tracking, #s = :shipped, escrowReleaseAt = :era, updatedAt = :now',
      ExpressionAttributeNames:  { '#s': 'status' },
      ExpressionAttributeValues: {
        ':tracking': correiosTracking.toUpperCase(),
        ':shipped':  'SHIPPED',
        ':era':      escrowReleaseAt,
        ':now':      now,
      },
    });

    const updated = toOrderPublic({ ...order, correiosTracking: correiosTracking.toUpperCase(), status: 'SHIPPED', updatedAt: now });

    // Notify buyer
    const buyer = await this.users.findById(order.buyerId).catch(() => null);
    void this.notifications.send(
      buyer?.expoPushToken,
      '📦 Seu pedido foi enviado!',
      `${order.teamName} está a caminho. Rastreio: ${correiosTracking.toUpperCase()}`,
      { orderId: order.orderId, screen: 'OrderDetail' },
    );
    const shippedMail = orderShippedBuyerEmail({
      ...this.emailData(order),
      tracking: correiosTracking.toUpperCase(),
    });
    void this.email.send(buyer?.email, shippedMail.subject, shippedMail.html);

    return updated;
  }

  async disputeOrder(buyerId: string, orderId: string, reason: string): Promise<void> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.buyerId !== buyerId) throw new ForbiddenException('Not your order');
    if (!['PAID', 'SHIPPED', 'DELIVERED'].includes(order.status)) {
      throw new BadRequestException('Não é possível abrir uma disputa neste pedido.');
    }
    // The window is the 7 days after delivery; once the money is due to the
    // seller, it is too late.
    if (order.status === 'DELIVERED' && order.escrowReleaseAt && new Date(order.escrowReleaseAt) <= new Date()) {
      throw new BadRequestException('O prazo de 7 dias após a entrega para relatar um problema terminou.');
    }

    await this.openDispute(order, reason);
  }

  /** Put an order on hold for Arena and tell buyer, seller and Arena. */
  private async openDispute(order: OrderRecord, reason: string, openedBySystem = false): Promise<void> {
    const orderId = order.orderId;
    const k = Keys.order(orderId);
    const now = new Date().toISOString();
    await this.db.update({
      Key:                       { PK: k.PK, SK: k.SK },
      UpdateExpression:          'SET #s = :disputed, disputedAt = :now, disputeReason = :reason, disputeOpenedBy = :by, escrowReleaseAt = :far, updatedAt = :now',
      ExpressionAttributeNames:  { '#s': 'status' },
      ExpressionAttributeValues: {
        ':disputed': 'DISPUTED',
        ':now':      now,
        ':reason':   reason,
        ':by':       openedBySystem ? 'SYSTEM' : 'BUYER',
        ':far':      '2099-12-31T23:59:59.000Z',
      },
    });

    const seller = await this.users.findById(order.sellerId).catch(() => null);
    void this.notifications.send(
      seller?.expoPushToken,
      '⚠️ Problema reportado no pedido',
      `O comprador abriu uma disputa no pedido #${orderId.slice(-8).toUpperCase()}. Nossa equipe entrará em contato.`,
      { orderId, screen: 'OrderDetail' },
    );
    const disputeMail = disputeOpenedSellerEmail(this.emailData(order), reason, openedBySystem);
    void this.email.send(seller?.email, disputeMail.subject, disputeMail.html);

    // The buyer gets a receipt with what to send, and Arena gets the alert —
    // before, only the seller was told anything.
    const buyer = await this.users.findById(order.buyerId).catch(() => null);
    if (openedBySystem) {
      void this.notifications.send(
        buyer?.expoPushToken,
        '⚠️ Pedido em análise',
        `A entrega do pedido #${orderId.slice(-8).toUpperCase()} não foi registrada no prazo. O pagamento ao vendedor está retido e vamos analisar o caso.`,
        { orderId, screen: 'OrderDetail' },
      );
    }
    const buyerMail = disputeOpenedBuyerEmail(this.emailData(order), reason, openedBySystem);
    void this.email.send(buyer?.email, buyerMail.subject, buyerMail.html);
    const adminMail = disputeOpenedAdminEmail(this.emailData(order), reason, buyer?.email, seller?.email);
    void this.email.send(ADMIN_ALERT_EMAIL, adminMail.subject, adminMail.html);
  }

  /**
   * Close a dispute. Without this an order stays DISPUTED forever: the escrow
   * never releases and the seller is never paid.
   *
   * 'release' puts the order back on the delivered path so the money goes to
   * the seller; 'cancel' ends the order in the buyer's favour — the refund
   * itself is done in the Pagar.me dashboard, since only a human should decide
   * to give money back.
   */
  async resolveDispute(orderId: string, outcome: 'release' | 'cancel', note?: string): Promise<OrderPublic> {
    const k = Keys.order(orderId);
    const order = await this.db.get<OrderRecord>(k.PK, k.SK);
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== 'DISPUTED') throw new BadRequestException(`Order is ${order.status}, not DISPUTED`);

    const now = new Date().toISOString();
    const status = outcome === 'release' ? 'DELIVERED' : 'CANCELLED';
    await this.db.update({
      Key: { PK: k.PK, SK: k.SK },
      UpdateExpression: 'SET #s = :st, escrowReleaseAt = :now, disputeResolvedAt = :now, disputeResolution = :r, updatedAt = :now',
      ConditionExpression: '#s = :disputed',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':st': status, ':disputed': 'DISPUTED', ':now': now,
        ':r': `${outcome}${note ? `: ${note.slice(0, 200)}` : ''}`,
      },
    });
    this.logger.log(`Dispute on ${orderId} resolved as ${outcome}`);

    const [buyer, seller] = await Promise.all([
      this.users.findById(order.buyerId).catch(() => null),
      this.users.findById(order.sellerId).catch(() => null),
    ]);
    const shortId = order.orderId.slice(-8).toUpperCase();
    const title = outcome === 'release' ? '✅ Disputa resolvida' : '❌ Pedido cancelado';
    const [toBuyer, toSeller] = outcome === 'release'
      ? [`A disputa do pedido #${shortId} foi encerrada e o pagamento foi liberado ao vendedor.`,
         `A disputa do pedido #${shortId} foi encerrada a seu favor. O pagamento será liberado.`]
      : [`O pedido #${shortId} foi cancelado a seu favor. Nossa equipe fará o reembolso.`,
         `O pedido #${shortId} foi cancelado após a análise da disputa. O valor será devolvido ao comprador.`];
    void this.notifications.send(buyer?.expoPushToken, title, toBuyer, { orderId, screen: 'OrderDetail' });
    void this.notifications.send(seller?.expoPushToken, title, toSeller, { orderId, screen: 'OrderDetail' });
    // Both sides were e-mailed when the dispute opened, so both hear how it ended.
    const buyerMail = disputeResolvedEmail(this.emailData(order), outcome, 'buyer');
    void this.email.send(buyer?.email, buyerMail.subject, buyerMail.html);
    const sellerMail = disputeResolvedEmail(this.emailData(order), outcome, 'seller');
    void this.email.send(seller?.email, sellerMail.subject, sellerMail.html);

    return toOrderPublic({ ...order, status, updatedAt: now });
  }

  /**
   * Orders whose delivery was never registered. A week before the deadline the
   * seller of a jersey not yet posted is told to post it, and the buyer of a
   * posted (or hand-delivered) one is asked whether it arrived; at the deadline
   * — 14 days after posting, or after payment when it was never posted or is
   * hand delivery — the order becomes a dispute: lost, never sent or simply
   * unconfirmed, a person has to look at it.
   */
  async flagUndelivered(): Promise<void> {
    const nowMs = Date.now();
    const open = await this.db.scanAll<OrderRecord & { deliveryReminderSentAt?: string; postReminderSentAt?: string }>({
      FilterExpression: 'entityType = :o AND #s IN (:shipped, :paid)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':o': 'Order', ':shipped': 'SHIPPED', ':paid': 'PAID' },
    });

    for (const order of open) {
      if (!order.escrowReleaseAt) continue;
      const deadline = new Date(order.escrowReleaseAt).getTime();
      try {
        if (deadline <= nowMs) {
          await this.openDispute(
            order,
            order.deliveryMethod === 'ENTREGA_EM_MAOS'
              ? `Entrega em mãos não confirmada pelo comprador em ${DELIVERY_DEADLINE_DAYS} dias.`
              : order.status === 'PAID'
                ? `O vendedor não postou a camisa em ${DELIVERY_DEADLINE_DAYS} dias após o pagamento.`
                : `Entrega não registrada pelos Correios nem confirmada pelo comprador em ${DELIVERY_DEADLINE_DAYS} dias após a postagem.`,
            true,
          );
          this.logger.warn(`Order ${order.orderId} undelivered after ${DELIVERY_DEADLINE_DAYS} days — opened a dispute`);
        } else if (
          deadline - nowMs <= DELIVERY_REMINDER_BEFORE_MS && !order.postReminderSentAt &&
          order.status === 'PAID' && order.deliveryMethod === 'CORREIOS'
        ) {
          const k = Keys.order(order.orderId);
          await this.db.update({
            Key: { PK: k.PK, SK: k.SK },
            UpdateExpression: 'SET postReminderSentAt = :now',
            ExpressionAttributeValues: { ':now': new Date().toISOString() },
          });
          const seller = await this.users.findById(order.sellerId).catch(() => null);
          const by = dayMonthBr(new Date(deadline));
          void this.notifications.send(
            seller?.expoPushToken,
            '📮 Poste a camisa',
            `${order.teamName}: poste até ${by}, senão o pedido vai para análise e o valor pode voltar ao comprador.`,
            { orderId: order.orderId, screen: 'OrderDetail' },
          );
          const mail = postReminderSellerEmail(this.emailData(order), new Date(deadline));
          void this.email.send(seller?.email, mail.subject, mail.html);
        } else if (
          deadline - nowMs <= DELIVERY_REMINDER_BEFORE_MS && !order.deliveryReminderSentAt &&
          (order.status === 'SHIPPED' || order.deliveryMethod === 'ENTREGA_EM_MAOS')
        ) {
          const k = Keys.order(order.orderId);
          await this.db.update({
            Key: { PK: k.PK, SK: k.SK },
            UpdateExpression: 'SET deliveryReminderSentAt = :now',
            ExpressionAttributeValues: { ':now': new Date().toISOString() },
          });
          const buyer = await this.users.findById(order.buyerId).catch(() => null);
          void this.notifications.send(
            buyer?.expoPushToken,
            '📦 Sua camisa já chegou?',
            `Confirme o recebimento de ${order.teamName} no app — ou relate um problema se ela não chegou.`,
            { orderId: order.orderId, screen: 'OrderDetail' },
          );
          const mail = deliveryReminderBuyerEmail(this.emailData(order));
          void this.email.send(buyer?.email, mail.subject, mail.html);
        }
      } catch (err) {
        this.logger.error(`Undelivered check failed for ${order.orderId}`, err);
      }
    }
  }

  async runAutoRelease(): Promise<void> {
    const now = new Date().toISOString();
    let released = 0;

    // scanAll + entityType: a single scan page silently misses orders once the
    // table grows. A Correios order that was never posted is never released —
    // the seller has not shipped anything; hand delivery keeps a fallback.
    // Only a registered delivery releases money (see DELIVERY_DEADLINE_MS).
    const candidates = await this.db.scanAll<OrderRecord>({
      FilterExpression:          'entityType = :o AND #s = :delivered AND escrowReleaseAt <= :now',
      ExpressionAttributeNames:  { '#s': 'status' },
      ExpressionAttributeValues: { ':o': 'Order', ':delivered': 'DELIVERED', ':now': now },
    });

    for (const order of candidates) {
      try {
        const k = Keys.order(order.orderId);
        await this.db.update({
          Key:                       { PK: k.PK, SK: k.SK },
          UpdateExpression:          'SET #s = :completed, updatedAt = :now',
          ConditionExpression:       '#s = :delivered',
          ExpressionAttributeNames:  { '#s': 'status' },
          ExpressionAttributeValues: {
            ':completed': 'COMPLETED',
            ':delivered': 'DELIVERED',
            ':now':       now,
          },
        });
        released++;

        const [buyer, seller] = await Promise.all([
          this.users.findById(order.buyerId).catch(() => null),
          this.users.findById(order.sellerId).catch(() => null),
        ]);

        void this.notifications.send(
          seller?.expoPushToken,
          order.paymentMethod === 'CREDIT_CARD' ? '✅ Venda concluída!' : '✅ Pagamento liberado!',
          order.paymentMethod === 'CREDIT_CARD'
            ? `Pedido #${order.orderId.slice(-8).toUpperCase()} concluído. Pago no cartão: o valor fica disponível para saque após o prazo da Pagar.me (cerca de 30 dias após o pagamento).`
            : `O valor do pedido #${order.orderId.slice(-8).toUpperCase()} foi liberado para saque.`,
          { orderId: order.orderId, screen: 'OrderDetail' },
        );
        void this.notifications.send(
          buyer?.expoPushToken,
          '✅ Pedido concluído',
          `Seu pedido de ${order.teamName} foi concluído com sucesso.`,
          { orderId: order.orderId, screen: 'OrderDetail' },
        );

        const releasedMail  = paymentReleasedSellerEmail(this.emailData(order));
        void this.email.send(seller?.email, releasedMail.subject, releasedMail.html);
        const completedMail = orderCompletedBuyerEmail(this.emailData(order));
        void this.email.send(buyer?.email, completedMail.subject, completedMail.html);
      } catch (err) {
        this.logger.error(`Auto-release failed for order ${order.orderId}:`, err);
      }
    }

    if (released > 0) this.logger.log(`Auto-released ${released} order(s)`);
  }

  async estimateShipping(dto: ShippingEstimateDto): Promise<ShippingOption[]> {
    // Look up listing to get seller's CEP and package weight
    const listingKey = Keys.listing(dto.listingId);
    const listing = await this.db.get<ListingRecord>(listingKey.PK, listingKey.SK);
    if (!listing) throw new NotFoundException('Listing not found');

    // Look up seller to get their shipping origin CEP
    const sellerKey = Keys.user(listing.sellerId);
    const seller = await this.db.get<{ sellerCep?: string }>(sellerKey.PK, sellerKey.SK);
    const fromCep = seller?.sellerCep ?? '01310100'; // fallback to São Paulo

    const weightGrams = dto.weightGrams ?? listing.weightGrams ?? 300;
    return this.shipping.estimate(fromCep, dto.toCep, weightGrams);
  }
}
