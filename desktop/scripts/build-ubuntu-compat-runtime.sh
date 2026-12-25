#!/usr/bin/env bash
# Retain the audited KLayout binary while supplying its embedded language ABIs on Ubuntu 26.04.
set -euo pipefail

if [[ $# != 3 ]]; then
    echo "Usage: $0 <v1.10.5-ubuntu-runtime.tar> <v1.10.5-ubuntu-system-debs.tar> <new-ubuntu-runtime.tar>" >&2
    exit 2
fi
runtime=$(realpath -e -- "$1")
deps=$(realpath -e -- "$2")
output=$(realpath -m -- "$3")
[[ ! -e "$output" && ! -L "$output" ]]
printf '%s  %s\n' \
    '1284e1226a613cab19a4caa725c300468e1954ae639c5e685fa5b19ff4ae3a2c' "$runtime" \
    '4add79092e108b6d482ee4c57f24b975107db46593f998171e8eef4a8734c816' "$deps" | sha256sum --check --status

scratch=$(mktemp -d /var/tmp/chipgo-ubuntu-runtime.XXXXXXXX)
staged=$(mktemp -- "$(dirname -- "$output")/.ubuntu-runtime.XXXXXXXX")
trap 'rm -rf -- "$scratch"; rm -f -- "$staged"' EXIT
mkdir -p "$scratch/runtime" "$scratch/debs"
tar -xf "$runtime" -C "$scratch/runtime" --no-same-owner
tar -xf "$deps" -C "$scratch/debs" --no-same-owner
compat="$scratch/runtime/klayout/compat"
mkdir -- "$compat"

packages=(
    libpython3.12-minimal_amd64 libpython3.12-stdlib_amd64 libpython3.12t64_amd64
    libruby3.2_amd64 ruby3.2_amd64 ruby-rubygems_all rubygems-integration_all
)
for package in "${packages[@]}"; do
    dpkg-deb -x "$scratch/debs/$package.deb" "$compat"
done
test -f "$compat/usr/lib/x86_64-linux-gnu/libpython3.12.so.1.0"
test -f "$compat/usr/lib/x86_64-linux-gnu/libruby-3.2.so.3.2"
test -d "$compat/usr/lib/python3.12/encodings"
test -d "$compat/usr/lib/ruby/3.2.0"

tar --create --file "$staged" --directory "$scratch/runtime" --sort=name \
    --owner=0 --group=0 --numeric-owner --mtime=@0 -- .
mv -T --no-clobber -- "$staged" "$output"
[[ ! -e "$staged" ]]
sha256sum -- "$output"
