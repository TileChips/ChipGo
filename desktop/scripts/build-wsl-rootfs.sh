#!/usr/bin/env bash
# Assemble a clean Ubuntu WSL guest without starting a daemon on the build host.
set -euo pipefail

if [[ $# != 4 || $EUID != 0 || $(uname -m) != x86_64 ]]; then
    echo "Usage as root on Linux x86_64: $0 <Ubuntu-26.04.1-wsl-image> <pinned-KLayout-tar> <verified-ubuntu-runtime-tar> <new-output-directory>" >&2
    exit 2
fi

base=$(realpath -e -- "$1")
klayout=$(realpath -e -- "$2")
compat=$(realpath -e -- "$3")
output=$(realpath -m -- "$4")
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
mirror=${CHIPGO_UBUNTU_MIRROR:-https://archive.ubuntu.com/ubuntu}
security=${CHIPGO_UBUNTU_MIRROR:-https://security.ubuntu.com/ubuntu}
for origin in "$mirror" "$security"; do
    [[ "$origin" =~ ^https://[a-zA-Z0-9.-]+(/[a-zA-Z0-9._-]+)*$ ]]
done
[[ ! -e "$output" && ! -L "$output" ]]
printf '%s  %s\n' '48d56724b5c8e60f24893e83e73bbb58c60b3ca22fba3da977075420acd54104' "$base" | sha256sum --check --status

scratch=$(mktemp -d /var/tmp/chipgo-wsl-build.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
root=$scratch/root
mkdir "$root"
echo 'Extracting the signed Canonical base'
tar --extract --file "$base" --directory "$root" --numeric-owner

# Replace DNS only for build-time package retrieval. Never persist the
# builder's resolver or mount its device, runtime or service directories.
if [[ -e "$root/etc/resolv.conf" || -L "$root/etc/resolv.conf" ]]; then
    mv -- "$root/etc/resolv.conf" "$scratch/original-resolv"
fi
cat /etc/resolv.conf > "$root/etc/resolv.conf"
policy=$root/usr/sbin/policy-rc.d
[[ ! -e "$policy" && ! -L "$policy" ]]
printf '#!/bin/sh\nexit 101\n' > "$policy"
chmod 755 "$policy"
in_guest() {
    unshare --mount --pid --fork --mount-proc="$root/proc" chroot "$root" /usr/bin/env -i \
        PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
        HOME=/root LANG=C.UTF-8 DEBIAN_FRONTEND=noninteractive SYSTEMD_OFFLINE=1 "$@"
}

echo 'Installing Docker and KLayout dependencies from signed Ubuntu repositories'
cat > "$root/tmp/chipgo-build.list" <<EOF
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $mirror resolute main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $mirror resolute-updates main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] $security resolute-security main universe
EOF
apt() {
    in_guest apt-get -q -o Acquire::Languages=none -o Acquire::Retries=3 \
        -o Dir::Etc::sourcelist=/tmp/chipgo-build.list -o Dir::Etc::sourceparts=- "$@"
}
apt update
apt -y --no-install-recommends -o Dpkg::Use-Pty=0 install \
    docker.io python3 ca-certificates \
    libqt5printsupport5t64 libqt5xml5t64 \
    libqt5network5t64 libqt5svg5 libqt5multimedia5 libqt5multimediawidgets5
rm -- "$policy" "$root/etc/resolv.conf" "$root/tmp/chipgo-build.list"
if [[ -e "$scratch/original-resolv" || -L "$scratch/original-resolv" ]]; then
    mv -- "$scratch/original-resolv" "$root/etc/resolv.conf"
fi

echo 'Checking the guest Docker configuration and pinned KLayout'
# The imported guest runs unattended and its EDA containers use --network none.
rm -f -- "$root/etc/wsl-distribution.conf"
cat > "$root/etc/wsl.conf" <<'EOF'
[boot]
systemd=true

[interop]
appendWindowsPath=false

[user]
default=root
EOF
install -d "$root/etc/docker"
cat > "$root/etc/docker/daemon.json" <<'EOF'
{
  "features": {"containerd-snapshotter": true},
  "bridge": "none",
  "iptables": false,
  "ip6tables": false,
  "ip-forward": false,
  "ip-masq": false
}
EOF
systemctl --root="$root" enable docker.service
systemctl --root="$root" is-enabled docker.service
in_guest dockerd --validate --config-file=/etc/docker/daemon.json
in_guest docker --version
in_guest python3 --version

klayout_dir=/usr/local/lib/chipmind/klayout
python3 "$scripts/extract-pinned-klayout.py" "$klayout" "$root$klayout_dir"
bash "$scripts/stage-klayout-compat.sh" "$compat" "$root$klayout_dir/compat"
klayout_env=("LD_LIBRARY_PATH=$klayout_dir:$klayout_dir/compat/usr/lib/x86_64-linux-gnu" "KLAYOUT_PYTHONHOME=$klayout_dir/compat/usr" "RUBYLIB=$klayout_dir/compat/usr/lib/ruby/3.2.0:$klayout_dir/compat/usr/lib/x86_64-linux-gnu/ruby/3.2.0:$klayout_dir/compat/usr/lib/ruby/vendor_ruby" QT_QPA_PLATFORM=offscreen)
in_guest env "${klayout_env[@]}" "$klayout_dir/klayout" -b -v
cat > "$root/tmp/chipgo-gds-check.py" <<'PY'
import pya

layout = pya.Layout()
cell = layout.create_cell("CHIPGO_SMOKE")
layer = layout.layer(1, 0)
cell.shapes(layer).insert(pya.Box(0, 0, 1000, 1000))
layout.write("/tmp/chipgo-gds-check.gds")
loaded = pya.Layout()
loaded.read("/tmp/chipgo-gds-check.gds")
assert loaded.top_cell().name == cell.name
assert loaded.top_cell().bbox() == cell.bbox()
print("KLayout GDS round trip passed")
PY
gds_result=$(in_guest env "${klayout_env[@]}" "$klayout_dir/klayout" \
    -b -r /tmp/chipgo-gds-check.py)
printf '%s\n' "$gds_result"
grep -qx 'KLayout GDS round trip passed' <<< "$gds_result"
rm -- "$root/tmp/chipgo-gds-check.py" "$root/tmp/chipgo-gds-check.gds"
in_guest apt-get clean
find "$root/var/lib/apt/lists" -maxdepth 1 -type f -delete
find "$root/var/log" -type f -exec truncate --size=0 -- {} +
truncate --size=0 "$root/etc/machine-id"

# Record resolved Ubuntu versions separately for redistribution and rebuilds.
{
    printf 'package\tversion\tsource_package\tsource_version\n'
    in_guest dpkg-query -W -f '${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' | LC_ALL=C sort
} > "$scratch/wsl-ubuntu-packages.tsv"
staging=$(mktemp -d -- "$(dirname -- "$output")/.wsl-release.XXXXXXXX")
trap 'rm -rf -- "$scratch" "$staging"' EXIT
echo 'Writing the importable WSL filesystem'
digest=$(tar --create --file - --directory "$root" --numeric-owner --blocking-factor=128 . \
    | tee "$staging/wsl-rootfs.tar" | sha256sum)
cp -- "$scratch/wsl-ubuntu-packages.tsv" "$staging/"
printf '%s  wsl-rootfs.tar\n' "${digest%% *}" > "$staging/SHA256SUMS"
(cd -- "$staging" && sha256sum wsl-ubuntu-packages.tsv >> SHA256SUMS)
mv -T --no-clobber -- "$staging" "$output"
[[ ! -e "$staging" ]]
cat -- "$output/SHA256SUMS"
