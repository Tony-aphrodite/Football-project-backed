import { OrdersService } from './orders.service';

const people: Record<string, { expoPushToken: string; email: string }> = {
  seller: { expoPushToken: 'push-seller', email: 'seller@example.com' },
  buyer:  { expoPushToken: 'push-buyer',  email: 'buyer@example.com' },
};

const disputed = {
  orderId: '01TESTORDER0000000000ABCD1', sellerId: 'seller', buyerId: 'buyer', teamName: 'Teste Galo',
  buyerName: 'Comprador', sellerName: 'Vendedor', priceCents: 4000, totalCents: 4500,
  deliveryMethod: 'CORREIOS', paymentMethod: 'PIX', status: 'DISPUTED',
};

function service(order: object) {
  const db = { get: jest.fn(async () => order), update: jest.fn().mockResolvedValue(undefined) };
  const notifications = { send: jest.fn() };
  const email = { send: jest.fn() };
  const users = { findById: jest.fn(async (id: string) => people[id]) };
  const svc = new OrdersService(db as never, {} as never, notifications as never, users as never, email as never);
  const pushedTo = (token: string) => notifications.send.mock.calls.filter((c) => c[0] === token).map((c) => c[2]);
  const mailTo = (address: string) => email.send.mock.calls.find((c) => c[0] === address);
  return { svc, db, pushedTo, mailTo };
}

describe('dispute decided in the admin panel', () => {
  it('"Liberar ao vendedor" puts the order on the way to paying the seller, and tells both sides', async () => {
    const { svc, db, pushedTo, mailTo } = service(disputed);
    await svc.resolveDispute(disputed.orderId, 'release', 'Comprador confirmou o recebimento');
    const values = db.update.mock.calls[0][0].ExpressionAttributeValues;
    expect(values[':st']).toBe('DELIVERED');
    expect(new Date(values[':now']).getTime()).toBeLessThanOrEqual(Date.now());
    expect(values[':r']).toBe('release: Comprador confirmou o recebimento');
    expect(pushedTo('push-buyer')[0]).toContain('liberado ao vendedor');
    expect(pushedTo('push-seller')[0]).toContain('a seu favor');
    expect(mailTo('buyer@example.com')[1]).toContain('Disputa encerrada');
    expect(mailTo('seller@example.com')[1]).toContain('Disputa encerrada');
  });

  it('"Favorável ao comprador" cancels the order and tells the buyer what comes back', async () => {
    const { svc, db, pushedTo, mailTo } = service(disputed);
    await svc.resolveDispute(disputed.orderId, 'cancel');
    expect(db.update.mock.calls[0][0].ExpressionAttributeValues[':st']).toBe('CANCELLED');
    expect(pushedTo('push-buyer')[0]).toContain('reembolso');
    expect(pushedTo('push-seller')[0]).toContain('devolvido ao comprador');
    expect(mailTo('buyer@example.com')[2]).toMatch(/devolver <strong>R\$\s45,00<\/strong>/);
    expect(mailTo('seller@example.com')[2]).toContain('anunciá-la de novo');
  });

  it('leaves alone an order that is no longer in dispute', async () => {
    const { svc, db } = service({ ...disputed, status: 'COMPLETED' });
    await expect(svc.resolveDispute(disputed.orderId, 'cancel')).rejects.toThrow('not DISPUTED');
    expect(db.update).not.toHaveBeenCalled();
  });
});
