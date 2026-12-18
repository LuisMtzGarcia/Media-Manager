param([switch]$Build)
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
$node=(Get-Command node.exe).Source
if($Build -or !(Test-Path dist/apps/manager/main.js)){
    pnpm.cmd build
    if($LASTEXITCODE){throw 'Build failed'}
}
if($Build -or !(Test-Path dist/studies/index.html)){
    pnpm.cmd studies:build
    if($LASTEXITCODE){throw 'Studies build failed'}
}
& "$PSScriptRoot\infra.ps1"
if(Test-Path .runtime/indexer/config.xml){& "$PSScriptRoot\prowlarr.ps1"}
node --env-file=.env dist/apps/manager/main.js migrate
if($LASTEXITCODE){throw 'Migration failed'}
function Start-ManagerProcess([string]$Name,[string]$Arguments){
    $pidFile=".runtime/$Name.pid"
    if(Test-Path $pidFile){
        $managed=Get-CimInstance Win32_Process -Filter ("ProcessId="+[int](Get-Content $pidFile))
        if($managed.ExecutablePath -eq $node -and $managed.CommandLine.Contains($Arguments)){return}
    }
    $p=Start-Process -FilePath $node -ArgumentList $Arguments -WorkingDirectory $PWD.Path -WindowStyle Hidden -RedirectStandardOutput "$PWD\.runtime\$Name.log" -RedirectStandardError "$PWD\.runtime\$Name-error.log" -PassThru
    Set-Content $pidFile $p.Id
    Start-Sleep -Milliseconds 800
    if($p.HasExited){throw "$Name failed to start"}
}
function Wait-PrivateService([string]$Url){
    for($i=0;$i -lt 60;$i++){
        try{if((Invoke-WebRequest $Url -TimeoutSec 3 -SkipHttpErrorCheck).StatusCode -eq 200){return}}catch{}
        Start-Sleep 1
    }
    throw "Timeout for $Url"
}
Start-ManagerProcess studies 'node_modules/vite/bin/vite.js preview web --outDir ../dist/studies --host 127.0.0.1 --port 4173 --strictPort'
Wait-PrivateService 'http://127.0.0.1:4173'
Start-ManagerProcess api '--env-file=.env dist/apps/manager/main.js api'
& "$PSScriptRoot\volume.ps1"
& "$PSScriptRoot\komga.ps1"
Wait-PrivateService 'http://127.0.0.1:25601/api/v1/claim'
& "$PSScriptRoot\setup-komga.ps1"
& "$PSScriptRoot\jellyfin.ps1"
Wait-PrivateService 'http://127.0.0.1:18096/health'
if(!(Get-Content .env | Where-Object {$_ -like 'JELLY_KEY=*'})){& "$PSScriptRoot\setup-jellyfin.ps1"}
& "$PSScriptRoot\qbittorrent.ps1"
Start-ManagerProcess worker '--env-file=.env dist/apps/manager/main.js worker'
node --env-file=.env dist/apps/manager/main.js diag health
if($LASTEXITCODE){throw 'Health check failed'}
Write-Output 'Start a local conversation with .\mm.ps1'
Write-Output 'Mock studies http://127.0.0.1:4173'
