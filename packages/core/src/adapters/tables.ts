/**
 * DynamoDB table definitions, used to create tables in local emulators (Docker Compose, tests).
 * On AWS the CDK stack creates the same tables; keep the two in step.
 */
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, ResourceInUseException, type CreateTableCommandInput } from '@aws-sdk/client-dynamodb';

const S = 'S' as const;

export interface TableNames {
  users: string;
  jobs: string;
  schedules: string;
  flows: string;
  flowRuns: string;
}

export function tableDefinitions(names: TableNames): CreateTableCommandInput[] {
  return [
    {
      TableName: names.users,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [{ AttributeName: 'email', AttributeType: S }],
      KeySchema: [{ AttributeName: 'email', KeyType: 'HASH' }],
    },
    {
      TableName: names.jobs,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'jobId', AttributeType: S },
        { AttributeName: 'userId', AttributeType: S },
        { AttributeName: 'createdAt', AttributeType: S },
      ],
      KeySchema: [{ AttributeName: 'jobId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byUser',
          KeySchema: [
            { AttributeName: 'userId', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    },
    {
      TableName: names.schedules,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'scheduleId', AttributeType: S },
        { AttributeName: 'activeKey', AttributeType: S },
        { AttributeName: 'nextRunAt', AttributeType: S },
        { AttributeName: 'userId', AttributeType: S },
      ],
      KeySchema: [{ AttributeName: 'scheduleId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'due',
          KeySchema: [
            { AttributeName: 'activeKey', KeyType: 'HASH' },
            { AttributeName: 'nextRunAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        { IndexName: 'byUser', KeySchema: [{ AttributeName: 'userId', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } },
      ],
    },
    {
      TableName: names.flows,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'flowId', AttributeType: S },
        { AttributeName: 'userId', AttributeType: S },
        { AttributeName: 'updatedAt', AttributeType: S },
      ],
      KeySchema: [{ AttributeName: 'flowId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byUser',
          KeySchema: [
            { AttributeName: 'userId', KeyType: 'HASH' },
            { AttributeName: 'updatedAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    },
    {
      TableName: names.flowRuns,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'runId', AttributeType: S },
        { AttributeName: 'flowId', AttributeType: S },
        { AttributeName: 'createdAt', AttributeType: S },
      ],
      KeySchema: [{ AttributeName: 'runId', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'byFlow',
          KeySchema: [
            { AttributeName: 'flowId', KeyType: 'HASH' },
            { AttributeName: 'createdAt', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    },
  ];
}

/** Create the tables if they do not exist yet, and wait until they are ACTIVE. Safe to run on every start. */
export async function ensureTables(client: DynamoDBClient, names: TableNames) {
  for (const definition of tableDefinitions(names)) {
    try {
      await client.send(new CreateTableCommand(definition));
    } catch (error) {
      if (!(error instanceof ResourceInUseException) && (error as { name?: string }).name !== 'ResourceInUseException') throw error;
    }
    for (let i = 0; i < 60; i++) {
      const out = await client.send(new DescribeTableCommand({ TableName: definition.TableName }));
      const gsisReady = (out.Table?.GlobalSecondaryIndexes ?? []).every((g) => g.IndexStatus === 'ACTIVE');
      if (out.Table?.TableStatus === 'ACTIVE' && gsisReady) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
