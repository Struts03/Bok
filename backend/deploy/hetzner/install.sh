#!/usr/bin/env bash
# Installerar Bok på en Ubuntu-server: Docker, brandvägg, .env med slumpade lösenord,
# Caddy för https, nattlig backup och kommandot `bok`. Kan köras igen utan att något skrivs över.
set -euo pipefail
umask 077
DIR=/opt/bok
B=$DIR/backend
[ -f /etc/bok.conf ] && . /etc/bok.conf
BOK_DOMAIN=${BOK_DOMAIN:-}

if [ ! -d "$DIR/.git" ]; then git clone --depth 1 https://github.com/Struts03/bok.git "$DIR"; fi

if ! docker compose version >/dev/null 2>&1; then
  apt-get update
  apt-get install -y docker.io docker-compose-v2 || curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

# Brandvägg: ssh, http och https. Appen och databasen syns bara på maskinen själv.
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443 >/dev/null
ufw --force enable >/dev/null

cd "$B"
if [ ! -f .env ]; then
  ip=$(curl -fsS --max-time 5 http://169.254.169.254/hetzner/v1/metadata/public-ipv4 || hostname -I | awk '{print $1}')
  domain=${BOK_DOMAIN:-${ip//./-}.sslip.io}
  cat > .env <<ENV
# Skapad av deploy/hetzner/install.sh. Ändra med kommandot bok (bok hjälp).
# TOKEN_ENC_KEY får inte bytas: då måste Fortnox kopplas om. Den ligger också i varje backup.
DOMAIN=$domain
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_OWNER_PASSWORD=$(openssl rand -hex 24)
APP_USER_PASSWORD=$(openssl rand -hex 24)
TOKEN_ENC_KEY=$(openssl rand -base64 32)
FORTNOX_CLIENT_ID=
FORTNOX_CLIENT_SECRET=
FORTNOX_REDIRECT_URI=https://$domain/oauth/fortnox/callback
FORTNOX_SERVICE_ACCOUNT=
SECURE_COOKIES=1
LEDGER=
LLM_PROVIDER=
ANTHROPIC_API_KEY=
OCR=
INBOUND_EMAIL_DOMAIN=
INBOUND_EMAIL_SECRET=
ENV
fi

ln -sf "$B/deploy/hetzner/bok" /usr/local/bin/bok
chmod 755 "$B/deploy/hetzner/bok"
mkdir -p /var/backups/bok
cat > /etc/cron.d/bok-backup <<'CRON'
# Backup av databas, underlag och .env varje natt kl 03.17. Sparas 14 dagar.
17 3 * * * root /usr/local/bin/bok backup >> /var/log/bok-backup.log 2>&1
CRON
chmod 644 /etc/cron.d/bok-backup

docker compose --profile https up -d --build
echo "Bok startad på https://$(grep '^DOMAIN=' .env | cut -d= -f2-)"
