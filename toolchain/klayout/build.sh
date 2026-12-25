#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")" && pwd)"
target="${1:?Provide an empty build directory}"
git clone https://github.com/KLayout/klayout.git "$target"
git -C "$target" checkout --detach e71272c3b178105bd2a2f25af54673a7af7ed60d
git -C "$target" apply "$root/batched-parent-connections.patch"
if [[ "${2:-}" == "profile" ]]; then
  git -C "$target" apply "$root/diagnostic-timers.patch"
fi
cd "$target"
./build.sh -release -without-qtbinding -nolibgit2 -nolstream -option -j4
