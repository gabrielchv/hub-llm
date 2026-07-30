#!/usr/bin/env bash
# ============================================================
# migrate-to-gcloud.sh — Deploy OpenWebUI Powerhouse to GCloud
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

# ---- Config (override via env vars) ----
PROJECT_ID="${GCP_PROJECT_ID:-your-project-id}"
ZONE="${GCP_ZONE:-southamerica-east1-a}"
INSTANCE_NAME="${GCP_INSTANCE_NAME:-openwebui-prod}"
MACHINE_TYPE="${GCP_MACHINE_TYPE:-g2-standard-4}"
REMOTE_DIR="${REMOTE_DIR:-~/hub-llm}"

echo "=========================================="
echo "  OpenWebUI Powerhouse → GCloud Deploy"
echo "=========================================="

# ---- Step 1: Verify prerequisites ----
echo ""
echo "[1/5] Verifying prerequisites..."

command -v gcloud >/dev/null 2>&1 || { echo "❌ gcloud not found. Install: https://cloud.google.com/sdk/docs/install"; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "❌ Docker not found"; exit 1; }

# Check auth
if ! gcloud auth print-access-token &>/dev/null; then
    echo "🔑 Please authenticate:"
    gcloud auth login
fi

# Set project
gcloud config set project "$PROJECT_ID" 2>/dev/null || {
    echo "❌ Failed to set project. Verify project ID."
    exit 1
}
echo "   ✅ gcloud configured for project: $PROJECT_ID"

# ---- Step 2: Create/verify infrastructure ----
echo ""
echo "[2/5] Provisioning infrastructure..."

if gcloud compute instances describe "$INSTANCE_NAME" --zone "$ZONE" &>/dev/null; then
    echo "   ⚡ Instance already exists: $INSTANCE_NAME"
else
    echo "   🖥️  Creating instance: $INSTANCE_NAME (type: $MACHINE_TYPE, zone: $ZONE)"

    gcloud compute instances create "$INSTANCE_NAME" \
        --zone="$ZONE" \
        --machine-type="$MACHINE_TYPE" \
        --maintenance-policy=TERMINATE \
        --accelerator=type=nvidia-l4,count=1 \
        --image-family=ubuntu-2204-lts \
        --image-project=ubuntu-os-cloud \
        --boot-disk-size=30GB \
        --boot-disk-type=pd-ssd \
        --create-disk=auto-delete=no,name=openwebui-data,size=100GB,type=pd-ssd \
        --tags=http-server,https-server,openwebui \
        --metadata=enable-oslogin=TRUE

    echo "   📦 Opening firewall ports..."
    gcloud compute firewall-rules create "allow-openwebui" \
        --allow tcp:80,tcp:443,tcp:3000 \
        --source-ranges 0.0.0.0/0 \
        --target-tags openwebui 2>/dev/null || true

    echo "   ✅ Instance created"
fi

# ---- Step 3: Setup instance (Docker, GPU, data disk) ----
echo ""
echo "[3/5] Setting up instance..."

INSTANCE_CMD="gcloud compute ssh $INSTANCE_NAME --zone $ZONE --tunnel-through-iap --command"

# Format and mount data disk if not already done
$INSTANCE_CMD 'bash -c "
    set -e
    # Mount data disk
    DATA_DISK=\$(lsblk -dp -o NAME | grep -v nvme0n1 | grep nvme || lsblk -dp -o NAME | grep sdb || echo \"\")
    if [ -n \"\$DATA_DISK\" ] && ! mountpoint -q /mnt/docker-data; then
        sudo mkdir -p /mnt/docker-data
        sudo mount \"\$DATA_DISK\" /mnt/docker-data 2>/dev/null || {
            sudo mkfs.ext4 \"\$DATA_DISK\"
            sudo mount \"\$DATA_DISK\" /mnt/docker-data
        }
        echo \"\$DATA_DISK /mnt/docker-data ext4 defaults 0 0\" | sudo tee -a /etc/fstab
    fi

    # Install Docker if needed
    if ! command -v docker &>/dev/null; then
        curl -fsSL https://get.docker.com | sudo bash
        sudo systemctl enable --now docker
        sudo usermod -aG docker \$USER
    fi

    # Install Docker Compose plugin
    if ! docker compose version &>/dev/null; then
        sudo apt-get update && sudo apt-get install -y docker-compose-plugin 2>/dev/null || true
    fi

    # Install NVIDIA drivers + container toolkit
    if ! command -v nvidia-smi &>/dev/null; then
        sudo apt-get update && sudo apt-get install -y nvidia-driver-545 nvidia-utils-545 2>/dev/null || true
        distribution=\$(. /etc/os-release; echo \$ID\$VERSION_ID)
        curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo apt-key add - 2>/dev/null || true
        curl -fsSL \"https://nvidia.github.io/libnvidia-container/\$distribution/libnvidia-container.list\" | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
        sudo apt-get update && sudo apt-get install -y nvidia-container-toolkit 2>/dev/null || true
        sudo nvidia-ctk runtime configure --runtime=docker 2>/dev/null || true
        sudo systemctl restart docker 2>/dev/null || true
    fi

    # Create persistent storage directories
    sudo mkdir -p /mnt/docker-data/ollama /mnt/docker-data/open-webui /mnt/docker-data/searxng
" 2>&1' || echo "   ⚠️  Some setup steps may need a reboot (NVIDIA drivers)"

echo "   ✅ Instance setup complete"

# ---- Step 4: Copy project files ----
echo ""
echo "[4/5] Copying project files to instance..."

# Create remote directory
gcloud compute ssh "$INSTANCE_NAME" --zone "$ZONE" --tunnel-through-iap --command "mkdir -p $REMOTE_DIR"

# Rsync project files (exclude terraform, scripts, nginx — deploy separately)
gcloud compute scp --recurse \
    "$PROJECT_DIR/docker-compose.yml" \
    "$PROJECT_DIR/.env" \
    "$PROJECT_DIR/searxng-settings.yml" \
    "$PROJECT_DIR/open-webui" \
    "$INSTANCE_NAME:$REMOTE_DIR/" \
    --zone "$ZONE" \
    --tunnel-through-iap 2>/dev/null || {
    # Fallback: scp individual files
    echo "   ⚠️  Recursive copy failed, trying individual files..."
    for f in docker-compose.yml .env searxng-settings.yml; do
        gcloud compute scp "$PROJECT_DIR/$f" "$INSTANCE_NAME:$REMOTE_DIR/" --zone "$ZONE" --tunnel-through-iap 2>/dev/null || true
    done
}

echo "   ✅ Files copied"

# ---- Step 5: Deploy ----
echo ""
echo "[5/5] Deploying with docker compose..."

gcloud compute ssh "$INSTANCE_NAME" --zone "$ZONE" --tunnel-through-iap --command "
    set -e
    cd $REMOTE_DIR

    # Create Docker volumes pointing to persistent disk
    docker volume create --driver local --opt type=none --opt device=/mnt/docker-data/ollama --opt o=bind ollama-data 2>/dev/null || true
    docker volume create --driver local --opt type=none --opt device=/mnt/docker-data/open-webui --opt o=bind open-webui-data 2>/dev/null || true
    docker volume create --driver local --opt type=none --opt device=/mnt/docker-data/searxng --opt o=bind searxng-data 2>/dev/null || true

    # Pull latest images
    docker compose pull 2>/dev/null || true

    # Start services
    docker compose up -d

    echo ''
    echo '✅ OpenWebUI Powerhouse deployed!'
    echo '   🌐 http://localhost:3000 (or use the external IP)'
    echo ''
"

# Show connection info
EXTERNAL_IP=$(gcloud compute instances describe "$INSTANCE_NAME" --zone "$ZONE" --format='get(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null || echo "unknown")

echo "=========================================="
echo "  ✅ Deployment Complete!"
echo "=========================================="
echo ""
echo "  Instance:     $INSTANCE_NAME"
echo "  Zone:         $ZONE"
echo "  External IP:  $EXTERNAL_IP"
echo "  OpenWebUI:    http://$EXTERNAL_IP:3000"
echo ""
echo "  SSH:          gcloud compute ssh $INSTANCE_NAME --zone $ZONE --tunnel-through-iap"
echo "  Logs:         gcloud compute ssh $INSTANCE_NAME --zone $ZONE -- 'cd $REMOTE_DIR && docker compose logs -f'"
echo "  Update:       gcloud compute ssh $INSTANCE_NAME --zone $ZONE -- 'cd $REMOTE_DIR && docker compose pull && docker compose up -d'"
echo ""
echo "  ⚡ For SSL setup, run: sudo certbot --nginx -d your-domain.com"
echo ""
