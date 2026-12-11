import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BatchGetCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type BatchGetCommandOutput,
  type QueryCommandInput,
  type ScanCommandInput,
  type TransactWriteCommandInput,
  type UpdateCommandInput,
} from '@aws-sdk/lib-dynamodb';

import { DYNAMO_DOC_CLIENT } from './tokens';
import type { AppConfig } from '../config/configuration';

/**
 * Thin wrapper around the AWS Document client that injects the table name and
 * exposes only the verbs the application uses. Callers build keys via the
 * helpers in `keys.ts` rather than constructing PK/SK strings inline.
 */
@Injectable()
export class DynamoDbService {
  readonly tableName: string;

  constructor(
    @Inject(DYNAMO_DOC_CLIENT) readonly doc: DynamoDBDocumentClient,
    config: ConfigService<AppConfig, true>,
  ) {
    this.tableName = config.get('dynamo.tableName', { infer: true });
  }

  async get<T>(pk: string, sk: string): Promise<T | undefined> {
    const out = await this.doc.send(
      new GetCommand({ TableName: this.tableName, Key: { PK: pk, SK: sk } }),
    );
    return out.Item as T | undefined;
  }

  /** Many rows by key, in batches of 100 (DynamoDB's limit). Missing rows are simply absent. */
  async batchGet<T>(
    keys: { PK: string; SK: string }[],
    projection?: { expression: string; names?: Record<string, string> },
  ): Promise<T[]> {
    const items: T[] = [];
    const shape = projection
      ? { ProjectionExpression: projection.expression, ...(projection.names ? { ExpressionAttributeNames: projection.names } : {}) }
      : {};
    for (let i = 0; i < keys.length; i += 100) {
      let request: Record<string, { Keys: Record<string, unknown>[] }> | undefined = {
        [this.tableName]: { Keys: keys.slice(i, i + 100), ...shape },
      };
      // DynamoDB may hand back part of a batch as unprocessed under load.
      for (let attempt = 0; request && attempt < 5; attempt++) {
        const out: BatchGetCommandOutput = await this.doc.send(new BatchGetCommand({ RequestItems: request }));
        items.push(...((out.Responses?.[this.tableName] ?? []) as T[]));
        const left: { Keys?: Record<string, unknown>[] } | undefined = out.UnprocessedKeys?.[this.tableName];
        request = left?.Keys?.length ? { [this.tableName]: left as { Keys: Record<string, unknown>[] } } : undefined;
      }
    }
    return items;
  }

  async put(item: Record<string, unknown>, opts?: { conditionExpression?: string }): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: item,
        ConditionExpression: opts?.conditionExpression,
      }),
    );
  }

  async query<T>(input: Omit<QueryCommandInput, 'TableName'>): Promise<T[]> {
    const out = await this.doc.send(
      new QueryCommand({ ...input, TableName: this.tableName }),
    );
    return (out.Items ?? []) as T[];
  }

  /** Query every page, for when a row missed past the 1MB limit would matter. */
  async queryAll<T>(input: Omit<QueryCommandInput, 'TableName'>): Promise<T[]> {
    const items: T[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(
        new QueryCommand({ ...input, TableName: this.tableName, ExclusiveStartKey: key }),
      );
      items.push(...((out.Items ?? []) as T[]));
      key = out.LastEvaluatedKey;
    } while (key);
    return items;
  }

  async queryCount(input: Omit<QueryCommandInput, 'TableName' | 'Select'>): Promise<number> {
    const out = await this.doc.send(
      new QueryCommand({ ...input, TableName: this.tableName, Select: 'COUNT' }),
    );
    return out.Count ?? 0;
  }

  /**
   * Scan every page. A single scan stops at DynamoDB's 1MB read limit, which
   * silently drops rows once the table grows, and its `Limit` caps the rows
   * read before any filter — so there is deliberately no single-page scan.
   */
  async scanAll<T>(input: Omit<ScanCommandInput, 'TableName'>): Promise<T[]> {
    const items: T[] = [];
    let key: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(
        new ScanCommand({ ...input, TableName: this.tableName, ExclusiveStartKey: key }),
      );
      items.push(...((out.Items ?? []) as T[]));
      key = out.LastEvaluatedKey;
    } while (key);
    return items;
  }

  async scanCount(input: Omit<ScanCommandInput, 'TableName' | 'Select'>): Promise<number> {
    let count = 0;
    let key: Record<string, unknown> | undefined;
    do {
      const out = await this.doc.send(
        new ScanCommand({ ...input, TableName: this.tableName, Select: 'COUNT', ExclusiveStartKey: key }),
      );
      count += out.Count ?? 0;
      key = out.LastEvaluatedKey;
    } while (key);
    return count;
  }

  async update(input: Omit<UpdateCommandInput, 'TableName'>): Promise<void> {
    await this.doc.send(
      new UpdateCommand({ ...input, TableName: this.tableName }),
    );
  }

  /**
   * Used to write multiple items atomically — e.g., creating a User profile
   * together with its phone/CPF/Google lookup rows so a duplicate phone causes
   * the entire transaction to fail.
   */
  async transactWrite(items: TransactWriteCommandInput['TransactItems']): Promise<void> {
    await this.doc.send(
      new TransactWriteCommand({ TransactItems: items }),
    );
  }
}
