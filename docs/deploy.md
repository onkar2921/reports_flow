# Deploy ReportFlow to AWS

About an hour the first time. Everything runs in one region (default `ap-south-1`, Mumbai).

> **Cost warning.** On an account without free-tier credits, the EC2 instance is the main running cost (a t3.micro plus its public IPv4 address). Lambda, SQS, DynamoDB (on-demand) and S3 cost close to nothing at demo scale. Set a budget alert first (step 1), stop the instance when you are not demoing, and run `npx cdk destroy` when you are done.

## 0. What you need on your machine

- Node.js 22 and npm
- AWS CLI v2, signed in: `aws configure` (or `aws sso login`) with an IAM user or role that can deploy CloudFormation. Do not use the root account.
- The repo pushed to GitHub (CI builds the Docker image)

Check: `aws sts get-caller-identity` prints your account.

## 1. Set a budget alert (2 minutes)

AWS Console → Billing → Budgets → Create budget → "Monthly cost budget" → USD 10, with an email alert at 80%.

## 2. Create the secrets in SSM Parameter Store

```bash
export AWS_REGION=ap-south-1
aws ssm put-parameter --name /reportflow/jwt-secret --type SecureString \
  --value "$(openssl rand -base64 48)"

# Optional, for AI features:
aws ssm put-parameter --name /reportflow/anthropic-api-key --type SecureString --value "sk-ant-..."
```

## 3. Publish the Docker image

Push to `main`. The CI workflow tests everything, then builds and pushes `ghcr.io/onkar2921/reportflow:latest`.

Then make the package public, so EC2 can pull it without credentials: GitHub → your profile → Packages → `reportflow` → Package settings → Change visibility → Public.

## 4. Deploy the stack

```bash
cd infra
npx cdk bootstrap                      # once per account and region
npx cdk deploy \
  -c anthropicApiKeyParam=/reportflow/anthropic-api-key \
  -c alarmEmail=you@example.com
```

Leave out `-c anthropicApiKeyParam=...` to deploy without AI. Confirm the IAM changes when CDK asks. When it finishes, it prints outputs:

```
ReportFlow.Url              = http://ec2-xx-xx-xx-xx.ap-south-1.compute.amazonaws.com
ReportFlow.FilesBucketName  = reportflow-filesxxxx
ReportFlow.InstanceId       = i-0abc...
```

If you set an alarm email, confirm the subscription email from AWS.

## 5. Upload the dataset

```bash
cd ..
npm run seed -- --bucket <FilesBucketName> --count 100000
```

## 6. Try it

Open the `Url` output (allow 2–3 minutes after deploy for Docker to start). Sign up, run a report, download it.

Useful checks:

```bash
# API logs on the instance (no SSH needed):
aws ssm start-session --target <InstanceId>
sudo docker logs -f reportflow

# Worker logs:
aws logs tail /aws/lambda/<Worker function name> --follow
```

In CloudWatch Logs Insights, select the worker's log group and run:

```
filter event = "job.done" | stats count(), avg(durationMs), pct(durationMs, 95) by bin(5m)
```

## 7. Measure (for your resume)

```bash
# Throughput and worker timing with Lambda scaling out:
npm run burst -- --url <Url> --jobs 200 --type employee_roster --format xlsx

# API latency under load (install k6 first: https://k6.io):
k6 run -e BASE_URL=<Url> load-tests/api.js
```

Write the numbers in `docs/results.md`. Also try the worker at 512 MB, 1024 MB and 2048 MB (change `memoryMb` in `infra/lib/stack.ts`, redeploy) and compare time and cost per report.

## 8. Update or tear down

- New code: push to `main` (CI publishes a new image). Lambda changes go out with `npx cdk deploy`. For the API, open a session on the instance (`aws ssm start-session --target <InstanceId>`) and run:

  ```bash
  sudo docker pull ghcr.io/onkar2921/reportflow:latest
  sudo docker rm -f reportflow
  sudo docker run -d --name reportflow --restart unless-stopped -p 80:3000 \
    --env-file /etc/reportflow.env --log-opt max-size=10m ghcr.io/onkar2921/reportflow:latest
  ```
- Pause costs: `aws ec2 stop-instances --instance-ids <InstanceId>`. Note the public address changes when it starts again.
- Remove everything: `cd infra && npx cdk destroy`. This deletes the tables and the bucket too (demo settings). Delete the SSM parameters yourself if you want them gone.

## HTTPS (optional)

The stack serves plain HTTP. For HTTPS without buying a domain, point a free hostname at the instance's IP (for example `<ip>.sslip.io`) and run Caddy in front of the container; Caddy fetches a Let's Encrypt certificate automatically. For a production setup, use an Application Load Balancer with an ACM certificate.
