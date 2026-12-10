output "cluster_name" {
  description = "EKS cluster name"
  value       = module.eks.cluster_name
}

output "region" {
  description = "AWS region"
  value       = var.region
}

output "configure_kubectl" {
  description = "Command to configure kubectl for this cluster"
  value       = "aws eks update-kubeconfig --region ${var.region} --name ${module.eks.cluster_name}"
}

output "efa_availability_zone" {
  description = "AZ / subnet hosting all EFA node groups"
  value       = { az = local.efa_az, subnet_id = module.vpc.private_subnets[local.efa_idx] }
}

output "vpc_id" {
  description = "VPC ID"
  value       = module.vpc.vpc_id
}
