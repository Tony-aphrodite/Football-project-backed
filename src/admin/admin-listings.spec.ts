import { AdminService } from './admin.service';

function listing(n: number, status: string) {
  const day = String(1 + (n % 28)).padStart(2, '0');
  return {
    listingId: `L${n}`, sellerId: 'seller', sellerName: 'Vendedor', teamName: `Time ${n}`, season: '2023',
    priceCents: 10000, condition: 'PERFEITA', status, photoKeys: [],
    createdAt: `2026-${n < 50 ? '05' : '09'}-${day}T12:00:00.000Z`,
  };
}

function service(byStatus: Record<string, object[]>, record?: object) {
  const db = {
    queryAll: jest.fn(async (input: { ExpressionAttributeValues: Record<string, string> }) =>
      byStatus[input.ExpressionAttributeValues[':pk'].replace('LISTING_FEED#', '')] ?? []),
    get: jest.fn(async () => record),
  };
  const listings = { remove: jest.fn().mockResolvedValue(undefined) };
  return { svc: new AdminService(db as never, listings as never, {} as never), listings };
}

describe('listings in the admin panel', () => {
  it('shows every listing, not only the newest 50, newest first', async () => {
    const active = Array.from({ length: 70 }, (_, i) => listing(i, 'ACTIVE'));
    const { svc } = service({ ACTIVE: active, SOLD: [listing(80, 'SOLD')], REMOVED: [listing(81, 'REMOVED')] });
    const shown = await svc.listAllListings();
    expect(shown).toHaveLength(72);
    expect(shown.map((l) => l.listingId)).toContain('L3');
    expect(shown[0].createdAt >= shown[shown.length - 1].createdAt).toBe(true);
  });

  it('"Remover" goes through the seller removal, so the count and search follow', async () => {
    const { svc, listings } = service({}, listing(5, 'ACTIVE'));
    await svc.forceRemoveListing('L5');
    expect(listings.remove).toHaveBeenCalledWith('seller', 'L5');
  });

  it('refuses a listing that does not exist', async () => {
    const { svc, listings } = service({}, undefined);
    await expect(svc.forceRemoveListing('nope')).rejects.toThrow('Listing not found');
    expect(listings.remove).not.toHaveBeenCalled();
  });
});
