import { App, CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import {
  InterfaceVpcEndpointAwsService,
  IpProtocol,
  SecurityGroup,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import {
  Architecture,
  CapacityProvider,
  Code,
  Function as LambdaFunction,
  Runtime,
  Tracing,
} from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';

const app = new App();
const stack = new Stack(app, 'XrayLmiSharedContextRepro');

// Minimal networking for the capacity provider. Dual-stack with IPv6-only
// egress avoids NAT gateways (slow to provision/delete, low default quota).
// A single AZ keeps the fleet concentrated so saturating it forces
// concurrent invocations to be multiplexed into shared environments.
const vpc = new Vpc(stack, 'Vpc', {
  ipProtocol: IpProtocol.DUAL_STACK,
  maxAzs: 1,
  natGateways: 0,
  subnetConfiguration: [
    { name: 'public', subnetType: SubnetType.PUBLIC },
    { name: 'private', subnetType: SubnetType.PRIVATE_WITH_EGRESS },
  ],
});
// The LMI runtime delivers telemetry to CloudWatch Logs through the customer
// VPC, and the CloudWatch Logs endpoint is not reachable over the VPC's
// IPv6-only egress path
vpc.addInterfaceEndpoint('Logs', {
  service: InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
});
const securityGroup = new SecurityGroup(stack, 'Sg', {
  vpc,
  allowAllOutbound: true,
  allowAllIpv6Outbound: true,
});

const capacityProvider = new CapacityProvider(stack, 'Cp', {
  subnets: vpc.privateSubnets,
  securityGroups: [securityGroup],
  architectures: [Architecture.X86_64],
  // The service minimum; keeps the fleet as small as possible so that
  // concurrent invocations share execution environments
  maxVCpuCount: 12,
});

const fn = new LambdaFunction(stack, 'Fn', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.X86_64,
  handler: 'index.handler',
  code: Code.fromAsset(new URL('../handler-dist', import.meta.url).pathname),
  // Lambda Managed Instance functions require at least 2048 MB
  memorySize: 2048,
  timeout: Duration.seconds(30),
  // The repro asserts from in-process ground truth and does not need traces
  // delivered to X-Ray; the SDK runs in Lambda mode regardless (driven by
  // LAMBDA_TASK_ROOT), which is what is under test
  tracing: Tracing.DISABLED,
  logGroup: new LogGroup(stack, 'Logs2', {
    retention: RetentionDays.ONE_DAY,
  }),
});

capacityProvider.addFunction(fn, {
  perExecutionEnvironmentMaxConcurrency: 10,
});

// LMI serves the $LATEST.PUBLISHED version, so invocations must target it
new CfnOutput(stack, 'FunctionName', {
  value: `${fn.functionName}:$LATEST.PUBLISHED`,
});
