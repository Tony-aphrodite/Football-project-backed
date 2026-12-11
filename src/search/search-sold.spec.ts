import { AlgoliaService } from './algolia.service';

// The index still calls every jersey ACTIVE; the database knows which were sold.
function serviceWith(dbStatus: Record<string, string>, failDb = false) {
  const db = {
    batchGet: jest.fn(async (keys: { PK: string }[]) => {
      if (failDb) throw new Error('db down');
      return keys
        .map((k) => k.PK.replace('LISTING#', ''))
        .filter((id) => dbStatus[id])
        .map((id) => ({ listingId: id, status: dbStatus[id] }));
    }),
  };
  const svc = new AlgoliaService({ get: () => undefined } as never, db as never);
  const hits = Object.keys(dbStatus).concat('gone').map((id) => ({ listingId: id, status: 'ACTIVE' }));
  (svc as any).client = { searchSingleIndex: async () => ({ hits, nbHits: hits.length, page: 0, nbPages: 1 }) };
  return svc;
}

describe('search results', () => {
  it('leave out jerseys sold, removed or deleted since they were indexed', async () => {
    const svc = serviceWith({ a: 'ACTIVE', b: 'SOLD', c: 'REMOVED' });
    const result = await svc.search('teste');
    expect(result.hits.map((h) => h.listingId)).toEqual(['a']);
    expect(result.nbHits).toBe(1);
  });

  it('still answer when the database check fails', async () => {
    const svc = serviceWith({ a: 'ACTIVE', b: 'SOLD' }, true);
    const result = await svc.search('teste');
    expect(result.hits).toHaveLength(3);
  });
});
