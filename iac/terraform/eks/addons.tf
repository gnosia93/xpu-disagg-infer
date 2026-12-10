################################################################################
# Helm provider (authenticates with `aws eks get-token`; requires the AWS CLI)
################################################################################

provider "helm" {
  kubernetes = {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)
    exec = {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name, "--region", var.region]
    }
  }
}

################################################################################
# NVIDIA device plugin — advertises nvidia.com/gpu
# The EKS AL2023 NVIDIA AMI ships driver + container toolkit but NOT the device plugin.
################################################################################

resource "helm_release" "nvidia_device_plugin" {
  name       = "nvidia-device-plugin"
  repository = "https://nvidia.github.io/k8s-device-plugin"
  chart      = "nvidia-device-plugin"
  version    = var.nvidia_device_plugin_chart_version
  namespace  = "kube-system"

  # Chart defaults: node affinity on NFD labels OR nvidia.com/gpu.present=true (set on the GPU node group),
  # toleration for the nvidia.com/gpu taint. GFD/NFD stay disabled (not needed on EKS).
  values = [yamlencode({
    gfd = { enabled = false }
  })]

  depends_on = [module.eks]
}

################################################################################
# EFA device plugin — advertises vpc.amazonaws.com/efa
# Its DaemonSet only runs on instance types listed in supportedInstanceLabels (p5.48xlarge and
# r8i/r8id 48xlarge+ are included in v0.5.35).
################################################################################

resource "helm_release" "efa_device_plugin" {
  name       = "aws-efa-k8s-device-plugin"
  repository = "https://aws.github.io/eks-charts"
  chart      = "aws-efa-k8s-device-plugin"
  version    = var.efa_device_plugin_chart_version
  namespace  = "kube-system"

  values = [yamlencode({
    tolerations = [
      { key = local.gpu_taint.key, operator = "Exists", effect = "NoSchedule" },
      { key = local.xeon_taint.key, operator = "Exists", effect = "NoSchedule" },
    ]
  })]

  depends_on = [module.eks]
}

################################################################################
# AWS Load Balancer Controller — required by the EnvoyProxy NLB annotations
# (service.beta.kubernetes.io/aws-load-balancer-type: external) in manifests/aws-eks/
################################################################################

module "aws_lb_controller_pod_identity" {
  source  = "terraform-aws-modules/eks-pod-identity/aws"
  version = "~> 2.12"

  name                            = "${var.cluster_name}-aws-lbc"
  attach_aws_lb_controller_policy = true

  associations = {
    this = {
      cluster_name    = module.eks.cluster_name
      namespace       = "kube-system"
      service_account = "aws-load-balancer-controller"
    }
  }

  tags = var.tags
}

resource "helm_release" "aws_lb_controller" {
  name       = "aws-load-balancer-controller"
  repository = "https://aws.github.io/eks-charts"
  chart      = "aws-load-balancer-controller"
  version    = var.aws_lb_controller_chart_version
  namespace  = "kube-system"

  values = [yamlencode({
    clusterName = module.eks.cluster_name
    region      = var.region
    vpcId       = module.vpc.vpc_id
    serviceAccount = {
      create = true
      name   = "aws-load-balancer-controller"
    }
  })]

  depends_on = [module.eks, module.aws_lb_controller_pod_identity]
}
