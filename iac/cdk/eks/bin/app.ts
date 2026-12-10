#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { XpuEksConfig, XpuEksStack } from '../lib/eks-stack';

const app = new cdk.App();

// All settings come from cdk.json "context" and can be overridden on the CLI, e.g.
//   npx cdk deploy -c gpuNodeCount=1 -c enableXeonDecodeNodes=false
const ctx = <T>(key: string): T => {
  const v = app.node.tryGetContext(key);
  if (v === undefined) throw new Error(`Missing context value: ${key}`);
  return v as T;
};
// CLI overrides (-c key=value) arrive as strings
const num = (key: string) => Number(ctx<number | string>(key));
const bool = (key: string) => String(ctx<boolean | string>(key)) === 'true';
const list = (key: string) => {
  const v = ctx<string[] | string>(key);
  return Array.isArray(v) ? v : String(v).split(',').map((s) => s.trim()).filter(Boolean);
};
const optional = (key: string) => {
  const v = app.node.tryGetContext(key);
  return v ? String(v) : undefined;
};

const region = ctx<string>('region');

const config: XpuEksConfig = {
  clusterName: ctx('clusterName'),
  availabilityZones: list('availabilityZones'),
  efaAvailabilityZone: ctx('efaAvailabilityZone'),
  vpcCidr: ctx('vpcCidr'),
  endpointPublicAccessCidrs: list('endpointPublicAccessCidrs'),
  adminPrincipalArn: optional('adminPrincipalArn'),

  systemInstanceType: ctx('systemInstanceType'),
  systemNodeCount: num('systemNodeCount'),

  gpuInstanceType: ctx('gpuInstanceType'),
  gpuNodeCount: num('gpuNodeCount'),
  gpuNetworkCards: num('gpuNetworkCards'),
  gpuCapacityType: ctx('gpuCapacityType'),
  gpuCapacityReservationId: optional('gpuCapacityReservationId'),

  enableXeonDecodeNodes: bool('enableXeonDecodeNodes'),
  xeonInstanceType: ctx('xeonInstanceType'),
  xeonNodeCount: num('xeonNodeCount'),
  xeonNetworkCards: num('xeonNetworkCards'),
  xeonHugepages2MiCount: num('xeonHugepages2MiCount'),

  nvidiaDevicePluginChartVersion: ctx('nvidiaDevicePluginChartVersion'),
  efaDevicePluginChartVersion: ctx('efaDevicePluginChartVersion'),
};

new XpuEksStack(app, `${config.clusterName}-eks`, {
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region },
  config,
  description: 'xpu-disagg-infer: EKS with GPU (p5) + Xeon (r8i) EFA node groups and device plugins',
});
