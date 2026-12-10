# iac/terraform/eks: EKS Cluster for xpu-disagg-infer

Creates the Amazon EKS cluster that `manifests/aws-eks/` expects, including the GPU and EFA device plugins. An equivalent AWS CDK (TypeScript) version is in [`iac/cdk/eks`](../../cdk/eks/README.md); use one or the other.

> **Verified (2026-12):** `terraform validate` passes, and `terraform test` with mock providers plans both variants (CPU decode and GPU decode). It has **not been applied** to a real AWS account. Versions: Terraform ≥ 1.5.7, AWS provider 6.x, Helm provider 3.x, `terraform-aws-modules/eks` 21.30, `vpc` 6.9, `eks-pod-identity` 2.12.

## What it creates

| Component | Details |
| :--- | :--- |
| **VPC** | 3 AZs, `/19` private subnets + NAT gateway (EFA nodes get no public IP), public subnets for the NLB |
| **EKS** | Kubernetes `1.37`, add-ons: VPC CNI, CoreDNS, kube-proxy, Pod Identity Agent |
| **Node group `system`** | `2× m7i.4xlarge`, AL2023 standard. Runs the llm-d EPP + tokenizer, Envoy, AI Gateway, LB controller, CoreDNS |
| **Node group `gpu`** | `p5.48xlarge`, **AL2023 NVIDIA** AMI (driver, container toolkit, EFA kmod, hugepages reserved at boot). EFA on all 32 network cards (primary `efa`, rest `efa-only`) + cluster placement group. Label `nvidia.com/gpu.present=true`, taint `nvidia.com/gpu:NoSchedule`, 500 GiB gp3 root volume |
| **Node group `xeon`** (optional) | `4× r8i.48xlarge`, AL2023 standard AMI (minimal EFA stack). EFA + placement group, **2 MiB hugepages reserved in user data**, **static CPU Manager**, taint `xpu-disagg.io/xeon-decode:NoSchedule` |
| **EFA networking** | Both EFA node groups in **one subnet/AZ** (EFA OS-bypass is single-subnet), **all-traffic self rules** on the shared node security group so GPU ↔ Xeon EFA traffic crosses node groups |
| **NVIDIA device plugin** | Helm `nvidia/nvidia-device-plugin` `0.20.2`. The AL2023 NVIDIA AMI doesn't include it |
| **EFA device plugin** | Helm `eks/aws-efa-k8s-device-plugin` `v0.5.35` (tolerates both taints) |
| **AWS Load Balancer Controller** | Helm `eks/aws-load-balancer-controller` `3.7.1` + Pod Identity IAM role. Required by the EnvoyProxy NLB annotations |

## Usage

```bash
cd iac/terraform/eks
cp terraform.tfvars.example terraform.tfvars   # edit region, AZ, CIDRs, capacity reservation
terraform init
terraform plan
terraform apply

# kubeconfig
$(terraform output -raw configure_kubectl)
```

Requirements: AWS credentials with EKS/EC2/IAM/VPC permissions, the AWS CLI (the Helm provider uses `aws eks get-token`), and **quota/capacity** for `p5.48xlarge` and `r8i.48xlarge`. p5 usually needs an On-Demand Capacity Reservation or an EC2 Capacity Block: set `gpu_capacity_reservation_id` (and `gpu_capacity_type = "CAPACITY_BLOCK"` for Capacity Blocks).

**Pick an AZ that offers both instance types** and set `efa_availability_zone`:
```bash
aws ec2 describe-instance-type-offerings --location-type availability-zone \
  --filters Name=instance-type,Values=p5.48xlarge,r8i.48xlarge --region us-west-2 \
  --query 'InstanceTypeOfferings[].[InstanceType,Location]' --output text
```

### Variants
| Variant | Settings |
| :--- | :--- |
| CPU decode (default manifests) | `enable_xeon_decode_nodes = true`, `xeon_node_count = 4`, `gpu_node_count = 1` |
| GPU decode (`*-gpu-decode.yaml`) | `enable_xeon_decode_nodes = false`, `gpu_node_count = 1` (8 GPUs = 4 prefill + 4 decode) |

## Verify

```bash
# GPUs, EFA devices and hugepages advertised per node
kubectl get nodes -L xpu-disagg.io/pool -o custom-columns=\
'NAME:.metadata.name,POOL:.metadata.labels.xpu-disagg\.io/pool,GPU:.status.allocatable.nvidia\.com/gpu,EFA:.status.allocatable.vpc\.amazonaws\.com/efa,HUGEPAGES:.status.allocatable.hugepages-2Mi'

kubectl get ds -n kube-system | grep -E 'nvidia|efa'
kubectl get deploy -n kube-system aws-load-balancer-controller
```
Expected: `gpu` nodes report `GPU 8`, `EFA 32` and ~41 GiB hugepages. `xeon` nodes report `EFA` ≥ 1 and the hugepages from `xeon_hugepages_2mi_count`.

## Next steps
Continue with [docs/deployment-guide.md](../../../docs/deployment-guide.md) from Step 0. EFA prerequisites §3.2–3.4 of [docs/nixl-libfabric-efa-guide.md](../../../docs/nixl-libfabric-efa-guide.md) are already covered by this stack. The pool manifests in `manifests/aws-eks/` carry the matching tolerations and `hugepages-2Mi` requests.

## Notes
* **Cost:** `p5.48xlarge` and `4× r8i.48xlarge` are expensive. Scale the node groups to 0 (`gpu_node_count = 0`, `xeon_node_count = 0`) or `terraform destroy` when idle.
* **State:** no remote backend is configured. Add an S3 backend for team use.
* **DRA:** AWS recommends the NVIDIA DRA driver for new K8s ≥ 1.34 deployments. This repo uses the device plugin because the manifests request `nvidia.com/gpu` / `vpc.amazonaws.com/efa` extended resources.
* **API endpoint:** restrict `endpoint_public_access_cidrs` (the default `0.0.0.0/0` is open).
