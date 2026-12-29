$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try{
    . "$PSScriptRoot\scripts\env.ps1"
    . "$PSScriptRoot\scripts\service-recovery.ps1"
    $currentDeploymentRoot=Get-RecoveryCanonicalPath -Path $PSScriptRoot
    $pinnedDeploymentRoot=Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $currentDeploymentRoot
    if(-not (Test-RecoveryPathEqual $pinnedDeploymentRoot $currentDeploymentRoot)){
        $snapshotMm=Join-Path $pinnedDeploymentRoot 'mm.ps1'
        if(-not (Test-Path -LiteralPath $snapshotMm -PathType Leaf)){throw "Pinned deployment root is missing mm.ps1: $pinnedDeploymentRoot"}
        $forwardArgs=@($args)
        if($MyInvocation.ExpectingInput){$input | & $snapshotMm @forwardArgs}else{& $snapshotMm @forwardArgs}
        $forwardExitCode=0
        if($null -ne $LASTEXITCODE){$forwardExitCode=[int]$LASTEXITCODE}
        exit $forwardExitCode
    }
    if(!(Test-Path dist/apps/manager/main.js)){throw 'Run scripts/start.ps1 first'}
    if(!$env:PROWLARR_KEY -and (Test-Path .runtime/indexer/config.xml)){
        $indexer=([xml](Get-Content -Raw .runtime/indexer/config.xml)).Config
        if($indexer.BindAddress -eq '127.0.0.1' -and $indexer.Port -eq '9696'){$env:PROWLARR_KEY=$indexer.ApiKey}
    }
    if(!$args){$args=@('chat')}
    if($MyInvocation.ExpectingInput){$input | node --env-file-if-exists=.env dist/apps/manager/main.js @args}
    else{node --env-file-if-exists=.env dist/apps/manager/main.js @args}
    if($LASTEXITCODE){throw 'Media Manager returned an error. See the code above.'}
}finally{
    if($indexer){$env:PROWLARR_KEY=$null}
    Pop-Location
}
