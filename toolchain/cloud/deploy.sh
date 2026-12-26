#!/usr/bin/env bash
# Provision the locked ChipGO SSH execution toolchain on Ubuntu Server 26.04.
set -Eeuo pipefail

# BEGIN generated toolchain
version=0.1.0
registry=docker.io/ericyexuanzhe/chipgo-toolchain
runtime_sha=e8cf453d53d4d6c5cab910a0d8189ad0b578fd67ba853e902bf43bee20e48ef3
architecture=linux/amd64
orfs_id=sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
simulation=chipgo/orfs-simulation:v2
simulation_id=sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
orfs_manifest=sha256:4ddf1e5c5bdd17698f620ef7a8f28a2031e6b14b2ced24c607fa8faafb60741a
orfs_config=sha256:f6e82d86002f055ef833f6a8c7f4ec8cef4ea22e2dca7fa40967041d9c00bb31
simulation_manifest=sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
simulation_config=sha256:9878d528cc7873dcd53159ad3293868ba78501dedb8acdf573d48b7ee7985c47
orfs_ref=docker.io/ericyexuanzhe/chipgo-toolchain@sha256:ee88641037a1c8e3403203bdca2b6256bf44a7957fa26719c8463ba638d76f9d
simulation_ref=docker.io/ericyexuanzhe/chipgo-toolchain@sha256:155a324ef9cbf030c0eaa8aa6fdbf0c212df0bc10dabdcdb4e3703161a68fb19
environment=/OpenROAD-flow-scripts/env.sh
openroad=/OpenROAD-flow-scripts/tools/install/OpenROAD/bin/openroad
yosys=/OpenROAD-flow-scripts/tools/install/yosys/bin/yosys
klayout_cmd=klayout
liberty=/OpenROAD-flow-scripts/flow/platforms/nangate45/lib/NangateOpenCellLibrary_typical.lib
liberty_sha=8d540a4d4cf6d09d27c87ad067857a9c0c2eeb023ab7a56e058cd3113db4e9b1
drc=/OpenROAD-flow-scripts/flow/platforms/nangate45/drc/FreePDK45.lydrc
drc_sha=4e35cad6786f21c6e233fb606bea59bb44e1a12713008cf7367d65a1a3de2147
# END generated toolchain
release=$version
install_root=/usr/local/lib/chipgo
docker_shim=/usr/local/bin/docker

usage() {
    echo "Usage: sudo bash deploy.sh [--ssh-user LOGIN] [--version $release]"
}

fail() {
    echo "$*" >&2
    exit 1
}

ssh_user=
while (($#)); do
    case "$1" in
        --ssh-user)
            (($# >= 2)) || fail 'Missing SSH user'
            ssh_user=$2
            shift 2
            ;;
        --version) (($# >= 2)) || fail 'Missing version'; version=$2; shift 2 ;;
        --help|-h) usage; exit 0 ;;
        *) usage >&2; exit 2 ;;
    esac
done

[[ $EUID == 0 ]] || fail 'Run with sudo to install host dependencies and load the local Docker images.'
source /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 26.04 && $(uname -m) == x86_64 ]] ||
    fail 'This toolchain requires Ubuntu 26.04 LTS on x86_64.'
if [[ -n $ssh_user ]]; then
    [[ $ssh_user =~ ^[a-z_][a-z0-9_-]*$ ]] || fail 'Specify an existing non-root SSH login.'
    uid=$(id -u -- "$ssh_user") || fail 'Specify an existing non-root SSH login.'
    [[ $uid != 0 ]] || fail 'Specify an existing non-root SSH login.'
fi
if [[ -e $docker_shim || -L $docker_shim ]]; then
    [[ -f $docker_shim && ! -L $docker_shim ]] && grep -Fxq '# ChipGO Toolchain Docker shim' "$docker_shim" ||
        fail "An unrelated Docker command already exists at $docker_shim."
fi

[[ $version == "$release" ]] || fail 'Use the deploy script for the requested toolchain version.'

exec 9>/run/lock/chipgo-cloud-toolchain.lock
flock 9
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
packages=(ca-certificates openssl python3 libcrypt1 libffi8 libgmp10 libssl3t64 libyaml-0-2
    libqt5printsupport5t64 libqt5xml5t64 libqt5network5t64 libqt5svg5
    libqt5multimedia5 libqt5multimediawidgets5)
if ! command -v dockerd >/dev/null || [[ ! -x /usr/bin/docker ]]; then
    packages+=(docker.io)
fi
apt-get -q -o Acquire::Retries=3 update
apt-get -q -y -o Acquire::Retries=3 --no-install-recommends install "${packages[@]}"
systemctl enable --now docker.service

scratch=$(mktemp -d /var/tmp/chipgo-cloud.XXXXXXXX)
staged=
container=
cleanup() {
    if [[ -n $container ]]; then docker_local rm "$container" >/dev/null || true; fi
    rm -rf -- "$scratch"
    if [[ -n $staged ]]; then rm -rf -- "$staged"; fi
}
trap cleanup EXIT

docker_local() {
    env -u DOCKER_CONTEXT -u DOCKER_HOST /usr/bin/docker --host unix:///var/run/docker.sock "$@"
}

for ref in "$orfs_ref" "$simulation_ref"; do
    docker_local pull --platform "$architecture" "$ref"
done
docker_local tag "$simulation_ref" "$simulation"
bootstrap="$registry:sha256-$runtime_sha"
docker_local pull "$bootstrap"
# Use the pulled immutable ID for the copy, even if another process moves the tag.
bootstrap_id=$(docker_local image inspect --format '{{.Id}}' "$bootstrap")
container=$(docker_local create "$bootstrap_id" /unused)
docker_local cp "$container:/payload" "$scratch/ubuntu-runtime.tar"
printf '%s  %s\n' "$runtime_sha" "$scratch/ubuntu-runtime.tar" | sha256sum --check --status

install -d -m 755 "$install_root"
staged=$(mktemp -d "$install_root/.stage.XXXXXXXX")
tar --extract --file "$scratch/ubuntu-runtime.tar" --directory "$staged" --no-same-owner ./klayout
klayout=$staged/klayout
compat=$klayout/compat/usr
env QT_QPA_PLATFORM=offscreen LD_LIBRARY_PATH="$klayout:$compat/lib/x86_64-linux-gnu" \
    KLAYOUT_PYTHONHOME="$compat" RUBYLIB="$compat/lib/ruby/3.2.0:$compat/lib/x86_64-linux-gnu/ruby/3.2.0:$compat/lib/ruby/vendor_ruby" \
    "$klayout/klayout" -b -v

check_image() {
    local actual
    actual=$(docker_local image inspect "$1" --format '{{.Id}} {{.Os}}/{{.Architecture}}')
    [[ $actual == "$2 $architecture" || $actual == "$3 $architecture" || $actual == "$4 $architecture" ]] ||
        fail "Unexpected image identity for $1"
    [[ $(docker_local image inspect "${actual%% *}" --format '{{.Id}} {{.Os}}/{{.Architecture}}') == "$actual" ]] ||
        fail "Cannot resolve local image for $1"
    printf '%s' "${actual%% *}"
}
physical_local=$(check_image "$orfs_ref" "$orfs_id" "$orfs_manifest" "$orfs_config")
simulation_local=$(check_image "$simulation_ref" "$simulation_id" "$simulation_manifest" "$simulation_config")
docker_local run --rm --pull=never --platform "$architecture" --network none --entrypoint bash "$physical_local" -ec '
    source "$1"
    "$2" -V
    "$3" -version
    "$4" -v
    test -s "$FLOW_HOME/Makefile"
    printf "%s  %s\n" "$6" "$5" "$8" "$7" | sha256sum -c -
' probe "$environment" "$yosys" "$openroad" "$klayout_cmd" "$liberty" "$liberty_sha" "$drc" "$drc_sha"
docker_local run --rm --pull=never --platform "$architecture" --network none --entrypoint sh "$simulation_local" -ec '
    verilator --version > /tmp/verilator
    iverilog -V >/tmp/compiler 2>&1
    vvp -V >/tmp/runtime 2>&1
    grep -Eq "^Verilator ([5-9]|[1-9][0-9]+)\." /tmp/verilator
    compiler=$(sed -nE "s/^Icarus Verilog version ([0-9]+\.[0-9]+).*/\1/p" /tmp/compiler)
    runtime=$(sed -nE "s/^Icarus Verilog runtime version ([0-9]+\.[0-9]+).*/\1/p" /tmp/runtime)
    test "${compiler%%.*}" -ge 11 && test "$compiler" = "$runtime" || exit 1
    echo "module tb; initial #1 \$finish; endmodule" >/tmp/tb.sv
    verilator --lint-only --timing /tmp/tb.sv
    iverilog -g2012 -o /tmp/tb /tmp/tb.sv
    vvp /tmp/tb
'

target=$install_root/klayout-$version
link=$install_root/klayout
if [[ -e $link && ! -L $link ]]; then
    fail "The existing $link is a directory. Move it to a backup path before deploying."
fi
if [[ -e $target || -L $target ]]; then
    [[ -d $target && ! -L $target ]] && diff --recursive --no-dereference "$target" "$klayout" ||
        fail "The existing $target differs from the verified bundle."
else
    mv -T -- "$klayout" "$target"
fi
ln -s "klayout-$version" "$staged/link"
mv -Tf -- "$staged/link" "$link"

# Rootful Docker with all capabilities dropped cannot read a private bind mount
# as container UID 0. Match the SSH account only for the pinned ChipGO jobs.
printf '#!/usr/bin/env bash\n# ChipGO Toolchain Docker shim\nphysical=%q\nsimulator=%q\nalias_ref=%q\n' \
    "$physical_local" "$simulation_local" "$simulation" > "$staged/docker"
cat >> "$staged/docker" <<'DOCKER'
if [[ ${1:-} == run && $EUID != 0 ]]; then
    locked_image=false
    chipgo_run=false
    drops_capabilities=false
    explicit_user=false
    for arg in "$@"; do
        case "$arg" in
            "$physical"|"$simulator"|"$alias_ref") locked_image=true ;;
            *:/eda-container-watch.py:ro) chipgo_run=true ;;
            --cap-drop=ALL) drops_capabilities=true ;;
            --user|--user=*|-u|-u=*) explicit_user=true ;;
        esac
    done
    if $locked_image && $chipgo_run && $drops_capabilities && ! $explicit_user; then
        shift
        exec /usr/bin/docker run --user "$(id -u):$(id -g)" --env HOME=/tmp "$@"
    fi
fi
exec /usr/bin/docker "$@"
DOCKER
install -m 755 "$staged/docker" "$docker_shim"
printf '{"%s":"%s","%s":"%s"}\n' "$orfs_id" "$physical_local" "$simulation_id" "$simulation_local" > "$staged/ids"
install -m 644 "$staged/ids" "$install_root/docker-image-ids.json"

if [[ -n $ssh_user ]]; then
    usermod -aG docker "$ssh_user"
    runuser -u "$ssh_user" -- env -u DOCKER_CONTEXT -u DOCKER_HOST \
        "$docker_shim" --host unix:///var/run/docker.sock image inspect "$physical_local" >/dev/null
    home=$(getent passwd "$ssh_user" | cut -d: -f6)
    echo "Start a new SSH session as $ssh_user and use $home/chipgo-workspace as the remote workspace."
fi
echo "ChipGO Toolchain $version is ready. KLayout: $link"
