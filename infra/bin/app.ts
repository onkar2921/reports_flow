import { App } from 'aws-cdk-lib';
import { ReportFlowStack } from '../lib/stack.js';

const app = new App();
new ReportFlowStack(app, 'ReportFlow', {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? 'ap-south-1' },
  imageUri: app.node.tryGetContext('imageUri'),
  jwtSecretParam: app.node.tryGetContext('jwtSecretParam'),
  anthropicApiKeyParam: app.node.tryGetContext('anthropicApiKeyParam') || undefined,
  alarmEmail: app.node.tryGetContext('alarmEmail') || undefined,
});
