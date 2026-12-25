#!/usr/bin/env bash
# Build an offline-ready Lima guest disk on Linux.
set -euo pipefail

if [[ $# != 5 || $EUID != 0 ]]; then
    echo "Usage as root: $0 <amd64|arm64> <Ubuntu 26.04 cloud image> <pinned KLayout tar> <verified Ubuntu runtime tar> <new-output-directory>" >&2
    exit 2
fi

arch=$1
emulator=
case "$arch:$(uname -m)" in
    amd64:x86_64) base_sha=28e6cfe70a195c262710462f8047639f7948b48adcb4a3f1417fe1a53850ab6d ;;
    arm64:aarch64) base_sha=acb311a9343b123eab094ffd2bc21ba29dea96a39d40f24f0aff3feef1492a89 ;;
    arm64:x86_64)
        base_sha=acb311a9343b123eab094ffd2bc21ba29dea96a39d40f24f0aff3feef1492a89
        emulator=$(realpath -e -- "${CHIPGO_QEMU_AARCH64:?Set CHIPGO_QEMU_AARCH64 to the static AArch64 emulator}")
        [[ -x "$emulator" ]]
        ;;
    *) echo 'Use a Linux build host matching the guest architecture.' >&2; exit 2 ;;
esac
for program in qemu-img sgdisk growpart losetup e2fsck resize2fs blkid fstrim unshare python3; do
    command -v "$program" >/dev/null || { echo "Missing build command: $program" >&2; exit 2; }
done

base=$(realpath -e -- "$2")
klayout=$(realpath -e -- "$3")
compat=$(realpath -e -- "$4")
output=$(realpath -m -- "$5")
scripts=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
[[ ! -e "$output" && ! -L "$output" ]]

scratch=$(mktemp -d /var/tmp/chipgo-lima-build.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
staging=$(mktemp -d -- "$(dirname -- "$output")/.lima-release.XXXXXXXX")
trap 'rm -rf -- "$scratch" "$staging"' EXIT

python3 "$scripts/extract-pinned-klayout.py" "$klayout" "$scratch/klayout"
bash "$scripts/stage-klayout-compat.sh" "$compat" "$scratch/klayout/compat"
# Use native Linux storage for the backing file, including on WSL builders
# where the signed source may be on a Windows-mounted drive.
dd if="$base" of="$scratch/source.qcow2" bs=128K conv=fsync status=none
printf '%s  %s\n' "$base_sha" "$scratch/source.qcow2" | sha256sum --check --status
raw=$scratch/disk.raw
qemu-img convert -m 1 -T none -t none -f qcow2 -O raw "$scratch/source.qcow2" "$raw"
truncate --size=10G "$raw"
sgdisk --move-second-header "$raw"
growpart "$raw" 1

# The backing file and all mounts belong to this build and exist only in its
# private mount namespace. Never bind the builder's /dev, /run or /sys.
unshare --mount --propagation private bash -s -- "$scratch" "$staging" "$scripts" "$emulator" <<'BASH'
set -euo pipefail
scratch=$1
staging=$2
scripts=$3
emulator=$4
raw=$scratch/disk.raw
root=$scratch/root
mkdir "$root"
loop=$(losetup --find --show --partscan "$raw")
cleanup() {
    if mountpoint -q "$root/dev"; then umount "$root/dev"; fi
    if mountpoint -q "$root"; then umount "$root"; fi
    losetup --detach "$loop"
}
trap cleanup EXIT
part=${loop}p1
[[ $(losetup --noheadings --output BACK-FILE "$loop") == "$raw" ]]
[[ $(blkid -p -o value -s TYPE "$part") == ext4 ]]
[[ $(blkid -p -o value -s LABEL "$part") == cloudimg-rootfs ]]
e2fsck -f -p "$part" || [[ $? == 1 ]]
resize2fs "$part"
mount -o nosuid,nodev "$part" "$root"
mount -t tmpfs -o mode=0755,nosuid tmpfs "$root/dev"
mknod -m 666 "$root/dev/null" c 1 3
mknod -m 666 "$root/dev/zero" c 1 5
mknod -m 666 "$root/dev/random" c 1 8
mknod -m 666 "$root/dev/urandom" c 1 9

install -d "$root/usr/local/lib/chipmind"
cp -a -- "$scratch/klayout" "$root/usr/local/lib/chipmind/"
cp -- "$scripts/prepare-lima-guest.sh" "$root/tmp/chipgo-guest-prepare.sh"
printf 'chipgo-eda\n' > "$root/etc/hostname"
if [[ -e "$root/etc/resolv.conf" || -L "$root/etc/resolv.conf" ]]; then
    mv -- "$root/etc/resolv.conf" "$scratch/original-resolv"
fi
cat /etc/resolv.conf > "$root/etc/resolv.conf"
emulation=()
if [[ -n "$emulator" ]]; then
    emulation=(python3 "$scripts/run-arm64-guest-build.py" "$emulator")
fi
"${emulation[@]}" unshare --pid --fork --mount-proc="$root/proc" chroot "$root" /usr/bin/env -i \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    HOME=/root /bin/bash /tmp/chipgo-guest-prepare.sh
rm -- "$root/tmp/chipgo-guest-prepare.sh" "$root/etc/resolv.conf"
if [[ -e "$scratch/original-resolv" || -L "$scratch/original-resolv" ]]; then
    mv -- "$scratch/original-resolv" "$root/etc/resolv.conf"
fi
cp -- "$root/usr/share/doc/chipmind-eda/guest-packages.tsv" "$staging/"
fstrim --verbose "$root"
BASH

qemu-img convert -m 1 -c -T none -f raw -O qcow2 "$raw" "$staging/lima-guest.qcow2"
qemu-img check "$staging/lima-guest.qcow2"
(cd -- "$staging" && sha256sum lima-guest.qcow2 guest-packages.tsv > SHA256SUMS)
mv -T --no-clobber -- "$staging" "$output"
[[ ! -e "$staging" ]]
cat -- "$output/SHA256SUMS"
