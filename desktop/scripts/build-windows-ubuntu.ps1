# Run from the Windows checkout of the commit to ship. Both packages use HEAD.
$ErrorActionPreference = 'Stop'
function Invoke-BuildStep {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed ($LASTEXITCODE)" }
}
if ($env:OS -ne 'Windows_NT') { throw 'Run on Windows x64 with Docker Desktop in Linux container mode.' }
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$job = Join-Path $repo ('desktop/.runtime/release-' + [guid]::NewGuid().ToString('N'))
$output = Join-Path $job 'installers'
New-Item -ItemType Directory -Path $output | Out-Null
$archive = Join-Path $job 'source.tar'
Invoke-BuildStep 'docker' @('info','--format','{{.OSType}}')
Invoke-BuildStep 'git' @('-C',$repo,'archive','--format=tar','-o',$archive,'HEAD')
Invoke-BuildStep 'tar' @('-xf',$archive,'-C',$job)
Push-Location (Join-Path $job 'desktop')
try {
    Invoke-BuildStep 'npm.cmd' @('ci')
    Invoke-BuildStep 'python' @('-m','pip','download','--require-hashes','--no-deps','--only-binary=:all:','-r','parser-requirements.txt','--dest','.runtime/parser-deps')
    Invoke-BuildStep 'node' @('scripts/package-windows-setup.mjs','--mode','online','--manifest','../toolchain/manifests/toolchain-windows-x64.json')
    $exe = @(Get-ChildItem -Path '.runtime/pack-windows-*/output/ChipGO-*-windows-x64-online.exe')
    if ($exe.Count -ne 1) { throw 'Expected one verified NSIS package.' }
    Copy-Item -LiteralPath $exe[0].FullName -Destination $output
    Invoke-BuildStep 'docker' @('run','--rm','--platform=linux/amd64','-v',"${archive}:/source.tar:ro",'-v',"${output}:/out",
        'ubuntu@sha256:59ece4bf6b7ecc5850550e13c2703fd252715fa4b0108bddb402651f68274c4c',
        'bash','-ec','mkdir /build && cd /build && tar xf /source.tar && bash desktop/scripts/build-ubuntu.sh')
    Get-ChildItem -Path $output -File | Get-FileHash -Algorithm SHA256 | Format-List
    Write-Host "ChipGO installers in $output"
} finally { Pop-Location }
