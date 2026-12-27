$ErrorActionPreference = 'Stop'

if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'ChipGO requires Windows 11 x64. Use the 64-bit PowerShell.'
}
$os = Get-CimInstance -ClassName Win32_OperatingSystem
if ($os.ProductType -ne 1 -or [int]$os.BuildNumber -lt 22000) {
    throw 'ChipGO requires Windows 11 x64.'
}
$directory = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('ChipGO-' + [guid]::NewGuid().ToString('N')))
$helper = Join-Path $directory.FullName 'download-stable.mjs'
function Save-VerifiedDownload([string]$Uri, [string]$Destination, [string]$Digest) {
    Invoke-WebRequest -UseBasicParsing -Uri $Uri -OutFile $Destination
    if ((Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash -ne $Digest) {
        throw "Download checksum mismatch: $(Split-Path -Leaf $Destination)"
    }
}
try {
    Write-Host 'Preparing the ChipGO installer...'
    Save-VerifiedDownload 'https://raw.githubusercontent.com/TileChips/ChipGO/2db7ff16a63c9a8e9d1ef2009588e8e7a7fc72e4/desktop/scripts/download-stable.mjs' $helper 'ccbdb139e4bc7c8153110f2455c11d67d960710af49c2616d1f1e3310cb5c3c2'
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($node) {
        & $node.Source -e 'process.exit(parseInt(process.versions.node, 10) < 22 ? 1 : 0)'
        if ($LASTEXITCODE -ne 0) { $node = $null }
    }
    if ($node) {
        $nodePath = $node.Source
    } else {
        Write-Host 'Downloading the temporary Node.js runtime...'
        $archive = Join-Path $directory.FullName 'node.zip'
        Save-VerifiedDownload 'https://nodejs.org/dist/v22.23.2/node-v22.23.2-win-x64.zip' $archive '1177b4137ba5adaa56354ae40f1080c7450e8ae09cecb47da459d1c52ac99f97'
        Expand-Archive -LiteralPath $archive -DestinationPath $directory.FullName
        $nodePath = Join-Path $directory.FullName 'node-v22.23.2-win-x64\node.exe'
    }
    # Node writes UTF-8 to pipes. Windows PowerShell otherwise decodes the
    # redirected progress bar with the console's legacy OEM code page.
    $previousEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        # Only a redirected helper tags progress. In a terminal Node draws the
        # progress bar directly. Errors still use stderr and stop installation.
        $prefix = '[progress] '
        $name = & $nodePath $helper windows-x64 $directory.FullName --powershell | ForEach-Object {
            if ($_.StartsWith($prefix, [StringComparison]::Ordinal)) { Write-Host ($_.Substring($prefix.Length)) }
            else { $_ }
        }
        if ($LASTEXITCODE -ne 0) { throw 'Could not verify and download the Windows installer.' }
        if ($name -isnot [string] -or $name -cnotmatch '^ChipGO-[0-9]+\.[0-9]+\.[0-9]+-windows-x64-online\.exe$') {
            throw 'Unexpected Windows installer filename.'
        }
    } finally {
        [Console]::OutputEncoding = $previousEncoding
    }
    $package = Join-Path $directory.FullName $name
    Write-Host "Verified $name (signed manifest and SHA-256)."
    Write-Progress -Activity 'Installing ChipGO' -Status 'Running the Windows installer' -PercentComplete -1
    try {
        $setup = Start-Process -FilePath $package -ArgumentList '/S', '--force-run' -Wait -PassThru
    } finally {
        Write-Progress -Activity 'Installing ChipGO' -Completed
    }
    if ($setup.ExitCode -ne 0) { throw "The installer exited with code $($setup.ExitCode)." }
    & $nodePath $helper --installed --powershell
    if ($LASTEXITCODE -ne 0) { throw 'Cannot display install confirmation.' }
    Write-Host 'ChipGO will check Docker and prepare its EDA image. Complete any Docker Desktop prompts.'
} finally {
    Remove-Item -LiteralPath $directory.FullName -Recurse -Force
}
