variable "project_id" {
  description = "GCP Project ID"
  type        = string
  default     = "your-gcp-project-id"
}

variable "region" {
  description = "GCP region"
  type        = string
  default     = "southamerica-east1"  # São Paulo
}

variable "zone" {
  description = "GCP zone"
  type        = string
  default     = "southamerica-east1-a"
}

variable "machine_type" {
  description = "GCE machine type"
  type        = string
  default     = "g2-standard-4"  # 4 vCPU, 16GB RAM, 1 L4 GPU
}

variable "gpu_type" {
  description = "GPU accelerator type"
  type        = string
  default     = "nvidia-l4"
}

variable "gpu_count" {
  description = "Number of GPUs"
  type        = number
  default     = 1
}

variable "disk_size_gb" {
  description = "Boot disk size in GB"
  type        = number
  default     = 100
}

variable "disk_type" {
  description = "Boot disk type"
  type        = string
  default     = "pd-ssd"
}

variable "environment" {
  description = "Environment name (dev/prod)"
  type        = string
  default     = "prod"
}

variable "docker_compose_dir" {
  description = "Path to the local docker-compose directory"
  type        = string
  default     = "../"
}
