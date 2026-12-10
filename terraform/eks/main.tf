provider "aws" {
  region = var.region
}

data "aws_availability_zones" "available" {
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

locals {
  azs     = slice(data.aws_availability_zones.available.names, 0, 3)
  efa_az  = coalesce(var.efa_availability_zone, local.azs[0])
  efa_idx = index(local.azs, local.efa_az)

  # Taints keep general workloads off the expensive nodes. The pool manifests carry matching tolerations.
  gpu_taint  = { key = "nvidia.com/gpu", value = "true", effect = "NO_SCHEDULE" }
  xeon_taint = { key = "xpu-disagg.io/xeon-decode", value = "true", effect = "NO_SCHEDULE" }

  root_volume = {
    xvda = {
      device_name = "/dev/xvda"
      ebs = {
        volume_size           = 500 # vLLM images (~10+ GB each) + model weights cache
        volume_type           = "gp3"
        throughput            = 500
        iops                  = 6000
        encrypted             = true
        delete_on_termination = true
      }
    }
  }
}

################################################################################
# VPC
################################################################################

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "~> 6.9"

  name = var.cluster_name
  cidr = var.vpc_cidr
  azs  = local.azs

  # Large private subnets: EFA nodes get one IP-bearing interface per node (the rest are efa-only),
  # but the VPC CNI still allocates Pod IPs from the node's subnet.
  private_subnets = [for k, v in local.azs : cidrsubnet(var.vpc_cidr, 3, k)]
  public_subnets  = [for k, v in local.azs : cidrsubnet(var.vpc_cidr, 8, k + 200)]

  # EFA nodes get no public IP (multiple interfaces), so private subnets + NAT are required.
  enable_nat_gateway = true
  single_nat_gateway = true

  public_subnet_tags  = { "kubernetes.io/role/elb" = 1 }
  private_subnet_tags = { "kubernetes.io/role/internal-elb" = 1 }

  tags = var.tags
}

################################################################################
# EKS
################################################################################

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "~> 21.30"

  name               = var.cluster_name
  kubernetes_version = var.kubernetes_version

  endpoint_public_access                   = true
  endpoint_public_access_cidrs             = var.endpoint_public_access_cidrs
  enable_cluster_creator_admin_permissions = true

  addons = {
    coredns = {}
    eks-pod-identity-agent = {
      before_compute = true
    }
    kube-proxy = {}
    vpc-cni = {
      before_compute = true # efa-only interfaces need VPC CNI >= v1.18.4 (latest add-on)
    }
  }

  vpc_id     = module.vpc.vpc_id
  subnet_ids = module.vpc.private_subnets

  # EFA OS-bypass traffic must be allowed node-to-node across ALL EFA node groups (GPU prefill <-> Xeon or
  # GPU decode). The per-node-group EFA security groups only cover nodes of the same group, so add
  # all-traffic self rules to the shared node security group.
  node_security_group_additional_rules = {
    efa_self_ingress = {
      description = "EFA: all traffic from nodes in this security group"
      protocol    = "-1"
      from_port   = 0
      to_port     = 0
      type        = "ingress"
      self        = true
    }
    efa_self_egress = {
      description = "EFA: all traffic to nodes in this security group"
      protocol    = "-1"
      from_port   = 0
      to_port     = 0
      type        = "egress"
      self        = true
    }
  }

  eks_managed_node_groups = merge(
    {
      system = {
        ami_type       = "AL2023_x86_64_STANDARD"
        instance_types = var.system_instance_types
        min_size       = 1
        max_size       = max(var.system_node_count, 3)
        desired_size   = var.system_node_count
        labels         = { "xpu-disagg.io/pool" = "system" }
      }

      gpu = {
        ami_type       = "AL2023_x86_64_NVIDIA" # NVIDIA driver, container toolkit, EFA kmod + hugepages reservation
        instance_types = [var.gpu_instance_type]
        capacity_type  = var.gpu_capacity_type
        min_size       = 0
        max_size       = max(var.gpu_node_count, 1)
        desired_size   = var.gpu_node_count
        subnet_ids     = [module.vpc.private_subnets[local.efa_idx]]

        enable_efa_support = true # EFA interfaces on all network cards (primary efa, rest efa-only) + placement group

        capacity_reservation_specification = var.gpu_capacity_reservation_id == null ? null : {
          capacity_reservation_target = { capacity_reservation_id = var.gpu_capacity_reservation_id }
        }

        labels = {
          "xpu-disagg.io/pool"     = "gpu"
          "nvidia.com/gpu.present" = "true" # Lets the NVIDIA device plugin DaemonSet schedule without NFD
        }
        taints                = { gpu = local.gpu_taint }
        block_device_mappings = local.root_volume
      }
    },
    var.enable_xeon_decode_nodes ? {
      xeon = {
        ami_type       = "AL2023_x86_64_STANDARD" # Includes the minimal EFA stack (kmod + rdma-core)
        instance_types = [var.xeon_instance_type]
        min_size       = 0
        max_size       = max(var.xeon_node_count, 1)
        desired_size   = var.xeon_node_count
        subnet_ids     = [module.vpc.private_subnets[local.efa_idx]]

        enable_efa_support = true

        labels                = { "xpu-disagg.io/pool" = "xeon-decode" }
        taints                = { xeon = local.xeon_taint }
        block_device_mappings = local.root_volume

        cloudinit_pre_nodeadm = [
          {
            # Runs before nodeadm starts kubelet, so kubelet reports hugepages-2Mi capacity.
            content_type = "text/x-shellscript"
            content      = <<-EOT
              #!/bin/bash
              set -euo pipefail
              echo ${var.xeon_hugepages_2mi_count} > /sys/kernel/mm/hugepages/hugepages-2048kB/nr_hugepages
            EOT
          },
          {
            # Static CPU Manager: exclusive cores for the Guaranteed-QoS decode Pod (VLLM_CPU_OMP_THREADS_BIND)
            content_type = "application/node.eks.aws"
            content      = <<-EOT
              ---
              apiVersion: node.eks.aws/v1alpha1
              kind: NodeConfig
              spec:
                kubelet:
                  config:
                    cpuManagerPolicy: static
            EOT
          }
        ]
      }
    } : {}
  )

  tags = var.tags
}
