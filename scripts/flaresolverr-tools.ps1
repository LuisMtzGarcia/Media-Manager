[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$zip='.tools/flaresolverr_3.5.2.zip'
$expected='309ABD7C821546325AE6C509B40D969C5E39034BE2314D21B3F5E0517FEDA7A7'
$url='https://github.com/FlareSolverr/FlareSolverr/releases/download/v3.5.2/flaresolverr_windows_x64.zip'
function Get-SolverArchive {
    curl.exe -fsSL --retry 2 $url -o $zip
    if($LASTEXITCODE){throw 'FlareSolverr download failed'}
}
if(!(Test-Path $zip)){Get-SolverArchive}
if((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected){
    Remove-Item -LiteralPath $zip -Force
    Get-SolverArchive
    if((Get-FileHash $zip -Algorithm SHA256).Hash -ne $expected){
        Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
        throw 'FlareSolverr checksum'
    }
}
if(!(Test-Path '.tools/FlareSolverr/flaresolverr/flaresolverr.exe')){
    New-Item -ItemType Directory -Path '.tools/FlareSolverr' -Force | Out-Null
    tar.exe -xf $zip -C .tools/FlareSolverr
    if($LASTEXITCODE){throw 'FlareSolverr extraction failed'}
}
Get-Item '.tools/FlareSolverr/flaresolverr/flaresolverr.exe' | Select-Object Name,Length
