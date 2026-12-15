import { publicLabelUrl } from '../../shipping/label-url';

export type DeliveryMethod = 'CORREIOS' | 'ENTREGA_EM_MAOS';
export type PaymentMethod  = 'PIX' | 'CREDIT_CARD';
export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'SHIPPED'
  | 'DELIVERED'
  | 'COMPLETED'
  | 'DISPUTED'
  | 'CANCELLED';

export interface OrderRecord {
  PK: string;          // ORDER#${orderId}
  SK: 'METADATA';
  entityType: 'Order';
  orderId:     string;
  buyerId:     string;
  buyerName:   string;
  sellerId:    string;
  sellerName:  string;
  listingId:   string;
  // Listing snapshot at order time
  teamName:    string;
  supplier:    string;
  season?:     string;
  size:        string;
  condition:   string;
  priceCents:  number;
  photoKeys:   string[];
  deliveryMethod: DeliveryMethod;
  shippingCents:  number;
  totalCents:     number;
  buyerCep?:          string;
  buyerRua?:          string;
  buyerNumero?:       string;
  buyerComplemento?:  string;
  buyerBairro?:       string;
  buyerCidade?:       string;
  buyerEstado?:       string;
  shippingServiceId?: number;
  sellerCep?:         string;
  couponCode?:   string;
  discountPct?:  number;
  discountCents?: number;
  status:        OrderStatus;
  // Payment fields (set when payment is initiated)
  paymentMethod?:   PaymentMethod;
  pagarmeOrderId?:  string;
  pagarmeChargeId?: string;
  pixQrCode?:       string;
  pixQrCodeUrl?:    string;
  pixExpiresAt?:    string;
  // Credit card payment fields
  cardChargeId?:  string;
  cardLast4?:     string;
  installments?:  number;
  escrowReleaseAt?: string;
  disputedAt?:      string;
  disputeReason?:   string;
  disputeOpenedBy?: 'BUYER' | 'SYSTEM';
  correiosTracking?: string;
  deliveredAt?:             string;
  disputeResolvedAt?:       string;
  disputeResolution?:       string;
  ratedByBuyerAt?:          string;   // one rating per side per order
  ratedBySellerAt?:         string;
  melhorEnvioOrderId?:      string;
  shippingLabelUrl?:        string;
  shippingTrackingCode?:    string;
  shippingCarrier?:         string;
  shippingService?:         string;
  shippingActualCostCents?: number;
  shippingSpreadCents?:     number;
  spreadBeneficiary?:       'DEVELOPER' | 'ARENA';
  GSI1PK:      string;   // ORDER_BUYER#${buyerId}
  GSI1SK:      string;   // ${createdAt}#${orderId}
  GSI2PK:      string;   // ORDER_SELLER#${sellerId}
  GSI2SK:      string;   // ${createdAt}#${orderId}
  createdAt:   string;
  updatedAt:   string;
}

export interface OrderPublic {
  orderId:        string;
  buyerId:        string;
  buyerName:      string;
  sellerId:       string;
  sellerName:     string;
  listingId:      string;
  teamName:       string;
  supplier:       string;
  season?:        string;
  size:           string;
  condition:      string;
  priceCents:     number;
  photoKeys:      string[];
  deliveryMethod: DeliveryMethod;
  shippingCents:  number;
  totalCents:     number;
  buyerCep?:          string;
  buyerRua?:          string;
  buyerNumero?:       string;
  buyerComplemento?:  string;
  buyerBairro?:       string;
  buyerCidade?:       string;
  buyerEstado?:       string;
  shippingServiceId?: number;
  sellerCep?:         string;
  couponCode?:    string;
  discountPct?:   number;
  discountCents?: number;
  status:         OrderStatus;
  paymentMethod?:   PaymentMethod;
  pagarmeOrderId?:  string;
  pixQrCode?:       string;
  pixQrCodeUrl?:    string;
  pixExpiresAt?:    string;
  // Credit card payment fields
  cardChargeId?:  string;
  cardLast4?:     string;
  installments?:  number;
  escrowReleaseAt?: string;
  disputedAt?:      string;
  disputeReason?:   string;
  correiosTracking?: string;
  melhorEnvioOrderId?:      string;
  shippingLabelUrl?:        string;
  shippingTrackingCode?:    string;
  shippingCarrier?:         string;
  shippingService?:         string;
  shippingActualCostCents?: number;
  shippingSpreadCents?:     number;
  spreadBeneficiary?:       'DEVELOPER' | 'ARENA';
  ratedByBuyerAt?:          string;
  ratedBySellerAt?:         string;
  createdAt:      string;
  updatedAt:      string;
}

export function toOrderPublic(o: OrderRecord): OrderPublic {
  return {
    orderId: o.orderId, buyerId: o.buyerId, buyerName: o.buyerName,
    sellerId: o.sellerId, sellerName: o.sellerName, listingId: o.listingId,
    teamName: o.teamName, supplier: o.supplier, season: o.season,
    size: o.size, condition: o.condition, priceCents: o.priceCents,
    photoKeys: o.photoKeys, deliveryMethod: o.deliveryMethod,
    shippingCents: o.shippingCents, totalCents: o.totalCents,
    buyerCep: o.buyerCep, shippingServiceId: o.shippingServiceId, sellerCep: o.sellerCep,
    buyerRua: o.buyerRua, buyerNumero: o.buyerNumero, buyerComplemento: o.buyerComplemento,
    buyerBairro: o.buyerBairro, buyerCidade: o.buyerCidade, buyerEstado: o.buyerEstado,
    couponCode: o.couponCode, discountPct: o.discountPct, discountCents: o.discountCents,
    status: o.status,
    paymentMethod:    o.paymentMethod,
    pagarmeOrderId:   o.pagarmeOrderId,
    pixQrCode:        o.pixQrCode,
    pixQrCodeUrl:     o.pixQrCodeUrl,
    pixExpiresAt:     o.pixExpiresAt,
    cardChargeId:     o.cardChargeId,
    cardLast4:        o.cardLast4,
    installments:     o.installments,
    escrowReleaseAt:  o.escrowReleaseAt,
    disputedAt:       o.disputedAt,
    disputeReason:    o.disputeReason,
    correiosTracking: o.correiosTracking,
    melhorEnvioOrderId:       o.melhorEnvioOrderId,
    shippingLabelUrl:         publicLabelUrl(o.shippingLabelUrl),
    shippingTrackingCode:     o.shippingTrackingCode,
    shippingCarrier:          o.shippingCarrier,
    shippingService:          o.shippingService,
    shippingActualCostCents:  o.shippingActualCostCents,
    shippingSpreadCents:      o.shippingSpreadCents,
    spreadBeneficiary:        o.spreadBeneficiary,
    ratedByBuyerAt:           o.ratedByBuyerAt,
    ratedBySellerAt:          o.ratedBySellerAt,
    createdAt: o.createdAt, updatedAt: o.updatedAt,
  };
}
