#!/usr/bin/env bash
# Resolve and download the offline system package set into a private APT cache.
set -euo pipefail

if [[ $# != 2 || $(uname -m) != x86_64 ]]; then
    echo "Usage on Linux x86_64: $0 <ubuntu-base-26.04.1-base-amd64.tar.gz> <new-ubuntu-system-debs.tar>" >&2
    exit 2
fi
base=$(realpath -e -- "$1")
output=$(realpath -m -- "$2")
[[ ! -e "$output" && ! -L "$output" ]]
printf '%s  %s\n' 'a496a960472ce474a59590b8987d3a1135d3cbef1991f3b1abe8cacfea8bf85a' "$base" | sha256sum --check --status

scratch=$(mktemp -d /var/tmp/chipgo-ubuntu-debs.XXXXXXXX)
staged=$(mktemp -- "$(dirname -- "$output")/.ubuntu-debs.XXXXXXXX")
trap 'rm -rf -- "$scratch"; rm -f -- "$staged"' EXIT
mkdir -p "$scratch/lists/partial" "$scratch/archives/partial" "$scratch/payload" "$scratch/empty"
chmod 711 "$scratch"
tar --extract --to-stdout --file "$base" var/lib/dpkg/status > "$scratch/status"
cat > "$scratch/ubuntu.list" <<'EOF'
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu resolute main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://archive.ubuntu.com/ubuntu resolute-updates main universe
deb [signed-by=/usr/share/keyrings/ubuntu-archive-keyring.gpg] https://security.ubuntu.com/ubuntu resolute-security main universe
EOF
cat > "$scratch/apt.conf" <<EOF
Dir::Etc::Parts "$scratch/empty";
Dir::Etc::Main "/dev/null";
Dir::Etc::sourcelist "$scratch/ubuntu.list";
Dir::Etc::sourceparts "$scratch/empty";
Dir::Etc::preferences "/dev/null";
Dir::Etc::preferencesparts "$scratch/empty";
Dir::State "$scratch";
Dir::State::lists "$scratch/lists";
Dir::State::status "$scratch/status";
Dir::State::extended_states "$scratch/extended_states";
Dir::Cache "$scratch";
Dir::Cache::archives "$scratch/archives";
Acquire::Languages "none";
Acquire::Retries "3";
APT::Architecture "amd64";
EOF
apt() { APT_CONFIG="$scratch/apt.conf" apt-get "$@"; }
apt -q update
apt -q -y --download-only --reinstall --no-install-recommends install \
    rootlesskit uidmap slirp4netns fuse-overlayfs apparmor dbus-user-session iptables \
    libnftables1 libseccomp2 libcrypt1 libffi8 libgmp10 libssl3t64 libyaml-0-2 \
    libqt5printsupport5t64 libqt5xml5t64 libqt5network5t64 libqt5svg5 \
    libqt5multimedia5 libqt5multimediawidgets5

shopt -s nullglob
for file in "$scratch/archives/"*.deb; do
    name=$(dpkg-deb -f "$file" Package)
    arch=$(dpkg-deb -f "$file" Architecture)
    [[ "$name" =~ ^[a-z0-9][a-z0-9+.-]+$ && "$arch" =~ ^(amd64|all)$ ]]
    destination=$scratch/payload/${name}_${arch}.deb
    [[ ! -e "$destination" ]]
    mv -- "$file" "$destination"
done
files=("$scratch/payload/"*.deb)
[[ ${#files[@]} -gt 0 && ${#files[@]} -le 256 ]]
tar --create --file "$staged" --directory "$scratch/payload" --sort=name \
    --owner=0 --group=0 --numeric-owner --mtime=@0 -- "${files[@]##*/}"
mv -T --no-clobber -- "$staged" "$output"
[[ ! -e "$staged" ]]
sha256sum -- "$output"
