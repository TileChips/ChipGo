# ChipGO EDA image

[Dockerfile](Dockerfile) builds one Linux amd64 image for physical implementation, simulation, DRC and LVS. It uses the upstream ORFS binaries, KLayout and process libraries as shipped. A build stage compiles Verilator 5.040 and Icarus Verilog 13.0 from verified upstream sources. Only the installed simulator files and licenses enter the final stage.

## Run locally

Start Docker in Linux container mode. Trusted engine scripts use the packaged Python runtime or Python 3.11+ with pip for development. Isolated jobs use separate containers from the same image. They have no Docker socket.

Run these commands from the repository root with Node.js 24.24.0.

| Goal | Command |
| --- | --- |
| Pull the verified release from [Docker Hub](https://hub.docker.com/r/chipgo/chipgo-toolchain) | `npm run runtime -- pull` |
| Run the Desktop toolchain check | `npm run toolchain:check -w desktop` |
| Build from the pinned ORFS base and use the result locally | `npm run runtime -- build` |
| Select an existing local image | `npm run runtime -- use --image sha256:…` |
| Check Nangate45, SKY130HD and GF180MCU-C offline | `npm run runtime -- check` |
| Measure local Docker image lookup | `npm run perf:runtime` |

A local build uses `chipgo/chipgo-toolchain:local` and leaves the release tags alone. The build takes the Dockerfile on stdin to exclude source and user data. For a manual build use `docker build --platform linux/amd64 -t chipgo/chipgo-toolchain:local toolchain`. Use `docker image inspect chipgo/chipgo-toolchain:local --format '{{.Id}}'` to obtain the full ID for `use`. A local rebuild can have a different ID from the published image.

## Select or transfer an image

`build`, `use`, `pull` and `import` verify the image and all three PDK profiles before atomically writing `desktop/.runtime/eda-runtime.json`. Pass `--manifest PATH` to write or check another file. Desktop reads `CHIPGO_RUNTIME_MANIFEST` (absolute path), the profile's `eda-environment/runtime.json`, then the source file or packaged `eda-setup/eda-runtime.json`. An invalid or unavailable selection stops setup. Without a manifest, packaged Desktop offers **Pull from Docker Hub** and **Build locally** on first launch. Restart with `--choose-image` to change the remembered selection. For unattended Desktop runs use `CHIPGO_EDA_IMAGE_SOURCE=pull` or `CHIPGO_EDA_IMAGE_SOURCE=build`. The local build can reuse a verified image when its Dockerfile and Docker endpoint match.

From source, `npm run setup` reuses the selected image or prepares the pinned release. Choose `npm run setup -- --pull-image` or `npm run setup -- --build-image` at install time. Use `npm run runtime -- pull` or `npm run runtime -- build` to switch later without reinstalling dependencies. Use `npm run runtime -- build --no-cache` for a fresh build. Restart Desktop to use the new selection. Unset `CHIPGO_RUNTIME_MANIFEST` before switching or pass `--manifest PATH` to the runtime command to specify the output.

For a manual pull, read the immutable reference from [the image lock](../engine/chipgo_engine/orfs-lock.json) at the repository root. The `latest` tag can move. `CHIPGO_EDA_REPOSITORY` accepts a Docker Hub mirror in `namespace/name` form with the same locked manifest.

```sh
IMAGE_REF=$(node -p "require('./engine/chipgo_engine/orfs-lock.json').image")
docker pull --platform linux/amd64 "$IMAGE_REF"
```

Use `export` on the source machine and `import` on the destination. Supply the trusted archive hash and image ID on the destination.

```sh
npm run runtime -- export --archive chipgo-eda.tar
npm run runtime -- import --archive chipgo-eda.tar --sha256 "$ARCHIVE_SHA256" --image "$IMAGE_ID"
```

Set `ARCHIVE_SHA256` and `IMAGE_ID` from the trusted export output. For `npm run runtime -- pull --ref "$IMAGE_REF" --image "$IMAGE_ID"`, set `IMAGE_REF` to a repository pinned by digest and `IMAGE_ID` to the expected local ID including `sha256:`. A registry digest and a Docker local ID identify different objects. The default target is `linux/amd64`. For an independently verified native ARM64 build, pass `--platform linux/arm64` with `use`, `import` or `pull`. Desktop selects a native image when available and can run the amd64 image under emulation on Apple Silicon.

## Maintain the release

Run the [EDA image workflow](../.github/workflows/eda-image.yml) manually to build and test Nangate45, SKY130HD and GF180MCU-C. Publication is off by default. Configure the `DOCKERHUB_USERNAME` Actions variable and `DOCKERHUB_TOKEN` secret with write access to `chipgo/chipgo-toolchain`. Bump `toolchainVersion` for each release. Enable `publish` on the organization's `main` branch to publish `v<toolchainVersion>` and `latest`. The job summary reports the immutable linux/amd64 manifest and config IDs. To check an existing publication, run `node toolchain/image-release.mjs "$IMAGE_REF"` with a digest reference.

Review the result, update `image` and `image_id` in the lock and replace the corresponding entry in `docker-identities.json`. Set `build.published` to `true` only after checking anonymous access. Sync the generated files and refresh the manuals before releasing Desktop. Each profile digest includes the manifest ID. Check that only the expected profile fields changed before updating the [regression fixtures](../desktop/tests/chipgo-regression.test.js). Ubuntu bootstrap layers use a separate Docker Hub repository, configurable with `CHIPGO_BOOTSTRAP_REPOSITORY=organization/repository`.

- [orfs-lock.json](../engine/chipgo_engine/orfs-lock.json) pins the release target and records the ORFS build base and simulator source hashes. [docker-identities.json](../engine/chipgo_engine/docker-identities.json) records the verified manifest and config IDs for this image.
- From `desktop/` run `npm run toolchain:sync`, followed by `npm run toolchain:sync -- --check`. This updates the Dockerfile, [SSH deployment](cloud/README.en.md) and bootstrap checksum. [Release settings](../desktop/src/runtime/release-series.json) keep the toolchain version independent of the signed bootstrap manifest version.
- With the published image available by digest, run `python3 toolchain/refresh-manual-reference.py` from the repository root. Review the bilingual usage chapters. Desktop packages `chipgo-manuals.json` with the engine and checks its image ID. Imported documents remain in the user's profile.

See [project toolchains](../docs/en/EDA_ENVIRONMENT.md#toolchain-profiles) for operator-managed ORFS versions and [the environment guide](../docs/en/EDA_ENVIRONMENT.md) for platform setup.
