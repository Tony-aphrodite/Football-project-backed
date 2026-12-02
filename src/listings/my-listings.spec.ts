import { ListingsService } from './listings.service';

// The seller's listings, as rows of the single table.
function serviceWith(listings: Array<{ listingId: string; status: string }>) {
  const byId = new Map(listings.map((l) => [`LISTING#${l.listingId}`, { ...l, sellerId: 's1' }]));
  const db = {
    query: jest.fn().mockResolvedValue(listings.map((l) => ({ listingId: l.listingId }))),
    get: jest.fn(async (pk: string) => byId.get(pk)),
    update: jest.fn().mockResolvedValue(undefined),
  };
  const algolia = { remove: jest.fn() };
  return { svc: new ListingsService(db as never, algolia as never), db };
}

describe('Minhas camisas', () => {
  it('lists only the jerseys still for sale', async () => {
    const { svc } = serviceWith([
      { listingId: 'a', status: 'ACTIVE' },
      { listingId: 'b', status: 'SOLD' },
      { listingId: 'c', status: 'REMOVED' },
    ]);
    const mine = await svc.listMine('s1');
    expect(mine.map((l) => l.listingId)).toEqual(['a']);
  });

  it('refuses to remove a sold jersey', async () => {
    const { svc, db } = serviceWith([{ listingId: 'b', status: 'SOLD' }]);
    await expect(svc.remove('s1', 'b')).rejects.toThrow('Cannot remove a sold listing');
    expect(db.update).not.toHaveBeenCalled();
  });

  it('still removes a jersey for sale', async () => {
    const { svc, db } = serviceWith([{ listingId: 'a', status: 'ACTIVE' }]);
    await svc.remove('s1', 'a');
    expect(db.update.mock.calls[0][0].ExpressionAttributeValues[':removed']).toBe('REMOVED');
  });
});
