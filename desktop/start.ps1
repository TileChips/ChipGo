$ErrorActionPreference = 'Stop'
Push-Location $PSScriptRoot
try {
    & npm.cmd start
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
