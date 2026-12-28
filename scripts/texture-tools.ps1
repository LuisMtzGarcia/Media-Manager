[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
$tools=(Resolve-Path "$PSScriptRoot\..\.tools").Path
$installer=Join-Path $tools 'KTX-Software-4.4.2-Windows-x64.exe'
if(!(Test-Path -LiteralPath $installer)){
    curl.exe -fsSL --proto '=https' --retry 2 --max-time 180 'https://github.com/KhronosGroup/KTX-Software/releases/download/v4.4.2/KTX-Software-4.4.2-Windows-x64.exe' -o $installer
    if($LASTEXITCODE){throw 'KTX download failed'}
}
if((Get-FileHash -LiteralPath $installer).Hash -ne '1f323b0fec19794f5e6c0425a61d4b1da396872a10be862d105f4f4b2d2957fe'){throw 'KTX checksum'}
$bin=Join-Path $tools 'ktx-4.4.2'
if(!(Test-Path -LiteralPath $bin)){
    $z=(Get-ChildItem "$tools\archives" -Recurse -Filter '7z.exe'|Select-Object -First 1).FullName
    if(!$z){throw 'Run scripts/archives.ps1 first'}
    & $z x $installer "-o$bin" 'bin\*' 'share\doc\KTX-Software\LICENSE*' -y | Out-Null
    if($LASTEXITCODE){throw 'KTX unpack failed'}
}
& "$bin\bin\ktx.exe" --version
if($LASTEXITCODE){throw 'KTX version check failed'}
