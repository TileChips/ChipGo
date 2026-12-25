#!/usr/bin/env bash
# Run only within the disposable disk being assembled by build-lima-release-guest.sh.
set -euo pipefail
export LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive SYSTEMD_OFFLINE=1
. /etc/os-release
[[ "$ID" == ubuntu && "$VERSION_ID" == 26.04 && -x /usr/local/lib/chipmind/klayout/klayout ]]

case "$(dpkg --print-architecture)" in
    amd64) native_repo=https://archive.ubuntu.com/ubuntu ;;
    arm64) native_repo=https://ports.ubuntu.com/ubuntu-ports ;;
    *) exit 2 ;;
esac
native=$(dpkg --print-architecture)
cat > /etc/apt/sources.list.d/ubuntu.sources <<EOF
Types: deb
URIs: $native_repo
Suites: resolute resolute-updates resolute-security
Components: main universe
Architectures: $native
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF

emulator=()
if [[ "$native" == arm64 ]]; then
    dpkg --add-architecture amd64
    cat > /etc/apt/sources.list.d/chipgo-amd64.sources <<'EOF'
Types: deb
URIs: https://archive.ubuntu.com/ubuntu
Suites: resolute resolute-updates resolute-security
Components: main universe
Architectures: amd64
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
    emulator=(qemu-user-static)
fi

policy=/usr/sbin/policy-rc.d
restore_policy=$(mktemp -d)
if [[ -e "$policy" || -L "$policy" ]]; then mv -- "$policy" "$restore_policy/original"; fi
restore() {
    rm -f -- "$policy" "$restore_policy/build-apt.conf"
    if [[ -e "$restore_policy/original" || -L "$restore_policy/original" ]]; then
        mv -- "$restore_policy/original" "$policy"
    fi
    rmdir -- "$restore_policy"
}
trap restore EXIT
printf '#!/bin/sh\nexit 101\n' > "$policy"
chmod 755 "$policy"

cat > "$restore_policy/build-apt.conf" <<'EOF'
#clear APT::Update::Post-Invoke-Success;
Acquire::Languages "none";
Acquire::IndexTargets::deb::DEP-11::DefaultEnabled "false";
Acquire::IndexTargets::deb::CNF::DefaultEnabled "false";
EOF
apt-get -q -c "$restore_policy/build-apt.conf" -o Acquire::Retries=3 update
apt-get -q -y --no-install-recommends -o Dpkg::Use-Pty=0 install \
    docker.io python3 openssh-server sudo sshfs uidmap \
    libqt5printsupport5t64:amd64 libqt5xml5t64:amd64 \
    libqt5network5t64:amd64 libqt5svg5:amd64 libqt5multimedia5:amd64 libqt5multimediawidgets5:amd64 \
    "${emulator[@]}"

install -d /etc/docker
printf '%s\n' '{"features":{"containerd-snapshotter":true}}' > /etc/docker/daemon.json
dockerd --validate --config-file=/etc/docker/daemon.json
# The Lima template configures socket ownership before it starts Docker.
systemctl --root=/ disable docker.service docker.socket
if [[ "$native" == amd64 ]]; then
    klayout_dir=/usr/local/lib/chipmind/klayout
    env "LD_LIBRARY_PATH=$klayout_dir:$klayout_dir/compat/usr/lib/x86_64-linux-gnu" QT_QPA_PLATFORM=offscreen "$klayout_dir/klayout" -b -v
else
    command -v qemu-x86_64-static >/dev/null
    test -x /lib64/ld-linux-x86-64.so.2
fi

install -d /usr/share/doc/chipmind-eda
{
    printf 'package\tversion\tsource_package\tsource_version\n'
    dpkg-query -W -f '${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' | LC_ALL=C sort
} > /usr/share/doc/chipmind-eda/guest-packages.tsv
apt-get clean
find /var/lib/apt/lists -maxdepth 1 -type f -delete
cloud-init clean --logs --seed --machine-id
rm -f /etc/ssh/ssh_host_*
find /var/log -type f -exec truncate --size=0 -- {} +
