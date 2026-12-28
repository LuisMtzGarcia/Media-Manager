[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
$url='https://get.enterprisedb.com/postgresql/postgresql-17.12-4-windows-x64-binaries.zip'
if(!(Test-Path .tools/pgsql/bin/postgres.exe)){
    curl.exe -fsSL --retry 2 $url -o .tools/pg.zip
    if((Get-FileHash .tools/pg.zip).Hash -ne 'a8cc32b7b87f849fe02f53a07a08f5f3fea1941bd607d347f1454e0502806a08'){throw 'Postgres checksum'}
    tar.exe -xf .tools/pg.zip -C .tools pgsql/bin pgsql/lib pgsql/share
}
if(!(Test-Path .tools/redis/Memurai/memurai.exe)){
    Invoke-WebRequest 'https://dist.memurai.com/releases/Memurai-Developer/4.1.2/Memurai-Developer-v4.1.2.msi' -OutFile .tools/mem.msi
    if((Get-FileHash .tools/mem.msi).Hash -ne '11d009c8e93912e1899b5263d0e7d78907903913e1672b30020612ada6d27446'){throw 'Memurai checksum'}
    $argsList='/a "'+$PWD+'\.tools\mem.msi" /qn TARGETDIR="'+$PWD+'\.tools\redis"'
    $process=Start-Process msiexec.exe -ArgumentList $argsList -WindowStyle Hidden -PassThru -Wait
    if($process.ExitCode){throw 'Memurai extraction failed'}
}
