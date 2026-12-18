/**
 * The whole ReportFlow stack in one place:
 *
 *   EC2 (API in Docker) --> SQS jobs queue --> worker Lambda --> S3 (files)
 *                                 |                  |--> SQS insights queue --> insights Lambda (AI)
 *                                 '--> dead-letter queue --> CloudWatch alarm
 *   EventBridge rule (every 15 min) --> scheduler Lambda --> SQS jobs queue
 *   DynamoDB: users, jobs, schedules, flows, flow runs
 *   Flows (DAGs): each step is one message on the jobs queue; the worker queues the next steps itself.
 *
 * Cost notes: no NAT gateway, no RDS, no load balancer. The only always-on resource is one small EC2
 * instance. Everything is removed by `cdk destroy` (demo settings, see removalPolicy below).
 */
import { fileURLToPath } from 'node:url';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export interface ReportFlowProps extends StackProps {
  /** Docker image for the API, built and pushed by GitHub Actions. */
  imageUri: string;
  /** SSM SecureString holding the JWT signing secret (create it before deploying). */
  jwtSecretParam: string;
  /** Optional SSM SecureString holding the Anthropic API key. Without it, AI features are off. */
  anthropicApiKeyParam?: string;
  /** Optional email for dead-letter-queue alarms. */
  alarmEmail?: string;
}

const lambdasDir = fileURLToPath(new URL('../../apps/lambdas/src/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

const WORKER_TIMEOUT = Duration.minutes(5);
const INSIGHTS_TIMEOUT = Duration.minutes(1);

export class ReportFlowStack extends Stack {
  constructor(scope: Construct, id: string, props: ReportFlowProps) {
    super(scope, id, props);
    const demo = RemovalPolicy.DESTROY; // demo project: `cdk destroy` removes data too. Use RETAIN for real data.

    // --- State: DynamoDB ------------------------------------------------------------
    const users = new dynamodb.TableV2(this, 'Users', { partitionKey: { name: 'email', type: dynamodb.AttributeType.STRING }, removalPolicy: demo });

    const jobs = new dynamodb.TableV2(this, 'Jobs', {
      partitionKey: { name: 'jobId', type: dynamodb.AttributeType.STRING },
      globalSecondaryIndexes: [
        { indexName: 'byUser', partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING } },
      ],
      removalPolicy: demo,
    });

    const schedules = new dynamodb.TableV2(this, 'Schedules', {
      partitionKey: { name: 'scheduleId', type: dynamodb.AttributeType.STRING },
      globalSecondaryIndexes: [
        // Sparse index: only active schedules carry activeKey, so "what is due" never reads paused ones.
        { indexName: 'due', partitionKey: { name: 'activeKey', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'nextRunAt', type: dynamodb.AttributeType.STRING } },
        { indexName: 'byUser', partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING } },
      ],
      removalPolicy: demo,
    });

    const flows = new dynamodb.TableV2(this, 'Flows', {
      partitionKey: { name: 'flowId', type: dynamodb.AttributeType.STRING },
      globalSecondaryIndexes: [
        { indexName: 'byUser', partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'updatedAt', type: dynamodb.AttributeType.STRING } },
      ],
      removalPolicy: demo,
    });

    const flowRuns = new dynamodb.TableV2(this, 'FlowRuns', {
      partitionKey: { name: 'runId', type: dynamodb.AttributeType.STRING },
      globalSecondaryIndexes: [
        { indexName: 'byFlow', partitionKey: { name: 'flowId', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING } },
      ],
      removalPolicy: demo,
    });

    // --- Files: S3 ------------------------------------------------------------------
    const files = new s3.Bucket(this, 'Files', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [
        { prefix: 'reports/', expiration: Duration.days(7) },
        { abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: demo,
      autoDeleteObjects: true,
    });

    // --- Queues: SQS ----------------------------------------------------------------
    // Visibility timeout = 6 x the consumer's timeout (AWS guidance), so a slow job is never handed to a second worker.
    const jobsDlq = new sqs.Queue(this, 'JobsDlq', { retentionPeriod: Duration.days(14), enforceSSL: true });
    const jobQueue = new sqs.Queue(this, 'JobsQueue', {
      visibilityTimeout: Duration.seconds(WORKER_TIMEOUT.toSeconds() * 6),
      deadLetterQueue: { queue: jobsDlq, maxReceiveCount: 5 },
      enforceSSL: true,
    });
    const insightsDlq = new sqs.Queue(this, 'InsightsDlq', { retentionPeriod: Duration.days(14), enforceSSL: true });
    const insightsQueue = new sqs.Queue(this, 'InsightsQueue', {
      visibilityTimeout: Duration.seconds(INSIGHTS_TIMEOUT.toSeconds() * 6),
      deadLetterQueue: { queue: insightsDlq, maxReceiveCount: 3 },
      enforceSSL: true,
    });

    // --- Shared configuration ---------------------------------------------------------
    const aiEnabled = Boolean(props.anthropicApiKeyParam);
    const env: Record<string, string> = {
      MODE: 'aws',
      APP_ENV: 'prod',
      USERS_TABLE: users.tableName,
      JOBS_TABLE: jobs.tableName,
      SCHEDULES_TABLE: schedules.tableName,
      FLOWS_TABLE: flows.tableName,
      FLOW_RUNS_TABLE: flowRuns.tableName,
      JOB_QUEUE_URL: jobQueue.queueUrl,
      INSIGHTS_QUEUE_URL: insightsQueue.queueUrl,
      FILES_BUCKET: files.bucketName,
      LEASE_SECONDS: String(WORKER_TIMEOUT.toSeconds()),
      INSIGHTS_ENABLED: String(aiEnabled),
    };
    const paramArn = (name: string) => `arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${name.startsWith('/') ? name : `/${name}`}`;
    const readParams = (grantee: iam.IGrantable, names: string[]) => {
      if (names.length === 0) return;
      grantee.grantPrincipal.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter'], resources: names.map(paramArn) }));
      grantee.grantPrincipal.addToPrincipalPolicy(
        new iam.PolicyStatement({ actions: ['kms:Decrypt'], resources: ['*'], conditions: { StringEquals: { 'kms:ViaService': `ssm.${this.region}.amazonaws.com` } } }),
      );
    };

    const fn = (id: string, file: string, memoryMb: number, timeout: Duration, extraEnv: Record<string, string> = {}) =>
      new nodejs.NodejsFunction(this, id, {
        entry: `${lambdasDir}${file}`,
        projectRoot: repoRoot,
        depsLockFilePath: `${repoRoot}package-lock.json`,
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64, // Graviton: cheaper per GB-second
        memorySize: memoryMb,
        timeout,
        environment: { ...env, ...extraEnv },
        // Bundle our own pinned AWS SDK instead of relying on the runtime's built-in copy.
        bundling: { minify: true, sourceMap: true, target: 'node22', externalModules: [] },
        logGroup: new logs.LogGroup(this, `${id}Logs`, { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: demo }),
      });

    // --- Report worker ----------------------------------------------------------------
    const worker = fn('Worker', 'worker.ts', 1024, WORKER_TIMEOUT);
    worker.addEventSource(new SqsEventSource(jobQueue, { batchSize: 1, reportBatchItemFailures: true }));
    jobs.grantReadWriteData(worker);
    files.grantRead(worker, 'datasets/*');
    files.grantPut(worker, 'reports/*');
    // Flow steps read the rows their inputs wrote (reports/flows/...), and queue the steps that come next.
    files.grantRead(worker, 'reports/*');
    flowRuns.grantReadWriteData(worker);
    jobQueue.grantSendMessages(worker);
    worker.addToRolePolicy(new iam.PolicyStatement({ actions: ['s3:AbortMultipartUpload'], resources: [files.arnForObjects('reports/*')] }));
    insightsQueue.grantSendMessages(worker);

    // --- Insights (AI) ----------------------------------------------------------------
    const insights = fn('Insights', 'insights.ts', 256, INSIGHTS_TIMEOUT, props.anthropicApiKeyParam ? { ANTHROPIC_API_KEY_PARAM: props.anthropicApiKeyParam } : {});
    insights.addEventSource(new SqsEventSource(insightsQueue, { batchSize: 5, reportBatchItemFailures: true }));
    jobs.grantReadWriteData(insights);
    readParams(insights, props.anthropicApiKeyParam ? [props.anthropicApiKeyParam] : []);

    // --- Scheduler ----------------------------------------------------------------------
    const scheduler = fn('Scheduler', 'scheduler.ts', 256, Duration.minutes(2));
    schedules.grantReadWriteData(scheduler);
    jobs.grantWriteData(scheduler);
    flows.grantReadData(scheduler);
    flowRuns.grantWriteData(scheduler);
    jobQueue.grantSendMessages(scheduler);
    new events.Rule(this, 'SchedulerTick', {
      schedule: events.Schedule.rate(Duration.minutes(15)),
      targets: [new targets.LambdaFunction(scheduler, { retryAttempts: 2 })],
    });

    // --- Alarms -------------------------------------------------------------------------
    const alarmTopic = new sns.Topic(this, 'Alarms');
    if (props.alarmEmail) alarmTopic.addSubscription(new subs.EmailSubscription(props.alarmEmail));
    for (const [id, dlq] of [['JobsDlqAlarm', jobsDlq], ['InsightsDlqAlarm', insightsDlq]] as const) {
      new cloudwatch.Alarm(this, id, {
        metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
        alarmDescription: 'A message reached the dead-letter queue: a job failed every retry.',
      }).addAlarmAction(new actions.SnsAction(alarmTopic));
    }

    // --- API on EC2 ---------------------------------------------------------------------
    // Public subnet only, no NAT gateway: the instance reaches AWS APIs over its public IP.
    const vpc = new ec2.Vpc(this, 'Vpc', { maxAzs: 1, natGateways: 0, subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }] });
    const sg = new ec2.SecurityGroup(this, 'ApiSg', { vpc, description: 'ReportFlow API: HTTP and HTTPS only, no SSH' });
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP');
    sg.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');

    const role = new iam.Role(this, 'ApiRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      // Shell access through SSM Session Manager instead of SSH keys: no port 22 open.
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    users.grantReadWriteData(role);
    jobs.grantReadWriteData(role);
    schedules.grantReadWriteData(role);
    flows.grantReadWriteData(role);
    flowRuns.grantReadWriteData(role);
    jobQueue.grantSendMessages(role);
    files.grantRead(role, 'reports/*'); // needed to sign download links
    readParams(role, [props.jwtSecretParam, ...(props.anthropicApiKeyParam ? [props.anthropicApiKeyParam] : [])]);

    const apiEnv = {
      ...env,
      PORT: '3000',
      AWS_REGION: this.region,
      JWT_SECRET_PARAM: props.jwtSecretParam,
      ...(props.anthropicApiKeyParam ? { ANTHROPIC_API_KEY_PARAM: props.anthropicApiKeyParam } : {}),
    };
    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -eux',
      'dnf install -y docker',
      'systemctl enable --now docker',
      `cat > /etc/reportflow.env <<'EOF'\n${Object.entries(apiEnv).map(([k, v]) => `${k}=${v}`).join('\n')}\nEOF`,
      `docker pull ${props.imageUri}`,
      `docker run -d --name reportflow --restart unless-stopped -p 80:3000 --env-file /etc/reportflow.env --log-opt max-size=10m ${props.imageUri}`,
    );

    const instance = new ec2.Instance(this, 'Api', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T3, ec2.InstanceSize.MICRO),
      machineImage: ec2.MachineImage.latestAmazonLinux2023(),
      securityGroup: sg,
      role,
      userData,
      userDataCausesReplacement: true,
      // IMDSv2 only, with a hop limit of 2 so the Docker container can reach the instance's IAM credentials.
      httpTokens: ec2.HttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
      blockDevices: [{ deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(8, { encrypted: true }) }],
    });

    // --- Outputs ------------------------------------------------------------------------
    new CfnOutput(this, 'Url', { value: `http://${instance.instancePublicDnsName}` });
    new CfnOutput(this, 'FilesBucketName', { value: files.bucketName });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId });
    new CfnOutput(this, 'JobsDlqUrl', { value: jobsDlq.queueUrl });
  }
}
