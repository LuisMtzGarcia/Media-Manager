[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$msi=Join-Path $PWD '.tools\7z2606-x64.msi'
$target=Join-Path $PWD '.tools\archives'
if(!(Test-Path -LiteralPath $msi)){
    curl.exe -fsSL --retry 2 https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.msi -o $msi
    if($LASTEXITCODE){throw '7-Zip download failed'}
}
if((Get-FileHash -LiteralPath $msi).Hash -ne '6dc822569e777d9a3ecd5ffcbc22b55600af87e6c5d9810a64e8566cf5a4af9f'){throw '7-Zip checksum'}
if(!(Test-Path -LiteralPath $target)){
    $proc=Start-Process msiexec.exe -ArgumentList ('/a "'+$msi+'" /qn TARGETDIR="'+$target+'"') -WindowStyle Hidden -PassThru -Wait
    if($proc.ExitCode){throw '7-Zip extraction failed'}
}
Get-ChildItem -LiteralPath $target -Recurse -Filter '7z.exe' | Select-Object -ExpandProperty FullName
