[CmdletBinding(DefaultParameterSetName='SignedFixture')]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$')][string]$BaselineRun,
    [Parameter(ParameterSetName='SignedFixture')][switch]$FormalUpdate,
    [Parameter(Mandatory=$true,ParameterSetName='Lifecycle')][ValidateNotNullOrEmpty()][string]$PreviousInstaller,
    [Parameter(ParameterSetName='Lifecycle')]
    [ValidatePattern('\A(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\z')]
    [string]$ExpectedCandidateVersion,
    [Parameter(ParameterSetName='Lifecycle')][switch]$PrepareOnly
)

$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$false
$repo=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$out=Join-Path $repo 'out'
$suite=if($PSCmdlet.ParameterSetName -eq 'Lifecycle'){'lifecycle'}elseif($FormalUpdate){'r2'}else{'r1'}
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

function Invoke-OwnedSandbox([string]$Xml,[string]$Reports) {
    $config=Join-Path $run ($suite+'-offline.wsb')
    [IO.File]::WriteAllText($config,$Xml,[Text.UTF8Encoding]::new($false))
    Confirm-NoSandbox
    Confirm-SystemDisk 5GB
    $proc=Start-Process -FilePath $guest -ArgumentList ('"'+$config+'"') -WindowStyle Hidden -PassThru
    try {
        [IO.File]::WriteAllText((Join-Path $run 'sandbox-owner.pid'),[string]$proc.Id)
        Write-Output ($suite.ToUpperInvariant()+"_RUN=$run")
        $until=[DateTime]::UtcNow.AddMinutes(16)
        $done=Join-Path $Reports 'exit.txt'
        while([DateTime]::UtcNow -lt $until -and !(Test-Path -LiteralPath $done)){
            Confirm-SystemDisk 2GB
            Start-Sleep -Seconds 2
        }
        if(!(Test-Path -LiteralPath $done)){throw 'Sandbox did not report before the deadline.'}
        if((Get-Content -LiteralPath $done -Raw).Trim() -ne '0'){
            Get-Content -LiteralPath (Join-Path $Reports 'runner.log') -Tail 16 -Encoding UTF8
            throw 'Sandbox did not pass. Inspect the generated logs.'
        }
        Get-Content -LiteralPath (Join-Path $Reports ($suite+'-result.json')) -Raw -Encoding UTF8
    } finally {
        Close-OwnedSandbox $proc.Id $config
    }
}

$guest=Join-Path $env:SystemRoot 'System32/WindowsSandbox.exe'
if(!$PrepareOnly){
    if(!(Test-Path -LiteralPath $guest -PathType Leaf)){throw 'Windows Sandbox is unavailable.'}
    Confirm-NoSandbox
    Confirm-SystemDisk 5GB
}
foreach($check in $out,$base){
    if(!(Test-Path -LiteralPath $check)){$null=New-Item -ItemType Directory -Path $check}
    $item=Get-Item -LiteralPath $check -Force
    if(!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "Invalid verification base: $check"}
}
$run=Join-Path $base ((Get-Date -Format 'yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,6))
$receipt=Get-Content -LiteralPath (Join-Path $verified 'build.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$pins=Get-Content -LiteralPath (Join-Path $desktop 'runtime-inputs.json') -Raw -Encoding UTF8 | ConvertFrom-Json

# This separate, unsigned test never writes the native PASS marker required by R1/R2.
if($suite -eq 'lifecycle'){
    $version=(Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if($ExpectedCandidateVersion){
        if(@($ExpectedCandidateVersion.Split('.') | Where-Object { [int]$_ -gt 65535 }).Count){throw 'Invalid Windows candidate version.'}
        $version=$ExpectedCandidateVersion
    }
    # Identify a known public baseline by its bytes, never by its filename.
    $published=@{
        '011DBEFC0E54AEF1595CA8F2A8319A1BCBB0B29344D45B4ED1BB1065BE633D79'='0.2.1'
        '16E4EA029E49BDC7E46DF0C54FA3E660FC11A0B2748B65C45BBFBDDFC88C625F'='0.3.0'
        '27AB17F613D0555C1D6341B57C150B885BD8BE8CD00F9640FA8B0E1240302ED4'='0.3.1'
    }
    $oldHash=Get-Sha256 $PreviousInstaller
    $previousVersion=$published[$oldHash]
    if($version -notmatch '^\d+\.\d+\.\d+$' -or $receipt.version -cne $version -or
       $receipt.installer -cne "WechatNotionWorkbench-$version-x64-Setup.exe" -or
       $receipt.profile -cne 'release-candidate' -or $receipt.runtimeMode -cne 'product' -or
       $receipt.signed -ne $false -or $receipt.releaseUpdateEnabled -ne $false -or $receipt.updatePolicy -cne 'notify' -or
       $receipt.node -cne $pins.nodeVersion -or $receipt.electron -cne $pins.electronVersion -or
       !$previousVersion -or [version]$previousVersion -ge [version]$version){
        throw 'Expected a pinned older public installer and the current manual candidate.'
    }
    $inputDir=Join-Path $run 'input'
    $reports=Join-Path $run 'results'
    $null=New-Item -ItemType Directory -Path $run
    $null=New-Item -ItemType Directory -Path $inputDir,$reports
    $node=Join-Path $baseline 'payload/node/node.exe'
    if((Get-Sha256 $node) -cne $pins.nodeExeSha256){throw 'Unverified candidate runtime.'}
    $inventory=Join-Path $inputDir 'inventory.json'
    & $node (Join-Path $PSScriptRoot 'desktop-package-check.mjs') candidate $baseline $verified $version $inventory
    if($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $inventory -PathType Leaf)){throw 'Candidate package verification failed.'}
    $files=@{
        'previous.exe'=$PreviousInstaller
        'candidate.exe'=Join-Path $verified $receipt.installer
        'node.exe'=$node
        'lifecycle.mjs'=Join-Path $PSScriptRoot 'verify-desktop-lifecycle.mjs'
        'fixture.png'=Join-Path $desktop 'tray-icon.png'
    }
    $hashes=@{'previous.exe'=$oldHash;'candidate.exe'=$receipt.sha256;'node.exe'=$pins.nodeExeSha256}
    $hashes['inventory.json']=Get-Sha256 $inventory
    foreach($name in $files.Keys){
        $dest=Join-Path $inputDir $name
        Copy-Item -LiteralPath $files[$name] -Destination $dest
        Confirm-SameFile $files[$name] $dest
        if(!$hashes.ContainsKey($name)){$hashes[$name]=Get-Sha256 $dest}
        if((Get-Sha256 $dest) -cne $hashes[$name]){throw "Unverified lifecycle input: $name"}
    }
    $contract=@{
        version=$version; previousVersion=$previousVersion; hashes=$hashes; runId=$BaselineRun
        asar=$receipt.asarSha256; executable=$receipt.executableSha256
    }
    [IO.File]::WriteAllText((Join-Path $inputDir 'contract.json'),($contract|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    $read=[Security.SecurityElement]::Escape($inputDir)
    $write=[Security.SecurityElement]::Escape($reports)
    $xml=@"
<Configuration>
  <VGpu>Disable</VGpu><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection>
  <AudioInput>Disable</AudioInput><VideoInput>Disable</VideoInput><PrinterRedirection>Disable</PrinterRedirection>
  <MappedFolders>
    <MappedFolder><HostFolder>$read</HostFolder><SandboxFolder>C:\WorkbenchInput</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$write</HostFolder><SandboxFolder>C:\WorkbenchResults</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>C:\WorkbenchInput\node.exe C:\WorkbenchInput\lifecycle.mjs</Command></LogonCommand>
</Configuration>
"@
    if($PrepareOnly){
        [IO.File]::WriteAllText((Join-Path $run 'config.preview.xml'),$xml,[Text.UTF8Encoding]::new($false))
        Write-Output "PREPARED_NOT_RUN=$run"
    }else{
        Invoke-OwnedSandbox $xml $reports
    }
    return
}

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
if($FormalUpdate -and $receipt.node -cne $pins.nodeVersion){throw 'Use an installed baseline with the current bundled runtime for R2.'}
$runtimeInputs=Join-Path $out 'desktop-build-inputs'
if((Get-Sha256 (Join-Path $runtimeInputs 'node/node.exe')) -ne $pins.nodeExeSha256 -or
   (Get-Sha256 (Join-Path $runtimeInputs "downloads/$($pins.electronArchive)")) -ne $pins.electronZipSha256){
    throw 'Pinned runtime or archive was changed.'
}
$npm=(Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$npmSource=Join-Path (Split-Path $npm -Parent) 'node_modules/npm'
if(!(Test-Path -LiteralPath (Join-Path $npmSource 'bin/npm-cli.js') -PathType Leaf)){throw 'Existing portable npm source not found.'}

$work=Join-Path $run 'guest'
$shell=Join-Path $work 'shell'
$reports=Join-Path $work 'results'
$null=New-Item -ItemType Directory -Path $shell,$reports,(Join-Path $work 'tools') -Force
$names=@('main.cjs','desktop-controls.cjs','windows-integration.cjs','preload.cjs','tray-icon.png','installed-credentials-smoke.cjs','r1-installed-smoke.cjs','builder.config.cjs',
         'builder.r1.config.cjs','r1-guest.cjs','signed-update-r1.cjs','windows-signature.cjs',
         'runtime-inputs.json','package.json','package-lock.json','update-artifact.cjs')
if($FormalUpdate){$names+=@('builder.release.config.cjs','release-update.cjs','installer.nsh','installer-guard.cs','installer-build.cjs')}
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
Invoke-OwnedSandbox $xml $reports

