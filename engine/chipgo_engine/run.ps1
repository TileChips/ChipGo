$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot '../../desktop/scripts/docker-engine.cjs') @args
exit $LASTEXITCODE
