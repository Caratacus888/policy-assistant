# Deploying to AWS

`cloudformation.yml` sets up the whole app on AWS:

- **ECS Fargate** runs the app's Docker image, in private subnets, behind an **Application Load Balancer** (HTTPS if you give it a certificate).
- **RDS PostgreSQL 17** stores the policies and the questions. RDS supports pgvector, and the app turns it on when it first starts.
- **Secrets Manager** keeps the database password (created by RDS), the Claude API key and the first manager's password. The app reads them when it starts; none are in the template or the image.
- **CloudWatch Logs** keeps the app's logs for 30 days.

The database only accepts connections from the app, and the app only accepts connections from the load balancer. The database connection uses SSL, checked against Amazon's RDS certificates (added to the image by the Dockerfile).

The template is checked with `cfn-lint` in CI. It hasn't been deployed from this repo yet, so expect to adjust it for your account.

## Steps

You need the AWS CLI, Docker, and a VPC with two public and two private subnets (the private ones with a NAT gateway, so the app can reach the Claude API).

```
# 1. Build the image and push it to ECR
aws ecr create-repository --repository-name policy-assistant
aws ecr get-login-password | docker login --username AWS --password-stdin <account>.dkr.ecr.<region>.amazonaws.com
docker build -t <account>.dkr.ecr.<region>.amazonaws.com/policy-assistant:latest .
docker push <account>.dkr.ecr.<region>.amazonaws.com/policy-assistant:latest

# 2. Create everything else
aws cloudformation deploy --stack-name policy-assistant --template-file infra/cloudformation.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides ImageUri=<account>.dkr.ecr.<region>.amazonaws.com/policy-assistant:latest \
    VpcId=vpc-... PublicSubnetIds=subnet-a,subnet-b PrivateSubnetIds=subnet-c,subnet-d \
    AdminEmail=you@example.com AnthropicApiKey=sk-ant-... CertificateArn=arn:aws:acm:...

# 3. Find the address, and the first manager's password
aws cloudformation describe-stacks --stack-name policy-assistant --query "Stacks[0].Outputs"
aws secretsmanager get-secret-value --secret-id <AdminPasswordSecretArn> --query SecretString --output text
```

To release a new version, push a new image and run `aws ecs update-service --cluster policy-assistant --service <service> --force-new-deployment`. The deployment circuit breaker rolls back automatically if the new version doesn't pass its health check (`/health`).

The smallest sizes cost roughly the price of a db.t4g.micro database, one small Fargate task, a load balancer and a NAT gateway; check the AWS pricing pages for your region.
