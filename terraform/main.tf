# ============================================================
# Terraform — OpenWebUI Powerhouse on GCloud
# Deploy: g2-standard-4 with L4 GPU in southamerica-east1 (SP)
# ============================================================

terraform {
  required_version = ">= 1.5"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
  zone    = var.zone
}

# --- Service Account ---
resource "google_service_account" "openwebui" {
  account_id   = "openwebui-${var.environment}"
  display_name = "OpenWebUI ${var.environment} Service Account"
}

# --- Firewall: HTTP/HTTPS access ---
resource "google_compute_firewall" "openwebui" {
  name    = "openwebui-${var.environment}-allow-web"
  network = "default"

  allow {
    protocol = "tcp"
    ports    = ["80", "443", "3000"]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["openwebui-${var.environment}"]
}

# --- Firewall: Internal traffic ---
resource "google_compute_firewall" "internal" {
  name    = "openwebui-${var.environment}-allow-internal"
  network = "default"

  allow {
    protocol = "tcp"
    ports    = ["11434", "8080", "8888"]
  }

  source_tags = ["openwebui-${var.environment}"]
  target_tags = ["openwebui-${var.environment}"]
}

# --- Persistent disk for Docker volumes ---
resource "google_compute_disk" "docker_data" {
  name = "openwebui-${var.environment}-docker-data"
  type = "pd-ssd"
  zone = var.zone
  size = var.disk_size_gb
}

# --- VM Instance ---
resource "google_compute_instance" "openwebui" {
  name         = "openwebui-${var.environment}"
  machine_type = var.machine_type
  zone         = var.zone

  tags = ["openwebui-${var.environment}", "gpu"]

  boot_disk {
    initialize_params {
      image = "ubuntu-2204-jammy-v20240126"
      size  = 30
      type  = "pd-ssd"
    }
  }

  # Attach persistent data disk
  attached_disk {
    source      = google_compute_disk.docker_data.id
    device_name = "docker-data"
  }

  # GPU accelerator
  guest_accelerator {
    type  = var.gpu_type
    count = var.gpu_count
  }

  # GPU driver installation
  scheduling {
    on_host_maintenance = "TERMINATE"
    automatic_restart   = true
  }

  metadata = {
    enable-oslogin        = "TRUE"
    startup-script        = <<-SCRIPT
      #!/bin/bash
      set -e

      # Mount data disk
      if ! mountpoint -q /mnt/docker-data; then
        mkdir -p /mnt/docker-data
        mount /dev/disk/by-id/google-docker-data /mnt/docker-data || {
          mkfs.ext4 /dev/disk/by-id/google-docker-data && mount /dev/disk/by-id/google-docker-data /mnt/docker-data
        }
        echo "/dev/disk/by-id/google-docker-data /mnt/docker-data ext4 defaults 0 0" >> /etc/fstab
      fi

      # Install Docker
      if ! command -v docker &>/dev/null; then
        curl -fsSL https://get.docker.com | bash
        systemctl enable --now docker
      fi

      # Install NVIDIA drivers + toolkit
      if ! command -v nvidia-smi &>/dev/null; then
        apt-get update && apt-get install -y nvidia-driver-545 nvidia-utils-545
        distribution="$$(. /etc/os-release;echo $$ID$$VERSION_ID)"
        curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | apt-key add -
        curl -fsSL "https://nvidia.github.io/libnvidia-container/$$distribution/libnvidia-container.list" | tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
        apt-get update && apt-get install -y nvidia-container-toolkit
        nvidia-ctk runtime configure --runtime=docker
        systemctl restart docker
      fi

      # Install Docker Compose plugin
      if ! command -v docker compose &>/dev/null; then
        apt-get install -y docker-compose-plugin
      fi

      # Set up data directories
      mkdir -p /mnt/docker-data/ollama /mnt/docker-data/open-webui /mnt/docker-data/searxng

      echo "Startup complete — ready for docker compose deployment"
    SCRIPT
  }

  network_interface {
    network = "default"
    access_config {
      # Ephemeral public IP
    }
  }

  service_account {
    email  = google_service_account.openwebui.email
    scopes = ["cloud-platform"]
  }

  depends_on = [google_compute_disk.docker_data]
}

# --- Outputs ---
output "instance_name" {
  value = google_compute_instance.openwebui.name
}

output "instance_zone" {
  value = google_compute_instance.openwebui.zone
}

output "public_ip" {
  value = google_compute_instance.openwebui.network_interface[0].access_config[0].nat_ip
}

output "connect_command" {
  value = "gcloud compute ssh openwebui-${var.environment} --zone ${var.zone}"
}

output "deploy_command" {
  value = "gcloud compute scp --recurse ${var.docker_compose_dir} openwebui-${var.environment}:~/hub-llm --zone ${var.zone} && gcloud compute ssh openwebui-${var.environment} --zone ${var.zone} -- 'cd ~/hub-llm && docker compose up -d'"
}
