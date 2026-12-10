import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks-v2';
import { KubectlV37Layer } from '@aws-cdk/lambda-layer-kubectl-v37';
import { Construct } from 'constructs';

export interface XpuEksConfig {
  readonly clusterName: string;
  readonly availabilityZones: string[];
  /** AZ for ALL EFA node groups: EFA OS-bypass traffic only works within one subnet. */
  readonly efaAvailabilityZone: string;
  readonly vpcCidr: string;
  readonly endpointPublicAccessCidrs: string[];
  /** Optional IAM principal ARN granted cluster-admin via an EKS access entry. */
  readonly adminPrincipalArn?: string;

  readonly systemInstanceType: string;
  readonly systemNodeCount: number;

  readonly gpuInstanceType: string;
  readonly gpuNodeCount: number;
  /** Network cards of the GPU instance type (p5.48xlarge: 32). One EFA interface per card. */
  readonly gpuNetworkCards: number;
  readonly gpuCapacityType: 'ON_DEMAND' | 'SPOT' | 'CAPACITY_BLOCK';
  readonly gpuCapacityReservationId?: string;

  readonly enableXeonDecodeNodes: boolean;
  readonly xeonInstanceType: string;
  readonly xeonNodeCount: number;
  /** Network cards of the Xeon instance type (r8i.48xlarge: 1). */
  readonly xeonNetworkCards: number;
  /** 2 MiB hugepages reserved at boot on Xeon nodes (EFA requires hugepages; the standard AMI doesn't reserve them). */
  readonly xeonHugepages2MiCount: number;

  readonly nvidiaDevicePluginChartVersion: string;
  readonly efaDevicePluginChartVersion: string;
}

export interface XpuEksStackProps extends cdk.StackProps {
  readonly config: XpuEksConfig;
}

const GPU_TAINT = { key: 'nvidia.com/gpu', value: 'true' };
const XEON_TAINT = { key: 'xpu-disagg.io/xeon-decode', value: 'true' };

export class XpuEksStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: XpuEksStackProps) {
    super(scope, id, props);
    const cfg = props.config;

    // ------------------------------------------------------------------------------------------
    // VPC: large private subnets + NAT (EFA nodes launch with several interfaces and get no public IP)
    // ------------------------------------------------------------------------------------------
    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(cfg.vpcCidr),
      availabilityZones: cfg.availabilityZones,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 19 },
      ],
    });
    vpc.publicSubnets.forEach((s) => cdk.Tags.of(s).add('kubernetes.io/role/elb', '1'));
    vpc.privateSubnets.forEach((s) => cdk.Tags.of(s).add('kubernetes.io/role/internal-elb', '1'));

    const efaSubnet = vpc.privateSubnets.find((s) => s.availabilityZone === cfg.efaAvailabilityZone);
    if (!efaSubnet) {
      throw new Error(`efaAvailabilityZone ${cfg.efaAvailabilityZone} is not one of ${cfg.availabilityZones.join(', ')}`);
    }

    // ------------------------------------------------------------------------------------------
    // EKS cluster (aws-eks-v2): managed node groups only (no Auto Mode, no default capacity)
    // ------------------------------------------------------------------------------------------
    const cluster = new eks.Cluster(this, 'Cluster', {
      clusterName: cfg.clusterName,
      version: eks.KubernetesVersion.V1_37,
      vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      defaultCapacityType: eks.DefaultCapacityType.NODEGROUP,
      defaultCapacity: 0,
      endpointAccess: eks.EndpointAccess.PUBLIC_AND_PRIVATE.onlyFrom(...cfg.endpointPublicAccessCidrs),
      kubectlProviderOptions: { kubectlLayer: new KubectlV37Layer(this, 'KubectlLayer') },
      // Required by the EnvoyProxy NLB annotations (aws-load-balancer-type: external) in manifests/aws-eks/.
      // V3_2_2 is the newest version bundled (with its IAM policy) in aws-cdk-lib 2.278.0.
      albController: { version: eks.AlbControllerVersion.V3_2_2 },
    });

    if (cfg.adminPrincipalArn) {
      cluster.grantAccess('Admin', cfg.adminPrincipalArn, [
        eks.AccessPolicy.fromAccessPolicyName('AmazonEKSClusterAdminPolicy', {
          accessScopeType: eks.AccessScopeType.CLUSTER,
        }),
      ]);
    }

    // ------------------------------------------------------------------------------------------
    // EFA security group: all traffic to/from itself, shared by GPU and Xeon nodes so that
    // GPU prefill <-> Xeon (or GPU) decode EFA traffic works across node groups.
    // ------------------------------------------------------------------------------------------
    const efaSg = new ec2.SecurityGroup(this, 'EfaSecurityGroup', {
      vpc,
      description: 'EFA: all traffic between EFA nodes (required for OS-bypass)',
      allowAllOutbound: false,
    });
    efaSg.addIngressRule(efaSg, ec2.Port.allTraffic(), 'EFA self ingress');
    efaSg.addEgressRule(efaSg, ec2.Port.allTraffic(), 'EFA self egress');

    const rootVolume: ec2.CfnLaunchTemplate.BlockDeviceMappingProperty = {
      deviceName: '/dev/xvda',
      ebs: { volumeSize: 500, volumeType: 'gp3', iops: 6000, throughput: 500, encrypted: true, deleteOnTermination: true },
    };

    /** Launch template with one EFA interface per network card (primary `efa`, rest `efa-only`) + cluster placement group. */
    const efaLaunchTemplate = (name: string, networkCards: number, extra: Partial<ec2.CfnLaunchTemplate.LaunchTemplateDataProperty> = {}) => {
      const pg = new ec2.CfnPlacementGroup(this, `${name}PlacementGroup`, { strategy: 'cluster' });
      return new ec2.CfnLaunchTemplate(this, `${name}LaunchTemplate`, {
        launchTemplateData: {
          networkInterfaces: Array.from({ length: networkCards }, (_, i) => ({
            deviceIndex: i === 0 ? 0 : 1,
            networkCardIndex: i,
            interfaceType: i === 0 ? 'efa' : 'efa-only',
            deleteOnTermination: true,
            // Interfaces set in a launch template must carry the node security groups themselves.
            groups: [cluster.clusterSecurityGroupId, efaSg.securityGroupId],
          })),
          blockDeviceMappings: [rootVolume],
          placement: { groupName: pg.ref },
          metadataOptions: { httpTokens: 'required', httpPutResponseHopLimit: 2 },
          ...extra,
        },
      });
    };

    // ------------------------------------------------------------------------------------------
    // Node group: system (EPP + tokenizer, Envoy, AI Gateway, LB controller, CoreDNS)
    // ------------------------------------------------------------------------------------------
    cluster.addNodegroupCapacity('system', {
      amiType: eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
      instanceTypes: [new ec2.InstanceType(cfg.systemInstanceType)],
      minSize: 1,
      maxSize: Math.max(cfg.systemNodeCount, 3),
      desiredSize: cfg.systemNodeCount,
      diskSize: 100,
      labels: { 'xpu-disagg.io/pool': 'system' },
    });

    // ------------------------------------------------------------------------------------------
    // Node group: GPU (prefill; also decode in the GPU-decode variant)
    // AL2023 NVIDIA AMI: driver, container toolkit, EFA kmod; reserves EFA hugepages at boot.
    // ------------------------------------------------------------------------------------------
    // The instance type is set in the launch template (not `instanceTypes`): aws-cdk-lib 2.278.0's GPU
    // list (p2/p3/g2/g3/g4) predates p5, so its AMI/architecture check would reject p5 + AL2023_x86_64_NVIDIA,
    // a combination EKS supports. EKS accepts the instance type from the launch template.
    const gpuLt = efaLaunchTemplate('Gpu', cfg.gpuNetworkCards, {
      instanceType: cfg.gpuInstanceType,
      ...(cfg.gpuCapacityReservationId
        ? { capacityReservationSpecification: { capacityReservationTarget: { capacityReservationId: cfg.gpuCapacityReservationId } } }
        : {}),
    });
    cluster.addNodegroupCapacity('gpu', {
      amiType: eks.NodegroupAmiType.AL2023_X86_64_NVIDIA,
      capacityType: eks.CapacityType[cfg.gpuCapacityType],
      minSize: 0,
      maxSize: Math.max(cfg.gpuNodeCount, 1),
      desiredSize: cfg.gpuNodeCount,
      subnets: { subnets: [efaSubnet] },
      launchTemplateSpec: { id: gpuLt.ref, version: gpuLt.attrLatestVersionNumber },
      labels: {
        'xpu-disagg.io/pool': 'gpu',
        'nvidia.com/gpu.present': 'true', // lets the NVIDIA device plugin DaemonSet schedule without NFD
      },
      taints: [{ ...GPU_TAINT, effect: eks.TaintEffect.NO_SCHEDULE }],
    });

    // ------------------------------------------------------------------------------------------
    // Node group: Xeon decode (CPU-decode variant). Standard AL2023 AMI (minimal EFA stack).
    // User data: hugepages before kubelet starts + static CPU Manager (exclusive cores).
    // ------------------------------------------------------------------------------------------
    if (cfg.enableXeonDecodeNodes) {
      const userData = [
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="//"',
        '',
        '--//',
        'Content-Type: text/x-shellscript; charset="us-ascii"',
        '',
        '#!/bin/bash',
        'set -euo pipefail',
        `echo ${cfg.xeonHugepages2MiCount} > /sys/kernel/mm/hugepages/hugepages-2048kB/nr_hugepages`,
        '',
        '--//',
        'Content-Type: application/node.eks.aws',
        '',
        '---',
        'apiVersion: node.eks.aws/v1alpha1',
        'kind: NodeConfig',
        'spec:',
        '  kubelet:',
        '    config:',
        '      cpuManagerPolicy: static',
        '',
        '--//--',
        '',
      ].join('\n');

      const xeonLt = efaLaunchTemplate('Xeon', cfg.xeonNetworkCards, { userData: cdk.Fn.base64(userData) });
      cluster.addNodegroupCapacity('xeon', {
        amiType: eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
        instanceTypes: [new ec2.InstanceType(cfg.xeonInstanceType)],
        minSize: 0,
        maxSize: Math.max(cfg.xeonNodeCount, 1),
        desiredSize: cfg.xeonNodeCount,
        subnets: { subnets: [efaSubnet] },
        launchTemplateSpec: { id: xeonLt.ref, version: xeonLt.attrLatestVersionNumber },
        labels: { 'xpu-disagg.io/pool': 'xeon-decode' },
        taints: [{ ...XEON_TAINT, effect: eks.TaintEffect.NO_SCHEDULE }],
      });
    }

    // ------------------------------------------------------------------------------------------
    // Device plugins (Helm). The AL2023 NVIDIA AMI does NOT ship the NVIDIA device plugin.
    // ------------------------------------------------------------------------------------------
    cluster.addHelmChart('NvidiaDevicePlugin', {
      chart: 'nvidia-device-plugin',
      repository: 'https://nvidia.github.io/k8s-device-plugin',
      version: cfg.nvidiaDevicePluginChartVersion,
      release: 'nvidia-device-plugin',
      namespace: 'kube-system',
      // Chart defaults schedule on nvidia.com/gpu.present=true and tolerate the nvidia.com/gpu taint.
      values: { gfd: { enabled: false } },
    });

    cluster.addHelmChart('EfaDevicePlugin', {
      chart: 'aws-efa-k8s-device-plugin',
      repository: 'https://aws.github.io/eks-charts',
      version: cfg.efaDevicePluginChartVersion,
      release: 'aws-efa-k8s-device-plugin',
      namespace: 'kube-system',
      values: {
        tolerations: [
          { key: GPU_TAINT.key, operator: 'Exists', effect: 'NoSchedule' },
          { key: XEON_TAINT.key, operator: 'Exists', effect: 'NoSchedule' },
        ],
      },
    });

    // ------------------------------------------------------------------------------------------
    // Outputs
    // ------------------------------------------------------------------------------------------
    new cdk.CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new cdk.CfnOutput(this, 'ConfigureKubectl', {
      value: `aws eks update-kubeconfig --region ${this.region} --name ${cluster.clusterName}`,
    });
    new cdk.CfnOutput(this, 'EfaSubnet', { value: `${efaSubnet.availabilityZone} ${efaSubnet.subnetId}` });
  }
}
