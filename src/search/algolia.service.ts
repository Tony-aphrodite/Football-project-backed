import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { algoliasearch, type Algoliasearch } from 'algoliasearch';
import type { AppConfig } from '../config/configuration';
import { DynamoDbService } from '../dynamodb/dynamodb.service';
import { Keys } from '../dynamodb/keys';
import { type ListingRecord, toListingPublic, type ListingPublic } from '../listings/entities/listing.entity';

export interface ListingIndexRecord {
  objectID: string;       // listingId
  listingId: string;
  sellerId: string;
  sellerName: string;
  kind: string;
  teamName: string;
  continent: string;
  country: string;
  season?: string;
  supplier: string;
  model: string;
  garmentType: string;
  size: string;
  condition: string;
  gender: string;
  priceCents: number;
  description?: string;
  photoKeys: string[];
  isMpc: boolean;
  status: string;
  createdAt: string;
  createdAtTimestamp: number; // unix seconds for range sort
}

@Injectable()
export class AlgoliaService implements OnModuleInit {
  private readonly logger = new Logger(AlgoliaService.name);
  private client: Algoliasearch | null = null;
  private indexName: string = 'listings';

  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    private readonly db: DynamoDbService,
  ) {}

  onModuleInit() {
    const appId  = this.config.get('algolia.appId',       { infer: true });
    const apiKey = this.config.get('algolia.adminApiKey', { infer: true });
    this.indexName = this.config.get('algolia.indexName', { infer: true });

    if (!appId || !apiKey) {
      this.logger.warn(
        'Algolia credentials not configured — search indexing disabled',
      );
      return;
    }

    this.client = algoliasearch(appId, apiKey);
    this.logger.log(`Algolia connected (app=${appId}, index=${this.indexName})`);
  }

  private get isEnabled(): boolean {
    return this.client !== null;
  }

  /** Index or update a listing. Called on create + photo add + price change. */
  async upsert(record: ListingIndexRecord): Promise<void> {
    if (!this.isEnabled) return;
    try {
      await this.client!.saveObject({ indexName: this.indexName, body: record });
    } catch (err) {
      this.logger.error(`Algolia upsert failed for ${record.listingId}:`, err);
    }
  }

  /** Remove a listing from the index (on delete / REMOVED status). */
  async remove(listingId: string): Promise<void> {
    if (!this.isEnabled) return;
    try {
      await this.client!.deleteObject({ indexName: this.indexName, objectID: listingId });
    } catch (err) {
      this.logger.error(`Algolia delete failed for ${listingId}:`, err);
    }
  }

  /**
   * Search listings. Returns a minimal result shape the controller can forward.
   * The mobile can also call Algolia directly using the search-only API key.
   */
  async search(
    query: string,
    filters?: string,
    page = 0,
    hitsPerPage = 40,
  ): Promise<{ hits: ListingIndexRecord[]; nbHits: number; page: number; nbPages: number }> {
    if (!this.isEnabled) {
      return { hits: [], nbHits: 0, page: 0, nbPages: 0 };
    }
    try {
      const result = await this.client!.searchSingleIndex<ListingIndexRecord>({
        indexName: this.indexName,
        searchParams: {
          query,
          filters: filters || undefined,
          page,
          hitsPerPage,
          attributesToRetrieve: [
            'listingId', 'sellerId', 'sellerName', 'kind', 'teamName',
            'continent', 'country', 'season', 'supplier', 'model',
            'garmentType', 'size', 'condition', 'gender', 'priceCents',
            'description', 'photoKeys', 'isMpc', 'status', 'createdAt',
          ],
        },
      });
      const hits = await this.onlyForSale(result.hits);
      return {
        hits,
        nbHits: Math.max(0, (result.nbHits ?? 0) - (result.hits.length - hits.length)),
        page: result.page ?? 0,
        nbPages: result.nbPages ?? 0,
      };
    } catch (err) {
      this.logger.error('Algolia search failed:', err);
      return { hits: [], nbHits: 0, page: 0, nbPages: 0 };
    }
  }

  /**
   * The index is not told when a jersey is bought, so its copy says ACTIVE for
   * sold ones: only hits whose listing is ACTIVE in the database are returned.
   * A sold listing stays indexed, because an unpaid order puts it back on sale.
   */
  private async onlyForSale(hits: ListingIndexRecord[]): Promise<ListingIndexRecord[]> {
    if (hits.length === 0) return hits;
    try {
      const rows = await this.db.batchGet<{ listingId: string; status: string }>(
        hits.map((h) => Keys.listing(h.listingId) as { PK: string; SK: string }),
        { expression: 'listingId, #st', names: { '#st': 'status' } },
      );
      const forSale = new Set(rows.filter((r) => r.status === 'ACTIVE').map((r) => r.listingId));
      return hits.filter((h) => forSale.has(h.listingId));
    } catch (err) {
      // Better a stale result than no search at all.
      this.logger.error('Checking search hits against the database failed:', err);
      return hits;
    }
  }

  /** Returns the public search-only API key and app ID for mobile SDK use. */
  getSearchCredentials(): { appId: string; searchApiKey: string; indexName: string } | null {
    const appId        = this.config.get('algolia.appId',        { infer: true });
    const searchApiKey = this.config.get('algolia.searchApiKey', { infer: true });
    if (!appId || !searchApiKey) return null;
    return { appId, searchApiKey, indexName: this.indexName };
  }

  /** DB fallback — case-insensitive text search when Algolia is not configured. */
  async searchDb(q: string, limit = 40): Promise<ListingPublic[]> {
    const term = q.toLowerCase();
    // entityType matters: this is a single-table design, so filtering on
    // status alone also matches users, orders and every other ACTIVE row.
    const records = await this.db.scanAll<ListingRecord>({
      FilterExpression: '#status = :active AND entityType = :type',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':active': 'ACTIVE', ':type': 'Listing' },
    });
    return records
      .filter((r) =>
        r.status === 'ACTIVE' && r.entityType === 'Listing' && (
          r.teamName?.toLowerCase().includes(term) ||
          r.supplier?.toLowerCase().includes(term) ||
          r.description?.toLowerCase().includes(term) ||
          r.country?.toLowerCase().includes(term)
        ),
      )
      .slice(0, limit)
      .map(toListingPublic);
  }

  /** Re-index all ACTIVE listings into Algolia. Call once after setting credentials. */
  async reindexAll(): Promise<number> {
    if (!this.isEnabled) return 0;
    // entityType matters: this is a single-table design, so filtering on
    // status alone also matches users, orders and every other ACTIVE row.
    const records = await this.db.scanAll<ListingRecord>({
      FilterExpression: '#status = :active AND entityType = :type',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':active': 'ACTIVE', ':type': 'Listing' },
    });
    const active = records.filter((r) => r.status === 'ACTIVE' && r.entityType === 'Listing');
    // Wipe first so the index ends up mirroring the DB exactly — otherwise
    // rows deleted or wrongly indexed in the past linger forever.
    try {
      await this.client!.clearObjects({ indexName: this.indexName });
    } catch (err) {
      this.logger.error('Algolia clear before reindex failed:', err);
    }
    await Promise.all(active.map((r) => this.upsert({
      objectID:           r.listingId,
      listingId:          r.listingId,
      sellerId:           r.sellerId,
      sellerName:         r.sellerName,
      kind:               r.kind,
      teamName:           r.teamName,
      continent:          r.continent,
      country:            r.country,
      season:             r.season,
      supplier:           r.supplier,
      model:              r.model,
      garmentType:        r.garmentType,
      size:               r.size,
      condition:          r.condition,
      gender:             r.gender,
      priceCents:         r.priceCents,
      description:        r.description,
      photoKeys:          r.photoKeys,
      isMpc:              r.isMpc,
      status:             r.status,
      createdAt:          r.createdAt,
      createdAtTimestamp: Math.floor(new Date(r.createdAt).getTime() / 1000),
    })));
    return active.length;
  }
}
