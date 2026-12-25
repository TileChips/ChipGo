$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot '../scripts/docker-engine.cjs') @args
exit $LASTEXITCODE
