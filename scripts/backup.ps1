[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('Backup','VerifyRestore')][string]$Action,
    [string]$ManifestPath=$null,
    [ValidateRange(1,3600)][int]$TimeoutSeconds=900,
    [ValidateRange(1000,300000)][int]$LockTimeoutMilliseconds=15000
)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$password=$null
try{
    $repositoryRoot=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
    . (Join-Path $PSScriptRoot 'backup-recovery.ps1')
    $environment=@{}
    foreach($item in Get-ChildItem Env:){
        $environment[[string]$item.Name]=$item.Value
    }
    $envPassword=$null
    foreach($name in @($environment.Keys)){
        if($name -ieq 'PGPASSWORD'){
            $value=[string]$environment[$name]
            if($value.Length -gt 0){$envPassword=$value}
        }
    }
    $filePassword=$null
    $envFile=Join-Path $repositoryRoot '.env'
    if(Test-Path -LiteralPath $envFile -PathType Leaf){
        foreach($line in [IO.File]::ReadAllLines($envFile)){
            if($line -cmatch '^PGPASSWORD=([a-fA-F0-9]{64})$'){$filePassword=$Matches[1]}
        }
    }
    if($null -ne $envPassword -and $null -ne $filePassword -and $envPassword -cne $filePassword){
        throw 'Database credential conflict'
    }
    if($null -ne $envPassword){$password=$envPassword}elseif($null -ne $filePassword){$password=$filePassword}else{
        throw 'Missing database credential'
    }
    $timeoutMilliseconds=$TimeoutSeconds*1000
    $result=$null
    if($Action -eq 'Backup'){
        if(![string]::IsNullOrWhiteSpace($ManifestPath)){throw 'ManifestPath is only valid for VerifyRestore'}
        $result=Invoke-BackupCreate -RepositoryRoot $repositoryRoot -Environment $environment -FallbackPassword $filePassword -TimeoutMilliseconds $timeoutMilliseconds -LockTimeoutMilliseconds $LockTimeoutMilliseconds
    }else{
        if([string]::IsNullOrWhiteSpace($ManifestPath)){throw 'ManifestPath is required for VerifyRestore'}
        if(![IO.Path]::IsPathRooted($ManifestPath)){$ManifestPath=Join-Path $repositoryRoot $ManifestPath}
        $result=Invoke-BackupRestoreVerification -RepositoryRoot $repositoryRoot -ManifestPath $ManifestPath -Environment $environment -FallbackPassword $filePassword -TimeoutMilliseconds $timeoutMilliseconds -LockTimeoutMilliseconds $LockTimeoutMilliseconds
    }
    Write-Output (ConvertTo-Json -InputObject $result -Depth 8)
}catch{
    $message=[string]$_.Exception.Message
    if(Get-Command ConvertTo-BackupRedactedText -ErrorAction SilentlyContinue){
        if($null -ne $password){
            $message=ConvertTo-BackupRedactedText -Text $message -Secrets @($password)
        }else{
            $message=ConvertTo-BackupRedactedText -Text $message
        }
    }
    [Console]::Error.WriteLine($message)
    exit 1
}
