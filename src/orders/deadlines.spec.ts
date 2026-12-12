import { OrdersService } from './orders.service';
import { PaymentsService } from '../payments/payments.service';

const DAY = 24 * 3_600_000;
const people: Record<string, { expoPushToken: string; email: string }> = {
  seller: { expoPushToken: 'push-seller', email: 'seller@example.com' },
  buyer:  { expoPushToken: 'push-buyer',  email: 'buyer@example.com' },
};

function service(orders: object[], trackingStatus: Record<string, { status?: string }> = {}) {
  const db = {
    scanAll: jest.fn().mockResolvedValue(orders),
    update:  jest.fn().mockResolvedValue(undefined),
    get:     jest.fn(async () => orders[0]),
  };
  const notifications = { send: jest.fn() };
  const email = { send: jest.fn() };
  const users = { findById: jest.fn(async (id: string) => people[id]) };
  const shipping = { trackingStatus: jest.fn().mockResolvedValue(trackingStatus) };
  const svc = new OrdersService(db as never, shipping as never, notifications as never, users as never, email as never);
  const pushedTo = (token: string) => notifications.send.mock.calls.filter((c) => c[0] === token).map((c) => c[1]);
  return { svc, db, notifications, email, pushedTo };
}

const order = (over: object) => ({
  orderId: '01TESTORDER0000000000ABCD1', sellerId: 'seller', buyerId: 'buyer', teamName: 'Teste Galo',
  priceCents: 4000, deliveryMethod: 'CORREIOS', status: 'PAID', ...over,
});

describe('delivery deadlines (14 days, reminders at 7)', () => {
  it('reminds the seller of a jersey not posted a week before the deadline', async () => {
    const { svc, db, pushedTo } = service([order({ escrowReleaseAt: new Date(Date.now() + 6 * DAY).toISOString() })]);
    await svc.flagUndelivered();
    expect(pushedTo('push-seller')).toEqual(['📮 Poste a camisa']);
    expect(db.update.mock.calls[0][0].UpdateExpression).toContain('postReminderSentAt');
  });

  it('does not remind the seller twice', async () => {
    const { svc, pushedTo } = service([order({
      escrowReleaseAt: new Date(Date.now() + 6 * DAY).toISOString(), postReminderSentAt: new Date().toISOString(),
    })]);
    await svc.flagUndelivered();
    expect(pushedTo('push-seller')).toEqual([]);
  });

  it('waits until the reminder day', async () => {
    const { svc, notifications } = service([order({ escrowReleaseAt: new Date(Date.now() + 10 * DAY).toISOString() })]);
    await svc.flagUndelivered();
    expect(notifications.send).not.toHaveBeenCalled();
  });

  it('opens a dispute at the deadline and tells both sides', async () => {
    const { svc, db, pushedTo } = service([order({ escrowReleaseAt: new Date(Date.now() - 1000).toISOString() })]);
    await svc.flagUndelivered();
    const values = db.update.mock.calls[0][0].ExpressionAttributeValues;
    expect(values[':disputed']).toBe('DISPUTED');
    expect(values[':reason']).toBe('O vendedor não postou a camisa em 14 dias após o pagamento.');
    expect(pushedTo('push-seller')).toHaveLength(1);
    expect(pushedTo('push-buyer')).toEqual(['⚠️ Pedido em análise']);
  });
});

describe('delivery registered by the Correios', () => {
  it('tells the seller as well as the buyer', async () => {
    const shipped = order({ status: 'SHIPPED', melhorEnvioOrderId: 'me1' });
    const { svc, pushedTo, email } = service([shipped], { me1: { status: 'delivered' } });
    await svc.syncCarrierStatus();
    expect(pushedTo('push-buyer')).toEqual(['📬 Sua camisa foi entregue!']);
    expect(pushedTo('push-seller')).toEqual(['📬 Camisa entregue!']);
    expect(email.send.mock.calls.map((c) => c[0])).toEqual(['buyer@example.com', 'seller@example.com']);
  });
});

describe('tracking code typed by the seller', () => {
  it('must be the label code when the order has a label', async () => {
    const { svc, db } = service([order({ shippingTrackingCode: 'AE249689705BR' })]);
    await expect(svc.addTracking('seller', 'o1', 'AA123456789BR')).rejects.toThrow('código da etiqueta: AE249689705BR');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('must look like a Correios code', async () => {
    const { svc } = service([order({})]);
    await expect(svc.addTracking('seller', 'o1', 'ABC123')).rejects.toThrow('AA123456789BR');
  });

  it('accepts the label code', async () => {
    const { svc, db } = service([order({ shippingTrackingCode: 'AE249689705BR' })]);
    await svc.addTracking('seller', 'o1', 'ae249689705br');
    expect(db.update.mock.calls[0][0].ExpressionAttributeValues[':tracking']).toBe('AE249689705BR');
  });
});

describe('payment released', () => {
  it('does not tell the seller a card sale can be withdrawn yet', async () => {
    const done = order({ status: 'DELIVERED', paymentMethod: 'CREDIT_CARD', escrowReleaseAt: new Date(Date.now() - 1000).toISOString() });
    const { svc, pushedTo, email } = service([done]);
    await svc.runAutoRelease();
    expect(pushedTo('push-seller')).toEqual(['✅ Venda concluída!']);
    const toSeller = email.send.mock.calls.find((c) => c[0] === 'seller@example.com');
    expect(toSeller[1]).toContain('Venda concluída');
    expect(toSeller[2]).toContain('cerca de 30 dias');
  });

  it('tells the seller a PIX sale can be withdrawn', async () => {
    const done = order({ status: 'DELIVERED', paymentMethod: 'PIX', escrowReleaseAt: new Date(Date.now() - 1000).toISOString() });
    const { svc, pushedTo } = service([done]);
    await svc.runAutoRelease();
    expect(pushedTo('push-seller')).toEqual(['✅ Pagamento liberado!']);
  });
});

describe('payment confirmed', () => {
  it('gives the seller 14 days to post the jersey', async () => {
    const pending = order({ status: 'PENDING_PAYMENT', deliveryMethod: 'ENTREGA_EM_MAOS' });
    const db = { get: jest.fn(async () => pending), update: jest.fn().mockResolvedValue(undefined) };
    const quiet = { send: jest.fn(), findById: jest.fn(async () => null), emitCommissionNfse: jest.fn(), emitMpcNfe: jest.fn() };
    const svc = new PaymentsService(db as never, {} as never, {} as never, quiet as never, {} as never, quiet as never, quiet as never, {} as never, quiet as never);
    await (svc as unknown as { markPaid(id: string): Promise<void> }).markPaid(pending.orderId);
    const deadline = new Date(db.update.mock.calls[0][0].ExpressionAttributeValues[':era']).getTime();
    expect(Math.round((deadline - Date.now()) / DAY)).toBe(14);
  });
});
