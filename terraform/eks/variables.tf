################################################################################
# General
################################################################################

variable "region" {
  description = "AWS region. Must offer p5.48xlarge (and r8i.48xlarge when Xeon decode nodes are enabled) in the chosen EFA AZ."
  type        = string
  default     = "us-west-2"
}

variable "cluster_name" {
  description = "EKS cluster name"
  type        = string
  default     = "xpu-disagg-infer"
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version (1.37 is the latest in standard support as of 2026-12)"
  type        = string
  default     = "1.37"
}

variable "vpc_cidr" {
  description = "VPC CIDR. Private subnets are /19 (8k IPs each) because EFA nodes attach many interfaces."
  type        = string
  default     = "10.0.0.0/16"
}

variable "endpoint_public_access_cidrs" {
  description = "CIDRs allowed to reach the public EKS API endpoint. Restrict this to your network."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "tags" {
  description = "Tags applied to all resources"
  type        = map(string)
  default     = { Project = "xpu-disagg-infer" }
}

################################################################################
# EFA placement
################################################################################

variable "efa_availability_zone" {
  description = <<-EOT
    AZ for ALL EFA node groups (GPU + Xeon). EFA OS-bypass traffic only works within one subnet, so
    prefill and decode nodes must share a single subnet/AZ. Null = first AZ of the VPC. Check offerings:
    aws ec2 describe-instance-type-offerings --location-type availability-zone \
      --filters Name=instance-type,Values=p5.48xlarge,r8i.48xlarge --region <region>
  EOT
  type        = string
  default     = null
}

################################################################################
# System node group (EPP, Envoy, AI Gateway controller, LB controller, CoreDNS)
################################################################################

variable "system_instance_types" {
  description = "Instance types for the system node group. The llm-d EPP + tokenizer sidecar request ~12 vCPU / 16 GiB."
  type        = list(string)
  default     = ["m7i.4xlarge"]
}

variable "system_node_count" {
  description = "Number of system nodes"
  type        = number
  default     = 2
}

################################################################################
# GPU node group (prefill; also decode in the GPU-decode variant)
################################################################################

variable "gpu_instance_type" {
  description = "GPU instance type (EFA-capable). The manifests assume p5.48xlarge (8x H100, 32 EFA)."
  type        = string
  default     = "p5.48xlarge"
}

variable "gpu_node_count" {
  description = "Number of GPU nodes. 1 node = 8 GPUs = 4 prefill (+ 4 decode in the GPU-decode variant)."
  type        = number
  default     = 1
}

variable "gpu_capacity_reservation_id" {
  description = "Optional On-Demand Capacity Reservation ID (cr-...) for the GPU nodes. p5 capacity usually requires one."
  type        = string
  default     = null
}

variable "gpu_capacity_type" {
  description = "ON_DEMAND, SPOT or CAPACITY_BLOCK (EC2 Capacity Blocks for ML; also set gpu_capacity_reservation_id)"
  type        = string
  default     = "ON_DEMAND"
}

################################################################################
# Xeon decode node group (CPU-decode variant only)
################################################################################

variable "enable_xeon_decode_nodes" {
  description = "Create the Intel Xeon 6 decode node group (needed for the default CPU-decode variant; not for the GPU-decode variant)."
  type        = bool
  default     = true
}

variable "xeon_instance_type" {
  description = "Xeon decode instance type. Must be EFA-capable: r8i/r8id 48xlarge, 96xlarge or metal (24xlarge has no EFA)."
  type        = string
  default     = "r8i.48xlarge"
}

variable "xeon_node_count" {
  description = "Number of Xeon decode nodes (the manifests run one decode Pod per node, replicas: 4)."
  type        = number
  default     = 4
}

variable "xeon_hugepages_2mi_count" {
  description = <<-EOT
    Number of 2 MiB hugepages reserved on Xeon nodes at boot (EFA requires hugepages). The standard AL2023 AMI
    installs only the minimal EFA stack and does not reserve them; the accelerated (NVIDIA) AMI reserves them
    automatically (~41 GiB on p5.48xlarge). 10240 = 20 GiB.
  EOT
  type        = number
  default     = 10240
}

################################################################################
# Add-ons (Helm chart versions verified 2026-12)
################################################################################

variable "nvidia_device_plugin_chart_version" {
  description = "nvidia/k8s-device-plugin chart version"
  type        = string
  default     = "0.20.2"
}

variable "efa_device_plugin_chart_version" {
  description = "eks/aws-efa-k8s-device-plugin chart version"
  type        = string
  default     = "v0.5.35"
}

variable "aws_lb_controller_chart_version" {
  description = "eks/aws-load-balancer-controller chart version (required for the NLB annotations of the EnvoyProxy)"
  type        = string
  default     = "3.7.1"
}
