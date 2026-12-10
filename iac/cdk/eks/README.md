# iac/cdk/eks: EKS Cluster for xpu-disagg-infer (AWS CDK, TypeScript)

The CDK equivalent of [`iac/terraform/eks`](../../terraform/eks/README.md). It creates the Amazon EKS cluster that `manifests/aws-eks/` expects, including the GPU and EFA device plugins. **Use one of the two, not both.**

> **Verified (2026-12):** `tsc` passes, and `cdk synth` produces the expected template for both variants (CPU decode and GPU decode). It has **not been deployed** to a real AWS account. Versions: `aws-cdk-lib` 2.278.0 (`aws-eks-v2`, stable), `aws-cdk` CLI 2.1149.0, `@aws-cdk/lambda-layer-kubectl-v37` 2.0.0, Node.js ≥ 22.

## What it creates

| Component | Details |
| :--- | :--- |
| **VPC** | 3 AZs, `/19` private subnets + 1 NAT gateway, `/24` public subnets tagged for the NLB |
| **EKS** | Kubernetes `1.37` via `aws-eks-v2`, managed node groups only (`defaultCapacityType: NODEGROUP`; the v2 default would be Auto Mode) |
| **Node group `system`** | `2× m7i.4xlarge`, AL2023 standard (EPP + tokenizer, Envoy, AI Gateway, LB controller) |
| **Node group `gpu`** | `p5.48xlarge`, **AL2023 NVIDIA** AMI. The launch template has **32 EFA interfaces** (primary `efa`, rest `efa-only`) and a cluster placement group. Label `nvidia.com/gpu.present=true`, taint `nvidia.com/gpu:NoSchedule`, 500 GiB gp3 |
| **Node group `xeon`** (optional) | `4× r8i.48xlarge` (1 network card, 1 EFA), AL2023 standard. User data **reserves 2 MiB hugepages** and enables the **static CPU Manager**. Taint `xpu-disagg.io/xeon-decode:NoSchedule` |
| **EFA security group** | All-traffic self ingress/egress, attached to **every EFA interface** of both node groups (cross-node-group GPU ↔ Xeon traffic). Both groups use **one subnet/AZ** (`efaAvailabilityZone`) |
| **NVIDIA device plugin** | Helm `0.20.2` |
| **EFA device plugin** | Helm `v0.5.35` (tolerates both taints) |
| **AWS Load Balancer Controller** | Built-in `albController` **v3.2.2** (the newest version bundled with its IAM policy in `aws-cdk-lib` 2.278.0; Terraform uses chart 3.7.1). IRSA |

## Usage

```bash
cd iac/cdk/eks
npm ci                       # or: npm install
npx cdk bootstrap aws://<account>/<region>    # once per account/region

# Review / edit settings in cdk.json "context", or override with -c:
npx cdk diff
npx cdk deploy \
  -c region=us-west-2 \
  -c availabilityZones=us-west-2a,us-west-2b,us-west-2c \
  -c efaAvailabilityZone=us-west-2b \
  -c endpointPublicAccessCidrs=203.0.113.0/24 \
  -c adminPrincipalArn=arn:aws:iam::<account>:role/<your-admin-role>

# kubeconfig (also printed as the ConfigureKubectl stack output)
aws eks update-kubeconfig --region us-west-2 --name xpu-disagg-infer
```

**Pick an AZ that offers both instance types** for `efaAvailabilityZone`:
```bash
aws ec2 describe-instance-type-offerings --location-type availability-zone \
  --filters Name=instance-type,Values=p5.48xlarge,r8i.48xlarge --region us-west-2 \
  --query 'InstanceTypeOfferings[].[InstanceType,Location]' --output text
```

### Context settings (`cdk.json`)

| Key | Default | Notes |
| :--- | :--- | :--- |
| `region`, `availabilityZones`, `efaAvailabilityZone` | `us-west-2`, `a/b/c`, `us-west-2a` | Explicit AZs, so `synth` needs no AZ lookups |
| `endpointPublicAccessCidrs` | `0.0.0.0/0` | **Restrict this** |
| `adminPrincipalArn` | empty | Extra cluster-admin access entry. The deploying identity also gets admin (`bootstrapClusterCreatorAdminPermissions`) |
| `gpuNodeCount`, `gpuNetworkCards` | `1`, `32` | `gpuNetworkCards` must match the instance type (p5.48xlarge = 32) |
| `gpuCapacityType`, `gpuCapacityReservationId` | `ON_DEMAND`, empty | p5 usually needs an ODCR or a Capacity Block (`CAPACITY_BLOCK`) |
| `enableXeonDecodeNodes`, `xeonNodeCount`, `xeonNetworkCards` | `true`, `4`, `1` | `false` for the GPU-decode variant |
| `xeonHugepages2MiCount` | `10240` (20 GiB) | EFA hugepages on Xeon nodes |

### Variants
| Variant | Context |
| :--- | :--- |
| CPU decode (default manifests) | defaults |
| GPU decode (`*-gpu-decode.yaml`) | `-c enableXeonDecodeNodes=false` |

## Implementation notes

* **GPU instance type is set in the launch template**, not in `instanceTypes`. `aws-cdk-lib` 2.278.0's internal GPU list (`p2/p3/g2/g3/g4`) predates p5, so its AMI/architecture validation would reject `p5.48xlarge` + `AL2023_x86_64_NVIDIA`, a combination EKS supports. EKS accepts the instance type from the launch template.
* **EFA interfaces are declared explicitly.** Unlike the Terraform module, CDK doesn't look up `maximum_network_cards`, so set `gpuNetworkCards` / `xeonNetworkCards` when you change instance types. Interfaces defined in a launch template must carry the security groups themselves: the cluster security group plus the EFA security group.
* `cdk synth` warns that the IRSA `OidcProvider` construct is deprecated in favor of `OidcProviderNative`. That warning comes from the built-in ALB controller and is harmless.

## Verify / next steps
Same as [iac/terraform/eks](../../terraform/eks/README.md#verify): check `nvidia.com/gpu`, `vpc.amazonaws.com/efa` and `hugepages-2Mi` on the nodes, then continue with [docs/deployment-guide.md](../../../docs/deployment-guide.md).

**Cost:** scale the node groups to 0 or `npx cdk destroy` when idle.
