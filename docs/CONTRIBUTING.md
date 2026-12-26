# Contributing to ChipGO

This guide covers the current release, v0.1.0. Development requires Git, Node.js 24.24.0, and Python 3.11+. Follow the source quick start from the repository root to install locked dependencies, download the PDF parser, and start the workbench. Prepare the platform's EDA environment before running a real design. [Source quick start](../README.md#run-the-desktop-application-from-source) · [Local EDA](en/EDA_ENVIRONMENT.md)

Start with the [code map](../ARCHITECTURE.md) to locate the package that owns a change. Run `npm run test:structure` from the repository root after editing workspace dependencies or module boundaries.

## Verify a change

From the root, run `python -m pip install -r desktop/lint-requirements.txt` followed by `npm run check`. It checks formatting and machine paths, builds the client, and runs Node and Python tests. From `desktop/`, use `npm run test:chipgo-api` to check the real Host, API, and bilingual workbench. For update changes, also run the update test below.

```bash
npx playwright test tests/update-popup.spec.js
```

| Platform | Where to verify EDA | Native install check |
| --- | --- | --- |
| Windows 11 x64 | Docker Desktop (Linux containers) | EXE, first launch, Docker toolchain, and doctor |
| Ubuntu 26.04 LTS Desktop x64 | Provisioned Linux toolchain | DEB, first launch, rootless Docker toolchain, and doctor |
| macOS Apple Silicon | Docker Desktop (Linux containers) | DMG, first launch, Docker toolchain, and doctor |

Run `python ../engine/chipgo_engine/tests/run_suite.py --require-iverilog --require-docker --require-pdk` from `desktop/` in a Linux execution environment with those tools installed. For implementation, acceptance, or recovery changes, use the no-model counter example and relevant scenarios. Record passes, skips, the platform, and tool and input identities. Use isolated profiles and the app API for workbench tests, and preserve existing acceptance evidence.

Set `PYTHONUTF8=1` when running source tests on Windows with a legacy code page. Verify each installer and toolchain on its target platform and record any unavailable platform in the PR.

## Submit a change

Keep PRs focused and include the intended behavior, test commands, and limits of verification. Update both READMEs and affected documentation for user-visible changes. Share only authorized evidence. Use a minimal RTL fixture and remove credentials, design IP, machine paths, and sensitive vendor logs.

Maintainers package and qualify the Windows, Ubuntu, and macOS installers. Before release, check version metadata, installer integrity records, and the corresponding qualification record. Contributions follow the MIT license, third-party notices, and code of conduct. [Release guide](en/RELEASING.md) · [License](../LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Code of conduct](CODE_OF_CONDUCT.md)
