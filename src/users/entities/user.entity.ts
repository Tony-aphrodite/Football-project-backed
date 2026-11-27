/**
 * Server-side representation of a User row in DynamoDB. The shape stored on
 * disk is identical to this interface — we keep the projection lean because
 * single-table layouts encourage flat records.
 *
 * Fields on the DTO returned to the mobile client are a subset of this shape
 * (no PK/SK, no auth provider sub claims). See `users.service.ts` for the
 * `toPublic()` projection.
 */

import { withCurrentPagarmeIds, type PagarmeMode } from '../../payments/pagarme-mode';

export type UserStatus = 'ACTIVE' | 'SUSPENDED' | 'DELETED';

export interface UserRecord {
  PK: string;            // USER#{userId}
  SK: 'PROFILE';
  entityType: 'User';

  userId: string;
  displayName: string;
  avatarKey?: string;      // R2 key of the profile picture, if the user set one

  // Authentication identifiers. Google sign-in joins an e-mail account of the
  // same verified address, so googleSub can sit next to passwordHash.
  googleSub?: string;
  appleSub?: string;
  email?: string;
  passwordHash?: string;

  // Brazilian-specific verification (Etapa 1 hard requirement).
  phoneE164?: string;
  cpf?: string;            // 11 digits, no punctuation

  // LGPD consent record (Play Store policy).
  lgpdConsentAt?: string;
  lgpdConsentVersion?: string;

  // Aggregated rating cache (Etapa 3). Recomputed on each new rating.
  ratingAvgAsSeller?: number;
  ratingCountAsSeller: number;
  ratingAvgAsBuyer?: number;
  ratingCountAsBuyer: number;

  // Seller shipping origin address (for Melhor Envio quoting)
  sellerCep?:     string;
  sellerRua?:     string;
  sellerNumero?:  string;
  sellerComplemento?: string;
  sellerBairro?:  string;
  sellerCidade?:  string;
  sellerEstado?:  string;
  // Pagar.me recipient ID for payment split, and the key mode that created it
  pagarmeRecipientId?: string;
  pagarmeRecipientMode?: PagarmeMode;

  // Soft caps enforced server-side.
  listingsActiveCount: number;   // hard cap of 20
  mpcPurchasesCount: number;     // hard cap of 5

  // Marketing / communications consent collected at registration
  contactPhone?: string;
  marketingConsent?: boolean;

  // Two-factor authentication (TOTP / Google Authenticator)
  totpEnabled?: boolean;
  totpSecret?: string;         // stored only after activation
  totpPendingSecret?: string;  // temporary during setup, removed on activation

  expoPushToken?: string;

  // Personal data (Dados Pessoais) — locked after first save
  birthDate?: string;          // YYYY-MM-DD, 18+ (Terms §5)
  nomeCompleto?: string;
  dadosPessoaisLockedAt?: string;  // ISO timestamp; set when user saves for the first time

  // Post-registration onboarding survey
  surveyCompletedAt?: string;
  surveyProfile?: string;        // colecionador | lojista | ambos
  surveyCollectionSize?: string;
  surveyStoreSize?: string;
  surveyBuyPerMonth?: string;
  surveySellPerMonth?: string;

  // Bank account (Financeiro) — locked after first save
  bankCode?: string;          // e.g. "033"
  bankAgency?: string;        // branch number without digit
  bankAgencyDigit?: string;
  bankAccount?: string;       // account number without digit
  bankAccountDigit?: string;
  bankLockedAt?: string;      // ISO timestamp; set when user saves bank data
  bankChangedAt?: string;     // ISO timestamp of the last bank account change; withdrawals wait 48h after it
  pagarmeCustomerId?: string; // Pagar.me customer that owns the saved card
  pagarmeCustomerMode?: PagarmeMode;
  savedCard?: SavedCard;      // card kept in Pagar.me's vault — never the number or CVV

  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

export interface UserPublic {
  userId: string;
  displayName: string;
  avatarKey?: string;
  email?: string;
  phoneE164?: string;
  cpf?: string;
  sellerCep?:     string;
  sellerRua?:     string;
  sellerNumero?:  string;
  sellerComplemento?: string;
  sellerBairro?:  string;
  sellerCidade?:  string;
  sellerEstado?:  string;
  pagarmeRecipientId?: string;
  lgpdConsentAt?: string;
  surveyCompletedAt?: string;
  nomeCompleto?: string;
  dadosPessoaisLockedAt?: string;
  bankCode?: string;
  bankAgency?: string;
  bankAgencyDigit?: string;
  bankAccount?: string;
  bankAccountDigit?: string;
  bankLockedAt?: string;
  bankChangedAt?: string;
  savedCard?: Omit<SavedCard, 'cardId'>;
  ratingAvgAsSeller?: number;
  ratingCountAsSeller: number;
  ratingAvgAsBuyer?: number;
  ratingCountAsBuyer: number;
  listingsActiveCount: number;
  mpcPurchasesCount: number;
  totpEnabled: boolean;
  // Lets the app ask for the password only where one exists (not Google/Apple accounts).
  hasPassword: boolean;
  birthDate?: string;
  status: UserStatus;
  createdAt: string;
}

export interface SavedCard {
  cardId:   string;
  brand?:   string;
  last4:    string;
  expMonth: number;
  expYear:  number;
}

export function toPublic(record: UserRecord): UserPublic {
  const u = withCurrentPagarmeIds(record);
  return {
    userId: u.userId,
    displayName: u.displayName,
    avatarKey: u.avatarKey,
    email: u.email,
    phoneE164: u.phoneE164,
    cpf: u.cpf,
    sellerCep:     u.sellerCep,
    sellerRua:     u.sellerRua,
    sellerNumero:  u.sellerNumero,
    sellerComplemento: u.sellerComplemento,
    sellerBairro:  u.sellerBairro,
    sellerCidade:  u.sellerCidade,
    sellerEstado:  u.sellerEstado,
    pagarmeRecipientId: u.pagarmeRecipientId,
    lgpdConsentAt:      u.lgpdConsentAt,
    surveyCompletedAt:  u.surveyCompletedAt,
    nomeCompleto:       u.nomeCompleto,
    dadosPessoaisLockedAt: u.dadosPessoaisLockedAt,
    bankCode:          u.bankCode,
    bankAgency:        u.bankAgency,
    bankAgencyDigit:   u.bankAgencyDigit,
    bankAccount:       u.bankAccount,
    bankAccountDigit:  u.bankAccountDigit,
    bankLockedAt:      u.bankLockedAt,
    bankChangedAt:     u.bankChangedAt,
    savedCard: u.savedCard
      ? { brand: u.savedCard.brand, last4: u.savedCard.last4, expMonth: u.savedCard.expMonth, expYear: u.savedCard.expYear }
      : undefined,
    ratingAvgAsSeller: u.ratingAvgAsSeller,
    ratingCountAsSeller: u.ratingCountAsSeller,
    ratingAvgAsBuyer: u.ratingAvgAsBuyer,
    ratingCountAsBuyer: u.ratingCountAsBuyer,
    listingsActiveCount: u.listingsActiveCount,
    mpcPurchasesCount: u.mpcPurchasesCount,
    totpEnabled: u.totpEnabled ?? false,
    hasPassword: !!u.passwordHash,
    birthDate: u.birthDate,
    status: u.status,
    createdAt: u.createdAt,
  };
}
