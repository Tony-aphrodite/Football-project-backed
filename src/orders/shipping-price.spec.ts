import { OrdersService } from './orders.service';
import { ShippingService } from '../shipping/shipping.service';

describe('shipping quote', () => {
  afterEach(() => jest.restoreAllMocks());

  it('offers Correios services only', async () => {
    const quote = (id: number, name: string, company: string, price: string) =>
      ({ id, name, price, delivery_time: 5, company: { id, name: company } });
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => [
        quote(1, 'PAC', 'Correios', '20.00'),
        quote(2, 'SEDEX', 'Correios', '35.00'),
        quote(3, '.Package', 'Jadlog', '15.00'),
        quote(31, 'Express', 'Loggi', '18.00'),
      ],
    } as Response);
    const config = { get: (key: string) => (key === 'melhorEnvio.token' ? 't' : true) };
    const options = await new ShippingService(config as never).estimate('01310100', '20040002');
    expect(options.map((o) => `${o.company} ${o.service}`)).toEqual(['Correios PAC', 'Correios SEDEX']);
  });
});

describe('order shipping price', () => {
  const rows: Record<string, object> = {
    'USER#b1':    { displayName: 'Buyer', cpf: '12345678909' },
    'LISTING#l1': { listingId: 'l1', sellerId: 's1', status: 'ACTIVE', priceCents: 10000 },
    'USER#s1':    { displayName: 'Seller', pagarmeRecipientId: 're_1', status: 'ACTIVE', sellerCep: '01310100' },
  };
  const address = {
    buyerCep: '20040-002', buyerRua: 'Rua A', buyerNumero: '1',
    buyerBairro: 'Centro', buyerCidade: 'Rio de Janeiro', buyerEstado: 'RJ',
  };

  // Everything up to the shipping check; the quote is what the app was shown.
  function create(order: { shippingServiceId?: number; shippingCents?: number }) {
    const db = { get: jest.fn(async (pk: string) => rows[pk]), query: jest.fn().mockResolvedValue([]) };
    const none = {} as never;
    const svc = new OrdersService(db as never, none, none, none, none);
    jest.spyOn(svc, 'estimateShipping').mockResolvedValue([
      { id: 1, service: 'PAC', company: 'Correios', priceCents: 2600, days: 6 },
    ]);
    return svc.create('b1', { listingId: 'l1', deliveryMethod: 'CORREIOS', ...address, ...order });
  }

  it('refuses a shipping price below the quote', async () => {
    await expect(create({ shippingServiceId: 1, shippingCents: 0 })).rejects.toThrow('O frete mudou');
  });

  it('refuses a service the quote does not offer', async () => {
    await expect(create({ shippingServiceId: 3, shippingCents: 1950 })).rejects.toThrow('O frete mudou');
  });
});
