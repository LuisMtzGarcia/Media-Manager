$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
& "$PSScriptRoot\volume.ps1"
New-Item -Type Directory -Force .runtime/komga | Out-Null
if(!(Get-NetTCPConnection -LocalPort 25601 -State Listen -ErrorAction SilentlyContinue)){
    $proc=Start-Process "$PWD\.tools\java\bin\java.exe" -ArgumentList '-Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601 --komga.config-dir=. --komga.libraries-scan-cron=- --komga.check-new-version=false' -WindowStyle Hidden -WorkingDirectory "$PWD\.runtime\komga" -RedirectStandardOutput "$PWD\.runtime\komga.log" -RedirectStandardError "$PWD\.runtime\komga-error.log" -PassThru
    Set-Content .runtime/komga.pid $proc.Id
}
