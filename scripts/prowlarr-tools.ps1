[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$zip='.tools/Prowlarr.3.1.0.5799.zip'
if(!(Test-Path $zip)){
    curl.exe -fsSL --retry 2 'https://github.com/Prowlarr/Prowlarr/releases/download/v3.1.0.5799/Prowlarr.master.3.1.0.5799.windows-core-x64.zip' -o $zip
    if($LASTEXITCODE){throw 'Prowlarr download failed'}
}
if((Get-FileHash $zip).Hash -ne '576ae07fbd8858e3b7504dc0dc083f192dbe1b8f4fb69a1d98ff90d9db712904'){throw 'Prowlarr checksum'}
if(!(Test-Path '.tools/Prowlarr')){
    tar.exe -xf $zip -C .tools
    if($LASTEXITCODE){throw 'Prowlarr extraction failed'}
}
Get-ChildItem '.tools/Prowlarr' -Filter '*.exe' | Select-Object Name
