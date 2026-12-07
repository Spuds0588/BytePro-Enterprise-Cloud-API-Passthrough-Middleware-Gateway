const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..");
const template = fs.readFileSync(path.join(root, "template.yaml"), "utf8");
const deploy = fs.readFileSync(path.join(root, "deploy.sh"), "utf8");

test("committed template.yaml matches the build", () => {
  execFileSync(process.execPath, ["scripts/build.js", "--check"], { cwd: root, stdio: "pipe" });
});

const DIRECT_LIMIT = 51200;
const S3_LIMIT = 1024 * 1024;

test("template fits the deployment path deploy.sh uses", () => {
  const bytes = Buffer.byteLength(template);
  assert.ok(bytes <= S3_LIMIT, `template.yaml is ${bytes} bytes, over CloudFormation's S3-hosted limit`);
  if (bytes <= DIRECT_LIMIT) {
    assert.ok(
      bytes <= DIRECT_LIMIT - 1024,
      `template.yaml is ${bytes} bytes (${DIRECT_LIMIT - bytes} bytes headroom)`
    );
    return;
  }
  assert.match(deploy, /--s3-bucket/, "over the direct-upload limit, deploy.sh must publish via S3");
});

test("deploy falls back to an S3 bucket once the template outgrows the direct limit", () => {
  const build = fs.readFileSync(path.join(root, "scripts", "build.js"), "utf8");
  assert.match(build, /const DIRECT_LIMIT_BYTES = 51200;/);
  assert.match(build, /const S3_LIMIT_BYTES = 1024 \* 1024;/);
  assert.match(build, /--direct/);
  assert.match(deploy, /ARTIFACT_BUCKET/);
  assert.match(deploy, /aws s3 mb/);
  assert.match(deploy, /S3_LIMIT=1048576/);
  assert.match(deploy, /--s3-bucket/);
});

test("template embeds the handler and leaves no placeholder", () => {
  assert.match(template, /ZipFile: \|/);
  assert.ok(template.includes("exports.handler"));
  assert.ok(template.includes("createHandler"));
  assert.ok(!template.includes("__GATEWAY_CODE__"));
});

test("template provisions the expected AWS resources", () => {
  for (const resource of [
    "AWS::Lambda::Function",
    "AWS::ApiGateway::RestApi",
    "AWS::ApiGateway::UsagePlan",
    "AWS::ApiGateway::Stage",
    "AWS::DynamoDB::Table",
    "AWS::SQS::Queue",
    "AWS::SecretsManager::Secret",
    "AWS::Lambda::EventSourceMapping",
    "AWS::EC2::NatGateway",
    "AWS::EC2::EIP",
    "AWS::EC2::VPC"
  ]) {
    assert.ok(template.includes(resource), `missing ${resource}`);
  }
});

test("vendor routes require an API key; portal and health stay open", () => {
  const proxy = template.slice(template.indexOf("ProxyAny:"), template.indexOf("ApiDeployment:"));
  assert.match(proxy, /ApiKeyRequired: true/);
  assert.match(proxy, /HttpMethod: ANY/);
  const open = template.slice(template.indexOf("PortalGet:"), template.indexOf("ProxyAny:"));
  assert.ok(!open.includes("ApiKeyRequired"));
});

test("each role has its own password secret and invite code", () => {
  const params = template.slice(template.indexOf("Parameters:"), template.indexOf("Resources:"));
  for (const name of ["TitlePassword", "BrokerPassword", "AppraisalPassword"]) {
    assert.match(params, new RegExp(`${name}:[\\s\\S]*?NoEcho: true`));
  }
  for (const name of ["TitleInviteCode", "BrokerInviteCode", "AppraisalInviteCode"]) {
    assert.match(params, new RegExp(`${name}:[\\s\\S]*?NoEcho: true[\\s\\S]*?MinLength: 24`));
  }
  for (const name of ["TitleSecret", "BrokerSecret", "AppraisalSecret"]) {
    assert.ok(template.includes(`${name}:`), `missing ${name}`);
  }
  assert.match(template, /SECRET_TABLE|SESSION_TABLE/);
});

test("write pipeline is FIFO with retries and a dead-letter queue", () => {
  assert.match(template, /FifoQueue: true/);
  assert.match(template, /RedrivePolicy:/);
  assert.match(template, /maxReceiveCount: 5/);
  assert.match(template, /FunctionResponseTypes:\n {8}- ReportBatchItemFailures/);
  assert.match(template, /MaximumConcurrency: 5/);
});

test("lambda runs in a private subnet with a static egress IP", () => {
  assert.match(template, /VpcConfig:/);
  assert.match(template, /PrivateSubnet/);
  assert.match(template, /NatGatewayId: !Ref NatGateway/);
  assert.match(template, /StaticEgressIp:[\s\S]*?!Ref NatEip/);
  assert.match(template, /BYTE_BASE_URL/);
  assert.match(template, /BYTE_TITLE_SECRET_ARN/);
  assert.match(template, /SESSION_TABLE/);
});

test("invite codes and usernames are wired into the Lambda environment, not the client", () => {
  assert.match(template, /INVITE_TITLE: !Ref TitleInviteCode/);
  assert.match(template, /INVITE_BROKER: !Ref BrokerInviteCode/);
  assert.match(template, /INVITE_APPRAISAL: !Ref AppraisalInviteCode/);
  assert.match(template, /BYTE_ACCOUNT_CODE/);
  assert.match(template, /BYTE_BROKER_USERNAME/);
});

test("deploy.sh is executable and points at this repository's template", () => {
  const stat = fs.statSync(path.join(root, "deploy.sh"));
  assert.ok(stat.mode & 0o111, "deploy.sh must be executable");
  assert.match(deploy, /Spuds0588\/BytePro-Enterprise-Cloud-API-Passthrough-Middleware-Gateway\/main\/template\.yaml/);
  assert.match(deploy, /aws cloudformation deploy/);
  assert.match(deploy, /--capabilities CAPABILITY_IAM/);
  assert.match(deploy, /TitleInviteCode="\$TITLE_INVITE_CODE"/);
  assert.match(deploy, /openssl rand -hex 24/);
  assert.match(deploy, /StaticEgressIp/);
});

test("CI verifies tests and template sync on Node 20 and 24", () => {
  const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
  assert.match(ci, /node-version: \[20, 24\]/);
  assert.match(ci, /npm test/);
  assert.match(ci, /scripts\/build\.js --check/);
});

test("npm run verify uses the same Node 24-compatible test glob as npm test", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.match(pkg.scripts.test, /node --test test\/\*\.test\.js$/);
  assert.match(pkg.scripts.verify, /node --test test\/\*\.test\.js$/);
});
