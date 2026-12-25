#!/usr/bin/env bash
set -euo pipefail

# Keep the verified helper and its runtime until the installer finishes.
runtime=
download_installer() {
  local target=$1 directory=$2 archive digest
  runtime=$(mktemp -d "$directory/.bootstrap.XXXXXX")
  echo 'Preparing the ChipGO installer...' >&2
  curl -fsSL --retry 2 'https://raw.githubusercontent.com/TileChips/ChipGO/eb3708ef7b9ce4db050e063deb7be77751958af6/desktop/scripts/download-stable.mjs' -o "$runtime/download.mjs"
  digest=5985f095e9ffd67003f62c13c32173f76041dbb05a324825d4c359057b48978f
  if [[ "$(uname -s)" == Darwin ]]; then
    (cd "$runtime" && printf '%s  download.mjs\n' "$digest" | shasum -a 256 -c - >&2)
  else
    (cd "$runtime" && printf '%s  download.mjs\n' "$digest" | sha256sum -c - >&2)
  fi
  if command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)'; then
    node_bin=$(command -v node)
  else
    case "$target" in
      macos-arm64)
        archive=node-v22.23.2-darwin-arm64.tar.gz
        digest=61130f394c1630d211dd50aecc4353d379480f36d3ac913cd85dbba1aed585c6
        ;;
      linux-x64)
        archive=node-v22.23.2-linux-x64.tar.xz
        digest=d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307
        ;;
      *) return 1 ;;
    esac
    echo 'Downloading the temporary Node.js runtime...' >&2
    local options=-fsSL
    if [[ -t 2 ]]; then options=-fL; fi
    curl "$options" --retry 2 "https://nodejs.org/dist/v22.23.2/$archive" -o "$runtime/$archive"
    if [[ "$target" == macos-arm64 ]]; then
      (cd "$runtime" && printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c - >&2)
    else
      (cd "$runtime" && printf '%s  %s\n' "$digest" "$archive" | sha256sum -c - >&2)
    fi
    tar -xf "$runtime/$archive" -C "$runtime" --strip-components 1
    node_bin="$runtime/bin/node"
  fi
  name=$("$node_bin" "$runtime/download.mjs" "$target" "$directory")
}

install_macos() (
  [[ $(uname -m) == arm64 ]] || { echo 'This DMG requires Apple Silicon.' >&2; exit 1; }
  name=
  parent=/Applications
  if [[ ! -w "$parent" && ! -e "$parent/ChipGO.app" ]]; then
    parent="$HOME/Applications"
    mkdir -p "$parent"
  fi
  app="$parent/ChipGO.app"
  scratch=$(mktemp -d)
  volume="$scratch/volume"
  staging=
  lock=
  cleanup() {
    if [[ -n "$runtime" ]]; then rm -rf -- "$runtime"; fi
    if [[ -n "$staging" ]]; then
      if [[ -d "$staging/previous.app" && ! -e "$app" ]]; then
        mv "$staging/previous.app" "$app" || return 1
      fi
      rm -rf -- "$staging"
    fi
    if [[ -n "$lock" ]]; then rm -f -- "$lock"; fi
    if [[ -d "$volume" ]]; then
      hdiutil detach "$volume" -quiet 2>/dev/null || :
    fi
    # Never recursively remove a directory that might still be a mounted DMG.
    if [[ -n "$name" ]]; then rm -f -- "$scratch/$name"; fi
    rmdir "$volume" "$scratch" 2>/dev/null || :
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  download_installer macos-arm64 "$scratch"
  [[ "$name" =~ ^ChipGO-([0-9]+\.[0-9]+\.[0-9]+)-macOS-arm64\.dmg$ ]]
  version=${BASH_REMATCH[1]}
  echo "Verified $name (signed manifest and SHA-256)."
  echo 'Checking the macOS app signature...'
  mkdir "$volume"
  hdiutil attach -readonly -nobrowse -mountpoint "$volume" "$scratch/$name" -quiet
  source_app="$volume/ChipGO.app"
  codesign --verify --deep --strict "$source_app"
  plist="$source_app/Contents/Info.plist"
  [[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist") == "$version" &&
     $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist") == org.agenticeda.studio ]]

  install_lock="$HOME/Library/Caches/org.agenticeda.studio-install.lock"
  mkdir -p "$HOME/Library/Caches"
  shlock -f "$install_lock" -p "$$" || { echo 'A ChipGO installation is already running.' >&2; exit 1; }
  lock="$install_lock"
  executable='Contents/MacOS/ChipGO'
  if [[ ! -L "$app" ]] && cmp -s "$source_app/$executable" "$app/$executable" &&
      cmp -s "$source_app/Contents/_CodeSignature/CodeResources" "$app/Contents/_CodeSignature/CodeResources" && codesign --verify --deep --strict "$app"; then
    echo "ChipGO $version is already installed."
  else
    if [[ -e "$app" || -L "$app" ]]; then
      [[ ! -L "$app" && $(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist") == org.agenticeda.studio ]] ||
        { echo "Another application occupies $app." >&2; exit 1; }
      current=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")
      [[ "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Unrecognized installed version: $current" >&2; exit 1; }
      if [[ $(printf '%s\n' "$current" "$version" | sort -V | tail -1) != "$version" ]]; then
        echo "A newer version ($current) is installed." >&2; exit 1
      fi
      if pgrep -x 'ChipGO' >/dev/null; then echo 'Quit ChipGO before replacing the app.' >&2; exit 1; fi
    fi
    staging=$(mktemp -d "$parent/.chipgo-install.XXXXXX")
    echo 'Installing ChipGO...'
    ditto "$source_app" "$staging/candidate.app"
    codesign --verify --deep --strict "$staging/candidate.app"
    if [[ -d "$app" ]]; then mv "$app" "$staging/previous.app"; fi
    mv "$staging/candidate.app" "$app"
  fi
  resources="$app/Contents/Resources"
  echo 'Checking Docker and preparing the ChipGO tool images...'
  NODE_USE_ENV_PROXY=1 "$resources/host-runtime/node" "$resources/macos-eda/install.cjs"
  open "$app"
  "$node_bin" "$runtime/download.mjs" --installed
)

if [[ $(uname -s) == Darwin ]]; then
  install_macos
  exit
fi

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 || ! -r /etc/os-release ]]; then
  echo 'ChipGO requires Ubuntu 26.04 LTS Desktop x64.' >&2
  exit 1
fi
source /etc/os-release
if [[ ${ID:-} != ubuntu || ${VERSION_ID:-} != 26.04 ]]; then
  echo 'ChipGO requires Ubuntu 26.04 LTS Desktop x64.' >&2
  exit 1
fi

if ! command -v curl >/dev/null; then
  echo 'This command needs curl. You can also download the installer from GitHub Releases.' >&2
  exit 1
fi

directory=$(mktemp -d)
package=
cleanup_linux() {
  if [[ -n "$runtime" ]]; then rm -rf -- "$runtime"; fi
  if [[ -n "$package" ]]; then rm -f -- "$directory/$package"; fi
  rmdir -- "$directory"
}
trap cleanup_linux EXIT
download_installer linux-x64 "$directory"
[[ "$name" =~ ^ChipGO-[0-9]+\.[0-9]+\.[0-9]+-linux-x64-online\.deb$ ]]
package=$name
printf 'Verified %s (signed manifest and SHA-256).\n' "$package"
echo 'Installing ChipGO with APT...'
sudo apt install -y --reinstall "$directory/$package"
"$node_bin" "$runtime/download.mjs" --installed
if [[ -x /opt/chipgo/chipgo && -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" && $EUID -ne 0 ]]; then
  echo 'Opening ChipGO to check Docker and prepare the tool images...'
  nohup /opt/chipgo/chipgo </dev/null >/dev/null 2>&1 &
else
  echo 'Open ChipGO from the desktop to finish Docker setup.'
fi
