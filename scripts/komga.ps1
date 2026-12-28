[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\service-recovery.ps1"
Assert-RecoveryRehearsalUnsupported -Script 'komga.ps1' -Reason 'it uses live port 25601; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
. "$PSScriptRoot\device-setup.ps1"
& "$PSScriptRoot\volume.ps1" | Out-Null
New-Item -Type Directory -Force .runtime/komga | Out-Null
$java=Join-Path $PWD '.tools\java\bin\java.exe'
if(!(Test-Path -LiteralPath $java -PathType Leaf)){throw 'Run scripts/media-tools.ps1 first'}
$java=Get-RecoveryCanonicalPathOrFull $java
$runtime=Join-Path $PWD '.runtime\komga'
$outputLog=Join-Path $PWD '.runtime\komga.log'
$errorLog=Join-Path $PWD '.runtime\komga-error.log'
$start={
    Start-RecoveryDetachedProcess -FilePath $java -Arguments '-Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=25601 --komga.config-dir=. --komga.libraries-scan-cron=- --komga.check-new-version=false' -WorkingDirectory $runtime -StandardOutputPath $outputLog -StandardErrorPath $errorLog
}.GetNewClosure()
$probe={ Test-RecoveryHttpStatus -Url 'http://127.0.0.1:25601/api/v1/claim' -AllowedStatusCodes @(200) -TimeoutSeconds 3 }
$relayNode=Join-Path $PWD '.tools\node-v24.24.0-win-x64\node.exe'
if(Test-Path -LiteralPath $relayNode -PathType Leaf){$relayNode=Get-RecoveryCanonicalPathOrFull $relayNode}
$adapters=New-KomgaListenerAdapters -GetAllListeners ${function:Get-RecoveryNativeListeners} -GetProcess ${function:Get-RecoveryNativeProcessInfo} -ExpectedNodePath $relayNode
$null=Start-RecoveryService -Name 'komga' -Port 25601 -ExpectedPath $java -RequiredTokens @('komga.jar','--server.port=25601','--server.address=127.0.0.1') -PidFile (Join-Path $PWD '.runtime\komga.pid') -Start $start -Probe $probe -StartupAttempts 60 -StartupDelayMilliseconds 1000 -Adapters $adapters
