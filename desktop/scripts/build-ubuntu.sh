#!/bin/bash
# Called inside the disposable Ubuntu build container by build-windows-ubuntu.ps1.
set -euo pipefail
[[ -f /source.tar && -d /out && -f /.dockerenv ]]
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get install -y --no-install-recommends ca-certificates curl git python3-pip xz-utils make g++ unzip
archive=node-v24.24.0-linux-x64.tar.xz
curl -fsSL --retry 3 "https://nodejs.org/dist/v24.24.0/$archive" -o "/tmp/$archive"
echo "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  /tmp/$archive" | sha256sum -c -
tar -xJf "/tmp/$archive" -C /usr/local --strip-components=1
cd desktop
npm ci
python3 -m pip download --require-hashes --no-deps --only-binary=:all: -r parser-requirements.txt --dest .runtime/parser-deps
node scripts/package-unix-setup.mjs --mode online --manifest ../toolchain/manifests/toolchain-linux-x64.json
cp .runtime/pack-linux-x64-online-*/ChipGO-*-linux-x64-online.deb /out/
