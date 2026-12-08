[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$')][string]$BaselineRun,
    [switch]$FormalUpdate
)

$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$false
$repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$out=Join-Path $repo 'out'
$suite=if($FormalUpdate){'r2'}else{'r1'}
$base=Join-Path $out ('release-'+$suite)
$baseline=Join-Path $out "desktop-build-work/$BaselineRun"
$verified=Join-Path $out "desktop-builds/$BaselineRun"
$desktop=Join-Path $repo 'desktop'

function Get-Sha256([string]$File) {
    $stream=[IO.File]::OpenRead($File)
    $hash=[Security.Cryptography.SHA256]::Create()
    try {return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','')}
    finally {$hash.Dispose();$stream.Dispose()}
}
function Confirm-SameFile([string]$First,[string]$Second) {
    if((Get-Sha256 $First) -ne (Get-Sha256 $Second)) {throw "Baseline input changed: $First"}
}
function Copy-R1Tree([string]$Source,[string]$Target) {
    $exclude=@('.env*','.npmrc','app.db*','secrets.vault.json','*.pfx','*.p12','test_wechat_api.py')
    & (Join-Path $env:SystemRoot 'System32/robocopy.exe') $Source $Target /E /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XF @exclude | Out-Null
    if($LASTEXITCODE -gt 7) {throw "R1 copy failed ($LASTEXITCODE): $Source"}
}
function Confirm-NoSandbox {
    if(@(Get-CimInstance Win32_Process -Filter "Name='WindowsSandbox.exe' OR Name='WindowsSandboxClient.exe'").Count){
        throw 'Another Sandbox is present; it was not touched.'
    }
}
function Confirm-SystemDisk([long]$Reserve) {
    $drive=Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':')) -PSProvider FileSystem
    if($null -eq $drive.Free -or $drive.Free -lt $Reserve){
        throw "Insufficient free space on the host system drive for safe Sandbox verification (reserve: $Reserve bytes)."
    }
}
function Close-OwnedSandbox([int]$OwnerId,[string]$Config) {
    $owner=Get-CimInstance Win32_Process -Filter ("ProcessId="+$OwnerId)
    if(!$owner){return}
    if($owner.Name -ine 'WindowsSandbox.exe' -or $owner.CommandLine -inotlike "*$Config*"){
        throw 'Sandbox identity could not be confirmed; stopped nothing.'
    }
    $clients=@(Get-CimInstance Win32_Process -Filter ("ParentProcessId="+$OwnerId+" AND Name='WindowsSandboxClient.exe'"))
    foreach($child in $clients){
        $p=Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
        if($p -and $p.MainWindowHandle -ne 0){$null=$p.CloseMainWindow()}
    }
    if($clients.Count){Start-Sleep -Seconds 5}
    foreach($child in $clients){
        $current=Get-CimInstance Win32_Process -Filter ("ProcessId="+$child.ProcessId)
        if($current -and $current.Name -ieq $child.Name -and $current.CreationDate -eq $child.CreationDate -and $current.ParentProcessId -eq $OwnerId){
            Stop-Process -Id $child.ProcessId
        }
    }
    $current=Get-CimInstance Win32_Process -Filter ("ProcessId="+$OwnerId)
    if($current -and $current.Name -ieq $owner.Name -and $current.CreationDate -eq $owner.CreationDate -and $current.CommandLine -ilike "*$Config*"){
        Stop-Process -Id $OwnerId
    }
}

$guest=Join-Path $env:SystemRoot 'System32/WindowsSandbox.exe'
if(!(Test-Path -LiteralPath $guest -PathType Leaf)){throw 'Windows Sandbox is unavailable.'}
Confirm-NoSandbox
Confirm-SystemDisk 5GB
$receipt=Get-Content -LiteralPath (Join-Path $verified 'build.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if((Get-Sha256 (Join-Path $verified $receipt.installer)) -ne $receipt.sha256 -or
   (Get-Content -LiteralPath (Join-Path $verified 'verification/sandbox/installed-native.result.txt') -Raw).Trim() -ne 'PASS'){
    throw 'Use a successfully verified local desktop build as baseline.'
}
# Reuse the tested Web payload only when all Web owners still match.
$src=Join-Path $repo 'src'
$files=@(Get-ChildItem -LiteralPath $src -Recurse -File)
$oldFiles=@(Get-ChildItem -LiteralPath (Join-Path $baseline 'web/src') -Recurse -File)
if($files.Count+1 -ne $oldFiles.Count){throw 'Web source inventory changed; re-verify the baseline first.'}
foreach($file in $files){
    $rel=$file.FullName.Substring($src.Length+1)
    Confirm-SameFile $file.FullName (Join-Path $baseline "web/src/$rel")
}
Confirm-SameFile (Join-Path $desktop 'middleware.ts') (Join-Path $baseline 'web/src/middleware.ts')
foreach($file in 'next.config.ts','package-lock.json','postcss.config.mjs','tsconfig.json'){
    Confirm-SameFile (Join-Path $repo $file) (Join-Path $baseline "web/$file")
}
$pins=Get-Content -LiteralPath (Join-Path $desktop 'runtime-inputs.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if($FormalUpdate -and $receipt.node -cne $pins.nodeVersion){throw 'Use an installed baseline with the current bundled runtime for R2.'}
$runtimeInputs=Join-Path $out 'desktop-build-inputs'
if((Get-Sha256 (Join-Path $runtimeInputs 'node/node.exe')) -ne $pins.nodeExeSha256 -or
   (Get-Sha256 (Join-Path $runtimeInputs "downloads/$($pins.electronArchive)")) -ne $pins.electronZipSha256){
    throw 'Pinned runtime or archive was changed.'
}
$npm=(Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$npmSource=Join-Path (Split-Path $npm -Parent) 'node_modules/npm'
if(!(Test-Path -LiteralPath (Join-Path $npmSource 'bin/npm-cli.js') -PathType Leaf)){throw 'Existing portable npm source not found.'}

if(!(Test-Path -LiteralPath $base)){$null=New-Item -ItemType Directory -Path $base}
foreach($check in $out,$base){
    $item=Get-Item -LiteralPath $check -Force
    if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Invalid R1 base: $check"}
}
$run=Join-Path $base ((Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,6))
$work=Join-Path $run 'guest'
$shell=Join-Path $work 'shell'
$reports=Join-Path $work 'results'
$null=New-Item -ItemType Directory -Path $shell,$reports,(Join-Path $work 'tools') -Force
$names=@('main.cjs','desktop-controls.cjs','preload.cjs','tray-icon.png','installed-credentials-smoke.cjs','r1-installed-smoke.cjs','builder.config.cjs',
         'builder.r1.config.cjs','r1-guest.cjs','signed-update-r1.cjs','windows-signature.cjs',
         'runtime-inputs.json','package.json','package-lock.json','update-artifact.cjs')
if($FormalUpdate){$names+=@('builder.release.config.cjs','release-update.cjs')}
foreach($name in $names){
    Copy-Item -LiteralPath (Join-Path $desktop $name) -Destination $shell
}
Copy-Item -LiteralPath (Join-Path $desktop 'r1-guest.cmd') -Destination $work
Copy-Item -LiteralPath $npm -Destination (Join-Path $work 'tools/npm.cmd')
Copy-R1Tree $npmSource (Join-Path $work 'tools/node_modules/npm')
Copy-R1Tree (Join-Path $desktop 'node_modules') (Join-Path $shell 'node_modules')
Copy-R1Tree (Join-Path $runtimeInputs 'node') (Join-Path $work 'payload/node')
Copy-R1Tree (Join-Path $runtimeInputs 'downloads') (Join-Path $work 'downloads')
Copy-R1Tree (Join-Path $baseline 'payload/workbench') (Join-Path $work 'payload/workbench')
foreach($name in $pins.cacheDirectories){
    Copy-R1Tree (Join-Path $runtimeInputs "cache/electron-builder/$name") (Join-Path $work "cache/electron-builder/$name")
}
if(!(Test-Path -LiteralPath (Join-Path $work 'payload/workbench/server.js') -PathType Leaf)){throw 'Baseline payload missing.'}
$config=Join-Path $run 'r1-offline.wsb'
$escaped=[Security.SecurityElement]::Escape($work)
$guestArgument=if($FormalUpdate){' R2'}else{''}
$xml=@"
<Configuration>
  <VGpu>Disable</VGpu><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection>
  <AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$escaped</HostFolder><SandboxFolder>C:\R1Build</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>C:\Windows\System32\cmd.exe /d /c C:\R1Build\r1-guest.cmd$guestArgument</Command></LogonCommand>
</Configuration>
"@
[IO.File]::WriteAllText($config,$xml,[Text.UTF8Encoding]::new($false))
Confirm-NoSandbox
Confirm-SystemDisk 5GB
$proc=Start-Process -FilePath $guest -ArgumentList ('"'+$config+'"') -WindowStyle Hidden -PassThru
[IO.File]::WriteAllText((Join-Path $run 'sandbox-owner.pid'),[string]$proc.Id)
Write-Output ($suite.ToUpperInvariant()+"_RUN=$run")
$until=[DateTime]::UtcNow.AddMinutes(16)
$done=Join-Path $reports 'exit.txt'
try {
    while([DateTime]::UtcNow -lt $until -and !(Test-Path -LiteralPath $done)){
        Confirm-SystemDisk 2GB
        Start-Sleep -Seconds 2
    }
    if(!(Test-Path -LiteralPath $done)){throw 'R1 Sandbox did not report before the deadline.'}
    if((Get-Content -LiteralPath $done -Raw).Trim() -ne '0'){
        Get-Content -LiteralPath (Join-Path $reports 'runner.log') -Tail 16 -Encoding UTF8
        throw 'R1 did not pass. Inspect the generated Sandbox logs.'
    }
    Get-Content -LiteralPath (Join-Path $reports ($suite+'-result.json')) -Raw -Encoding UTF8
} finally {
    Close-OwnedSandbox $proc.Id $config
}

