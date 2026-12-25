# Offline tool manuals

For the SSH execution toolchain on a cloud server, see the [cloud image and deployment guide](cloud/README.en.md).

The EDA toolchain version comes from `toolchainVersion` in [release-series.json](../desktop/harness/release-series.json). The SSH installer uses it for the version check and the KLayout directory. The separate `toolchainManifestVersion` must match the signed `appVersion` in both platform manifests. Change that pin only when replacing the signed manifests. The Docker images are pinned by digest in [orfs-lock.json](../desktop/eda/orfs-lock.json). From `desktop/`, run `npm run toolchain:sync` after changing the toolchain version or image lock.

The desktop workbench and the agent read the same versioned `chipmind-manuals.json`. Each manual has a stable ID, tool version, upstream URL and addressable chapters. The ChipGO usage chapters are bilingual. Reference tables retain the tools' native spellings and upstream descriptions.

To refresh the reference tables, make the base and simulation images from `desktop/eda/orfs-lock.json` available locally and run `python3 toolchain/refresh-manual-reference.py` from the checkout on a machine with Docker. The exporter queries both images by digest with networking disabled. Review the usage chapters when a tool version changes.

The existing `desktop/scripts/pack-toolchain.mjs` setup packer automatically adds the catalog when packing the full runtime component set. It checks the image IDs before signing. Windows and Ubuntu setup consume the signed catalog in online or offline mode. macOS fetches it during online Lima setup. Built-in manuals are installed under the versioned runtime directory. Imported documents and their searchable text live separately in the active desktop profile. The desktop reader displays original PDF pages. Agent queries return the indexed text.
