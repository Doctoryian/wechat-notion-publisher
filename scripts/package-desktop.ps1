[CmdletBinding(DefaultParameterSetName='Package')]
param(
    [Parameter(Mandatory=$true,ParameterSetName='List')][switch]$ListBuilds,
    [Parameter(ParameterSetName='Package')][string]$WebBuildRoot,
    [Parameter(ParameterSetName='Package')]
    [string]$InputsDirectory,
    [Parameter(ParameterSetName='Package')]
    [ValidatePattern('\A(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\z')]
    [string]$CandidateVersion,
    [Parameter(ParameterSetName='Package')][switch]$ForSigning
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($env:OS -ne 'Windows_NT' -or -not [Environment]::Is64BitOperatingSystem) {
    throw 'This package entrypoint supports 64-bit Windows only.'
}
if ($ForSigning -and $PSBoundParameters.ContainsKey('CandidateVersion')) {
    throw 'ForSigning uses the locked project version; do not pass CandidateVersion.'
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$desktop = Join-Path $repo 'desktop'
$out = Join-Path $repo 'out'
$releaseBase = Join-Path $out 'desktop-builds'
if ($ListBuilds) {
    if (-not (Test-Path -LiteralPath $releaseBase -PathType Container)) { return }
    foreach ($entry in (Get-ChildItem -LiteralPath $releaseBase -Directory | Sort-Object Name -Descending)) {
        if ($entry.Name -cnotmatch '\A[0-9]{8}-[0-9]{6}-[a-f0-9]{6}\z' -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $id = $entry.Name
        try {
            $meta = Get-Content -LiteralPath (Join-Path $entry.FullName 'build.json') -Encoding UTF8 -Raw | ConvertFrom-Json
            $exe = @(Get-ChildItem -LiteralPath $entry.FullName -File -Filter '*-Setup.exe')
            if ($exe.Count -ne 1 -or $exe[0].Name -cne $meta.installer -or ($exe[0].Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                throw 'Installer missing or ambiguous.'
            }
            [pscustomobject]@{ RunId=$id; Version=$meta.version; Profile=$meta.profile; InstallerBytes=$exe[0].Length; RecordedSha256=$meta.sha256 }
        } catch { Write-Warning "Missing or inconsistent build: $id" }
    }
    return
}
if (-not $InputsDirectory) { $InputsDirectory = Join-Path $out 'desktop-build-inputs' }
if (-not (Test-Path -LiteralPath $InputsDirectory -PathType Container)) {
    throw "Missing offline inputs. Pass -InputsDirectory 'D:\offline\desktop-build-inputs' with node, downloads and cache/electron-builder. No parent directory is searched. Expected: $InputsDirectory"
}
$inputs = (Resolve-Path -LiteralPath $InputsDirectory).ProviderPath
$pins = Get-Content -LiteralPath (Join-Path $desktop 'runtime-inputs.json') -Raw | ConvertFrom-Json
$package = Get-Content -LiteralPath (Join-Path $desktop 'package.json') -Raw | ConvertFrom-Json
if ($package.PSObject.Properties['workbenchRelease'] -or $package.PSObject.Properties['workbenchRuntime']) {
    throw 'Set the desktop runtime mode only in isolated packaging; never enable an update channel here.'
}
if ($CandidateVersion -and @($CandidateVersion.Split('.') | Where-Object { [int]$_ -gt 65535 }).Count) {
    throw 'Candidate version components must fit the Windows version resource.'
}

function Get-ArtifactSha256([string]$File) {
    $stream = [IO.File]::OpenRead($File)
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-', '') }
    finally { $hasher.Dispose(); $stream.Dispose() }
}

function Confirm-InputHash([string]$File, [string]$Expected) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw "Missing packaging input: $File" }
    if ((Get-ArtifactSha256 $File) -ne $Expected) {
        throw ('SHA256 mismatch for packaging input: ' + (Split-Path $File -Leaf))
    }
}

function Get-SigningStage {
    $config = & $nodeInput (Join-Path $desktop 'release-preflight.cjs') stage
    if ($LASTEXITCODE -ne 0) { throw 'Release staging preflight failed. No installer approved.' }
    $stage = $config | ConvertFrom-Json
    if ($stage.status -cne 'unsigned-for-signing') { throw 'Invalid signing stage.' }
    return $stage
}

function New-WorkDirectory {
    [CmdletBinding(SupportsShouldProcess)]
    param([Parameter(Mandatory=$true)][string]$Directory)
    if (-not (Test-Path -LiteralPath $Directory) -and $PSCmdlet.ShouldProcess($Directory, 'Create isolated directory')) {
        $null = New-Item -ItemType Directory -Path $Directory
    }
    $entry = Get-Item -LiteralPath $Directory -Force
    if (-not $entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Expected a regular directory: $Directory"
    }
}

function Copy-PackagingTree([string]$From, [string]$To) {
    $excluded = @('.env*', '.npmrc', 'app.db*', 'secrets.vault.json', 'test_wechat_api.py', '*.p12', '*.pfx')
    & $robocopy $From $To /E /XJ /R:1 /W:1 /NFL /NDL /NJH /NJS /NP /XF @excluded | Out-Null
    if ($LASTEXITCODE -gt 7) { throw "Copy failed ($LASTEXITCODE): $From" }
}

function Invoke-PackagingStep([string]$Name, [string]$Program, [string[]]$Arguments) {
    Write-Information ">> $Name" -InformationAction Continue
    if (-not (Test-Path -LiteralPath $Program -PathType Leaf)) { throw "Missing executable for $Name" }
    $log = Join-Path $logs "$Name.log"
    # Windows PowerShell can wrap native stderr as ErrorRecord; the exit code is authoritative.
    $ErrorActionPreference = 'Continue'
    & $Program @Arguments 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $log -ErrorAction Stop
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($null -eq $code) { throw "$Name did not return an exit code." }
    Add-Content -LiteralPath $log -Value "$Name exit=$code"
    $steps[$Name] = $code
    Write-Information "$Name exit=$code" -InformationAction Continue
    if ($code -ne 0) { throw "$Name failed with exit $code. See $logs" }
}

function Get-WebStage([string]$Root) {
    # Next persists its compilation path. Do not edit its generated code or module maps.
    $hint = 'Pass -WebBuildRoot with a short existing neutral local directory outside the checkout and user profile, e.g. D:\build.'
    if (!$Root -or $Root -notmatch '\A[A-Za-z]:[\\/]' -or !(Test-Path -LiteralPath $Root -PathType Container)) { throw $hint }
    $entry = Get-Item -LiteralPath $Root -Force
    $target = Join-Path $entry.FullName "web-$runId"
    if ($target.Length -gt 65 -or $target -notmatch '\A[A-Za-z]:\\[A-Za-z0-9 _\\.-]+\z' -or
        [IO.DriveInfo]::new($entry.Root.FullName).DriveType -ne 'Fixed' -or (Test-Path -LiteralPath $target)) { throw $hint }
    foreach ($privateRoot in $repo, $env:USERPROFILE, $inputs) {
        if ($privateRoot -and $target.StartsWith($privateRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw $hint }
    }
    while ($entry) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw $hint }
        $entry = $entry.Parent
    }
    return $target
}

function Get-SourceIdentity {
    $identity = [ordered]@{ commit=$null; dirty=$null }
    $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$git -or !(Test-Path -LiteralPath (Join-Path $repo '.git'))) { return $identity }
    $identity.commit = & $git.Source --no-optional-locks -c core.fsmonitor=false -C $repo rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Cannot identify source revision.' }
    $changes = & $git.Source --no-optional-locks -c core.fsmonitor=false -C $repo status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0) { throw 'Cannot determine local source changes.' }
    $identity.dirty = [bool]$changes
    return $identity
}

$nodeInput = Join-Path $inputs 'node/node.exe'
$license = Join-Path $inputs 'node/LICENSE'
$electronZip = Join-Path $inputs ('downloads/' + $pins.electronArchive)
Confirm-InputHash $nodeInput $pins.nodeExeSha256
if ($ForSigning) {
    $stage = Get-SigningStage
    $CandidateVersion = $stage.version
}
Confirm-InputHash $license $pins.nodeLicenseSha256
Confirm-InputHash $electronZip $pins.electronZipSha256
$cacheInput = Join-Path $inputs 'cache/electron-builder'
foreach ($name in $pins.cacheDirectories) {
    $dir = Join-Path $cacheInput $name
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { throw "Offline tool cache is incomplete: $name" }
}

$installedPackager = Join-Path $desktop 'node_modules/electron-builder/package.json'
if (-not (Test-Path -LiteralPath $installedPackager -PathType Leaf)) {
    throw 'Missing locked desktop dependencies. Prepare desktop/node_modules before offline packaging.'
}
if ((Get-Content -LiteralPath $installedPackager -Raw | ConvertFrom-Json).version -ne $package.devDependencies.'electron-builder') {
    throw 'Installed electron-builder does not match the locked version.'
}
if (-not (Test-Path -LiteralPath (Join-Path $repo 'node_modules/next/package.json') -PathType Leaf)) {
    throw 'Missing locked web dependencies. Prepare project node_modules before offline packaging.'
}
if (Test-Path -LiteralPath (Join-Path $repo 'src/middleware.ts')) {
    throw 'The desktop middleware must not be installed in the ordinary web source.'
}
$npm = (Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$buildNode = Join-Path (Split-Path $npm -Parent) 'node.exe'
if (!(Test-Path -LiteralPath $buildNode -PathType Leaf)) { throw 'Expected node.exe next to the offline npm.cmd.' }
$checker = Join-Path $PSScriptRoot 'desktop-package-check.mjs'
$identity = Get-SourceIdentity
$steps = [ordered]@{}
$robocopy = Join-Path $env:SystemRoot 'System32/robocopy.exe'
$runId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6)
$workBase = Join-Path $out 'desktop-build-work'
$web = if ($CandidateVersion -or $WebBuildRoot) {
    if (!$WebBuildRoot) { $WebBuildRoot = $env:TEMP }
    Get-WebStage -Root $WebBuildRoot
} else { Join-Path $workBase "$runId/web" }
foreach ($dir in $out, $workBase, $releaseBase) { New-WorkDirectory $dir }
$work = Join-Path $workBase $runId
$release = Join-Path $releaseBase $runId
if ((Test-Path -LiteralPath $work) -or (Test-Path -LiteralPath $release)) { throw 'Packaging directory already exists.' }
$snapshot = Join-Path $work 'web'
$shell = Join-Path $work 'shell'
$downloads = Join-Path $work 'downloads'
$bundledNode = Join-Path $work 'payload/node'
$cache = Join-Path $work 'cache/electron-builder'
$buildHome = Join-Path $work 'home'
$logs = Join-Path $work 'logs'
$tempDirectory = Join-Path $work 'tmp'
$null = New-Item -ItemType Directory -Path $web
$null = New-Item -ItemType Directory -Force -Path $shell, $downloads, $bundledNode, $cache, $buildHome, $logs, $tempDirectory
Copy-Item -LiteralPath (Join-Path $repo 'THIRD_PARTY_NOTICES.txt') -Destination $work

foreach ($dir in 'src', 'tests', 'node_modules') { Copy-PackagingTree (Join-Path $repo $dir) (Join-Path $web $dir) }
# The ordinary Web startup regression checks this exact launcher; it is not part of the desktop payload.
$webScripts = Join-Path $web 'scripts'
$null = New-Item -ItemType Directory -Path $webScripts
Copy-Item -LiteralPath (Join-Path $repo 'scripts/launch.mjs') -Destination $webScripts
if (Test-Path -LiteralPath (Join-Path $repo 'public') -PathType Container) {
    Copy-PackagingTree (Join-Path $repo 'public') (Join-Path $web 'public')
}
foreach ($name in 'package.json', 'package-lock.json', 'tsconfig.json', 'eslint.config.mjs', 'postcss.config.mjs', 'next.config.ts') {
    Copy-Item -LiteralPath (Join-Path $repo $name) -Destination $web
}
# Next generates this file on first build. Keep typecheck usable in a clean checkout.
$nextTypes = Join-Path $web 'next-env.d.ts'
if (Test-Path -LiteralPath (Join-Path $repo 'next-env.d.ts') -PathType Leaf) {
    Copy-Item -LiteralPath (Join-Path $repo 'next-env.d.ts') -Destination $nextTypes
} else {
    Set-Content -LiteralPath $nextTypes -Encoding Ascii -Value @('/// <reference types="next" />', '/// <reference types="next/image-types/global" />')
}
foreach ($name in 'main.cjs', 'desktop-controls.cjs', 'windows-integration.cjs', 'preload.cjs', 'tray-icon.png', 'installed-credentials-smoke.cjs',
         'builder.config.cjs', 'build-network-guard.cjs', 'runtime-inputs.json', 'package.json', 'package-lock.json') {
    Copy-Item -LiteralPath (Join-Path $desktop $name) -Destination $shell
}
$builder = 'builder.config.cjs'
$buildProfile = 'preview'
$runtimeMode = 'preview'
if ($CandidateVersion) {
    $builder = 'builder.release.config.cjs'
    $buildProfile = 'release-candidate'
    $runtimeMode = 'product'
    foreach ($name in $builder, 'release-update.cjs', 'update-artifact.cjs', 'windows-signature.cjs',
             'installer.nsh', 'installer-guard.cs', 'installer-build.cjs', 'installer-sidebar.bmp', 'workbench.ico') {
        Copy-Item -LiteralPath (Join-Path $desktop $name) -Destination $shell
    }
    # The public verification key belongs only in the opt-in signing build.
    $package.name = 'wechat-notion-workbench'
    $package.author = 'Doctoryian'
    $package.version = $CandidateVersion
    $package | Add-Member -NotePropertyName workbenchRuntime -NotePropertyValue $runtimeMode
    $profileConfig = @{schema=1;kind='notify'}
    if ($ForSigning) {
        $buildProfile = 'github-awaiting-signature'
        $profileConfig = @{schema=1;kind='github';repository=$stage.repository;manifestPublicKey=$env:WORKBENCH_RELEASE_MANIFEST_PUBLIC_KEY}
    } else {
        Copy-Item -LiteralPath (Join-Path $desktop 'installer-notify.nsh') -Destination $shell
    }
    $package | Add-Member -NotePropertyName workbenchRelease -NotePropertyValue $profileConfig
    [IO.File]::WriteAllText((Join-Path $shell 'package.json'), ($package | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
}
Copy-PackagingTree (Join-Path $desktop 'node_modules') (Join-Path $shell 'node_modules')
foreach ($name in $pins.cacheDirectories) { Copy-PackagingTree (Join-Path $cacheInput $name) (Join-Path $cache $name) }
Copy-Item -LiteralPath $nodeInput, $license -Destination $bundledNode
Copy-Item -LiteralPath $electronZip -Destination $downloads

# This step runs in the dedicated PowerShell process started by npm. Restore process settings for direct invocation, too.
$previousEnvironment = [Environment]::GetEnvironmentVariables('Process')
$keep = @('SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'ProgramData', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'USERNAME', 'USERDOMAIN', 'PUBLIC')
try {
    foreach ($key in $previousEnvironment.Keys) {
        if ($key -notin $keep) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
    }
    $env:Path = (Split-Path $npm -Parent) + ";$env:SystemRoot\System32;$env:SystemRoot\System32\WindowsPowerShell\v1.0;$env:SystemRoot"
    $env:USERPROFILE = $buildHome
    $env:HOME = $buildHome
    $env:APPDATA = Join-Path $buildHome 'AppData/Roaming'
    $env:LOCALAPPDATA = Join-Path $buildHome 'AppData/Local'
    $env:TEMP = $tempDirectory
    $env:TMP = $tempDirectory
    $env:NPM_CONFIG_USERCONFIG = Join-Path $buildHome 'empty-user-npmrc'
    $env:NPM_CONFIG_GLOBALCONFIG = Join-Path $buildHome 'empty-global-npmrc'
    $env:NPM_CONFIG_CACHE = Join-Path $work 'cache/npm'
    $env:NPM_CONFIG_OFFLINE = 'true'
    $env:NPM_CONFIG_AUDIT = 'false'
    $env:NPM_CONFIG_FUND = 'false'
    $env:NEXT_TELEMETRY_DISABLED = '1'
    $env:APP_ISOLATED_TEST = '1'
    $env:APP_DATA_DIR = Join-Path $work 'test-data'
    $env:ELECTRON_BUILDER_CACHE = $cache
    $env:HTTP_PROXY = 'http://127.0.0.1:1'
    $env:HTTPS_PROXY = $env:HTTP_PROXY
    $env:ALL_PROXY = $env:HTTP_PROXY
    $guard = (Join-Path $shell 'build-network-guard.cjs').Replace('\', '/')
    $env:NODE_OPTIONS = '--require="' + $guard + '"'
    $node = Join-Path $bundledNode 'node.exe'
    $buildNodeVersion = & $buildNode -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or !$buildNodeVersion) { throw 'Cannot identify build Node.' }
    Confirm-InputHash $node $pins.nodeExeSha256
    if ((& $node -p 'process.versions.node') -ne $pins.nodeVersion -or $LASTEXITCODE -ne 0) {
        throw 'Bundled Node version mismatch.'
    }

    Push-Location $repo
    try {
        $env:TEMP = $env:TMP = if ($web -ne $snapshot) { Split-Path $web -Parent } else { $tempDirectory }
        Invoke-PackagingStep -Name 'desktop-test' -Program $node -Arguments @('--test', 'desktop/*.test.cjs')
    } finally {
        $env:TEMP = $env:TMP = $tempDirectory
        Pop-Location
    }
    Push-Location $web
    try {
        Invoke-PackagingStep -Name 'typecheck' -Program $npm -Arguments @('run', 'typecheck')
        Invoke-PackagingStep -Name 'lint' -Program $npm -Arguments @('run', 'lint', '--', '--max-warnings=0')
        Invoke-PackagingStep -Name 'test' -Program $npm -Arguments @('run', 'test')
        Copy-Item -LiteralPath (Join-Path $desktop 'middleware.ts') -Destination (Join-Path $web 'src/middleware.ts')
        $sourceJson = & $node $checker source $work $web
        if ($LASTEXITCODE -ne 0 -or !$sourceJson) { throw 'Cannot identify staged sources.' }
        if ($web -ne $snapshot) {
            # Preserve the source comparisons used by the independent signed R1/R2 fixtures.
            Copy-PackagingTree (Join-Path $web 'src') (Join-Path $snapshot 'src')
            foreach ($name in 'next.config.ts', 'package-lock.json', 'postcss.config.mjs', 'tsconfig.json') {
                Copy-Item -LiteralPath (Join-Path $web $name) -Destination $snapshot
            }
        }
        $env:APP_DESKTOP_BUILD = '1'
        Invoke-PackagingStep -Name 'build' -Program $npm -Arguments @('run', 'build')
    } finally { Pop-Location }

    $standalone = Join-Path $web '.next/standalone'
    $payload = Join-Path $work 'payload/workbench'
    if (-not (Test-Path -LiteralPath (Join-Path $standalone 'server.js') -PathType Leaf)) {
        throw 'Next.js standalone build did not produce server.js.'
    }
    Copy-PackagingTree $standalone $payload
    Copy-Item -LiteralPath (Join-Path $work 'THIRD_PARTY_NOTICES.txt') -Destination $payload
    Copy-PackagingTree (Join-Path $web '.next/static') (Join-Path $payload '.next/static')
    if (Test-Path -LiteralPath (Join-Path $web 'public') -PathType Container) {
        Copy-PackagingTree (Join-Path $web 'public') (Join-Path $payload 'public')
    }
    if (-not (Test-Path -LiteralPath (Join-Path $payload 'node_modules/next/dist/server/lib/start-server.js') -PathType Leaf)) {
        throw 'Traced production dependencies are missing.'
    }

    if ($CandidateVersion) {
        Invoke-PackagingStep -Name 'path-scan' -Program $node -Arguments @($checker, 'scan', $payload, $repo, $previousEnvironment['USERPROFILE'])
    }
    Push-Location $shell
    try {
        $eslint = Join-Path $web 'node_modules/eslint/bin/eslint.js'
        Invoke-PackagingStep -Name 'shell-lint' -Program $node -Arguments @($eslint, '--no-config-lookup', '--rule', 'no-unused-vars:error', '--rule', 'no-unreachable:error', '--max-warnings=0', '*.cjs')
        if ($ForSigning) { $env:WX_RELEASE_STAGE_KEY_SHA256 = $stage.manifestKeySha256 }
        Invoke-PackagingStep -Name 'pack' -Program $node -Arguments @('node_modules/electron-builder/cli.js', '--config', $builder, '--win', 'nsis', '--x64', '--publish', 'never')
    } finally { Pop-Location }
    $sourceAfter = & $node $checker source $work $web
    if ($LASTEXITCODE -ne 0 -or $sourceAfter -cne $sourceJson) { throw 'Staged inputs changed during packaging.' }
} finally {
    foreach ($key in [Environment]::GetEnvironmentVariables('Process').Keys) {
        if (-not $previousEnvironment.Contains($key)) { [Environment]::SetEnvironmentVariable($key, $null, 'Process') }
    }
    foreach ($key in $previousEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, [string]$previousEnvironment[$key], 'Process')
    }
}

if ($ForSigning) {
    $after = Get-SigningStage
    if (($after | ConvertTo-Json -Compress) -cne ($stage | ConvertTo-Json -Compress)) {
        throw 'Release inputs changed during packaging. No installer approved.'
    }
}
$installer = @(Get-ChildItem -LiteralPath (Join-Path $work 'dist') -Filter '*-Setup.exe' -File)
if ($installer.Count -ne 1) { throw 'Expected exactly one generated installer.' }
$null = New-Item -ItemType Directory -Path $release
Copy-Item -LiteralPath $installer[0].FullName -Destination $release
Copy-Item -LiteralPath $logs -Destination $release -Recurse
$copied = Join-Path $release $installer[0].Name
$sha = (Get-ArtifactSha256 $copied)
if ($sha -ne (Get-ArtifactSha256 $installer[0].FullName)) {
    throw 'Installer copy changed after packaging.'
}
Set-Content -LiteralPath (Join-Path $release 'SHA256.txt') -Encoding Ascii -Value ($sha + '  ' + $installer[0].Name)
$receipt = [ordered]@{
    runId = $runId
    source = $sourceJson | ConvertFrom-Json
    checkout = $identity
    buildNode = $buildNodeVersion
    steps = $steps
    version = $package.version
    installer = $installer[0].Name
    sha256 = $sha
    node = $pins.nodeVersion
    electron = $pins.electronVersion
    profile = $buildProfile
    runtimeMode = $runtimeMode
    updatePolicy = if ($CandidateVersion) { $profileConfig.kind } else { 'offline' }
    releaseUpdateEnabled = [bool]$ForSigning
    signed = $false
}
if ($CandidateVersion) {
    $receipt.asarSha256 = Get-ArtifactSha256 (Join-Path $work 'dist/win-unpacked/resources/app.asar')
    $receipt.executableSha256 = Get-ArtifactSha256 (Join-Path $work 'dist/win-unpacked/WechatNotionWorkbench.exe')
}
if ($ForSigning) {
    $receipt.signingStage = $stage
    Write-Warning 'UNSIGNED signing input only. Do not install, publish or distribute.'
}
$receipt | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $release 'build.json') -Encoding UTF8
Write-Information "RUN_ID=$runId" -InformationAction Continue
Write-Information "WEB_STAGE=$web" -InformationAction Continue
Write-Information "INSTALLER=$copied" -InformationAction Continue
Write-Information "STAGING=$work" -InformationAction Continue

