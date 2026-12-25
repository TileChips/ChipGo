#!/usr/bin/env bash
# Invoked by the macOS installer inside its dedicated Lima VM.
set -euo pipefail
source /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 26.04 && "$(dpkg --print-architecture)" == arm64 ]]
runtime=$1
digest=$2
guest_user=$3
[[ "$digest" =~ ^[0-9a-f]{64}$ ]]
id "$guest_user" >/dev/null
printf '%s  %s\n' "$digest" "$runtime" | sha256sum --check --status

# APT must obtain arm64 and amd64 packages from their respective Ubuntu mirrors.
dpkg --add-architecture amd64
cat > /etc/apt/sources.list.d/ubuntu.sources <<'APT'
Types: deb
URIs: https://ports.ubuntu.com/ubuntu-ports
Suites: resolute resolute-updates resolute-security
Components: main universe
Architectures: arm64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
APT
cat > /etc/apt/sources.list.d/chipgo-amd64.sources <<'APT'
Types: deb
URIs: https://archive.ubuntu.com/ubuntu
Suites: resolute resolute-updates resolute-security
Components: main universe
Architectures: amd64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
APT
export DEBIAN_FRONTEND=noninteractive
apt_options=(-o Acquire::Retries=3 -o Acquire::Languages=none -o Acquire::IndexTargets::deb::DEP-11::DefaultEnabled=false)
apt-get "${apt_options[@]}" update --error-on=any
apt-get "${apt_options[@]}" install -y --no-install-recommends docker.io docker-cli \
    libqt5printsupport5t64:amd64 libqt5xml5t64:amd64 libqt5network5t64:amd64 \
    libqt5svg5:amd64 libqt5multimedia5:amd64 libqt5multimediawidgets5:amd64 libcrypt1:amd64

install -d /usr/local/lib/chipgo
# Reuse the dedicated guest's verified tools when upgrading the original VM.
if [[ -d /usr/local/lib/chipmind/klayout && ! -L /usr/local/lib/chipmind &&
      ! -L /usr/local/lib/chipmind/klayout && ! -e /usr/local/lib/chipgo/klayout &&
      ! -L /usr/local/lib/chipgo/klayout ]]; then
    mv -T /usr/local/lib/chipmind/klayout /usr/local/lib/chipgo/klayout
    rmdir /usr/local/lib/chipmind 2>/dev/null || :
fi
tar --no-same-owner -xf "$runtime" -C /usr/local/lib/chipgo ./klayout
install -d /etc/docker /etc/systemd/system/docker.socket.d
printf '%s\n' '{"features":{"containerd-snapshotter":true}}' > /etc/docker/daemon.json
printf '[Socket]\nSocketUser=%s\n' "$guest_user" > /etc/systemd/system/docker.socket.d/chipgo.conf
dockerd --validate --config-file=/etc/docker/daemon.json
systemctl daemon-reload
systemctl enable docker.socket docker.service
systemctl restart docker.socket docker.service

# ChipGO drops Linux capabilities for its EDA containers. Run bind-mount
# consumers as the guest user who owns each frozen input and output directory.
cat > /usr/local/bin/docker <<'DOCKER'
#!/bin/sh
if [ "$1" = run ] && [ "$(id -u)" != 0 ]; then
    shift
    exec /usr/bin/docker run --user "$(id -u):$(id -g)" --env HOME=/tmp "$@"
fi
exec /usr/bin/docker "$@"
DOCKER
chmod 755 /usr/local/bin/docker
