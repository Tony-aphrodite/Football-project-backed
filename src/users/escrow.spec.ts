import { PagarmeService } from '../payments/pagarme.service';
import { UsersService } from './users.service';

describe('Pagar.me balance and payables', () => {
  const svc = new PagarmeService({ get: () => undefined } as never);
  const answer = (body: unknown) => { (svc as any).request = async () => body; };

  it('reads the balance in the format Pagar.me sends', async () => {
    answer({ available_amount: 5496, waiting_funds_amount: 3592, transferred_amount: 0 });
    await expect(svc.getRecipientBalance('re_s')).resolves.toEqual({ available: 5496, waitingFunds: 3592 });
  });

  it('counts only what a charge already made available to that recipient, net of fees', async () => {
    answer({ data: [
      { recipient_id: 're_s', amount: 5580, fee: 84, status: 'paid', type: 'credit' },
      { recipient_id: 're_arena', amount: 2113, fee: 0, status: 'paid', type: 'credit' },
      { recipient_id: 're_s', amount: 3720, fee: 128, status: 'waiting_funds', type: 'credit' },
    ] });
    await expect(svc.availableFromCharge('ch_1', 're_s')).resolves.toBe(5496);
  });

  it('finds nothing of a charge made with the other keys', async () => {
    (svc as any).request = async () => { throw Object.assign(new Error('Pagar.me API error 404'), { status: 404 }); };
    await expect(svc.availableFromCharge('ch_sandbox', 're_s')).resolves.toBe(0);
  });

  it('does not guess when Pagar.me fails', async () => {
    (svc as any).request = async () => { throw Object.assign(new Error('Pagar.me API error 500'), { status: 500 }); };
    await expect(svc.availableFromCharge('ch_1', 're_s')).rejects.toThrow('500');
  });

  it('takes a refund back', async () => {
    answer({ data: [
      { recipient_id: 're_s', amount: 5580, fee: 84, status: 'paid', type: 'credit' },
      { recipient_id: 're_s', amount: -5496, status: 'paid', type: 'refund' },
    ] });
    await expect(svc.availableFromCharge('ch_1', 're_s')).resolves.toBe(0);
  });
});

describe('escrow on withdrawals', () => {
  // Pagar.me says R$ 100,00 is available; part of it belongs to sales not yet completed.
  const sales = [
    { status: 'COMPLETED', pagarmeChargeId: 'ch_done' },
    { status: 'PAID',      pagarmeChargeId: 'ch_paid' },
    { status: 'CANCELLED', pagarmeChargeId: 'ch_refund_pending', disputeResolution: 'cancel' },
    { status: 'CANCELLED', pagarmeChargeId: 'ch_never_paid' },
  ];
  const availableFrom: Record<string, number> = { ch_done: 4000, ch_paid: 5496, ch_refund_pending: 1000, ch_never_paid: 0 };

  function setup() {
    const db = {
      get: jest.fn().mockResolvedValue({ PK: 'USER#s', SK: 'PROFILE', userId: 's', pagarmeRecipientId: 're_s' }),
      queryAll: jest.fn().mockResolvedValue(sales),
    };
    const pagarme = {
      getRecipientBalance: jest.fn().mockResolvedValue({ available: 10000, waitingFunds: 3592 }),
      availableFromCharge: jest.fn(async (chargeId: string) => availableFrom[chargeId]),
      getRecipientStatus: jest.fn().mockResolvedValue({ status: 'active' }),
      createWithdrawal: jest.fn().mockResolvedValue({ id: 'tran_1', status: 'pending', amount: 1 }),
    };
    const none = {} as never;
    return { users: new UsersService(db as never, none, none), pagarme };
  }

  it('shows the money of unfinished sales as "A receber", not available', async () => {
    const { users, pagarme } = setup();
    const balance = await users.getFinanceiroBalance('s', pagarme as never);
    expect(balance).toMatchObject({ available: 10000 - 5496 - 1000, waitingFunds: 3592 + 5496 + 1000 });
    const asked = pagarme.availableFromCharge.mock.calls.map((c) => c[0]);
    expect(asked).toEqual(['ch_paid', 'ch_refund_pending']);
  });

  it('refuses a withdrawal above what completed sales released', async () => {
    const { users, pagarme } = setup();
    await expect(users.requestWithdrawal('s', 3505, pagarme as never)).rejects.toThrow('7 dias após a entrega');
    expect(pagarme.createWithdrawal).not.toHaveBeenCalled();
  });

  it('lets the released money out, less room for the fee', async () => {
    const { users, pagarme } = setup();
    await users.requestWithdrawal('s', 3504 - 367, pagarme as never);
    expect(pagarme.createWithdrawal).toHaveBeenCalledWith('re_s', 3137);
  });

  it('tells the seller the most they can withdraw once the fee is counted', async () => {
    const { users, pagarme } = setup();
    const refusal = users.requestWithdrawal('s', 3504, pagarme as never);
    await expect(refusal).rejects.toThrow(/máximo para saque agora é R\$\s31,37/);
    await expect(refusal).rejects.not.toThrow('7 dias');
    expect(pagarme.createWithdrawal).not.toHaveBeenCalled();
  });

  it('refuses any withdrawal when the balance does not cover the fee', async () => {
    const { users, pagarme } = setup();
    pagarme.getRecipientBalance.mockResolvedValue({ available: 5496 + 1000 + 300, waitingFunds: 0 });
    await expect(users.requestWithdrawal('s', 100, pagarme as never)).rejects.toThrow('Saldo insuficiente');
  });

  it('holds a card sale too, whose charge is kept under another name', async () => {
    const { users, pagarme } = setup();
    sales.push({ status: 'SHIPPED', cardChargeId: 'ch_card' } as never);
    availableFrom.ch_card = 2000;
    try {
      const balance = await users.getFinanceiroBalance('s', pagarme as never);
      expect(balance.available).toBe(10000 - 5496 - 1000 - 2000);
    } finally {
      sales.pop();
    }
  });

  it('explains a withdrawal Pagar.me refuses instead of failing with a server error', async () => {
    const { users, pagarme } = setup();
    pagarme.createWithdrawal.mockRejectedValue(Object.assign(new Error('Pagar.me API error 412'), {
      status: 412, body: JSON.stringify({ message: 'Saldo insuficiente.' }),
    }));
    await expect(users.requestWithdrawal('s', 3137, pagarme as never))
      .rejects.toMatchObject({ status: 400, message: 'A Pagar.me recusou o saque: Saldo insuficiente.' });
  });
});
