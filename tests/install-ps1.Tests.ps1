# Pester v5 tests of public/install.ps1 (run in Ubuntu CI by WEB-11 with Pester and PSScriptAnalyzer).
# The same file runs today without any PowerShell Gallery module: tests/install-ps1-run.ps1 executes
# these exact Describe/It/Should blocks with a small Pester-compatible runner (Chief m-533, Option B).
#
# The real script is run as a whole for parameters, environment variables, D-6 and ConstrainedLanguage.
# Everything else runs the script's own functions (the `# lib: begin` ... `# lib: end` section, dot-
# sourced unchanged) with the few functions that touch Windows (platform, registry, processes, the
# setup run, the service, the junction) replaced by stand-ins, against the real signed feed and host
# manifests in tests/fixtures/install served through CONSENSFLOW4_INSTALL_SOURCE. The verifying keys
# are never replaced: tampered fixtures must be refused by the real k1/k2 check.

BeforeAll {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    $script:Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    $script:Installer = Join-Path (Join-Path $Repo 'public') 'install.ps1'
    $script:Fixtures = Join-Path (Join-Path $Repo 'tests') (Join-Path 'fixtures' 'install')
    $script:CacheDir = Join-Path (Join-Path $Repo 'tests') '.cache'
    $script:InstallerText = Get-Content -Raw -LiteralPath $Installer
    $script:Version = '4.0.0-alpha.25'
    $script:K1 = 'DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ='
    $script:OnWindows = [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT
    $script:EnvNames = @(
        'CONSENSFLOW4_INSTALL_SOURCE', 'CONSENSFLOW4_CHANNEL', 'CONSENSFLOW4_VERSION', 'CONSENSFLOW4_MODE',
        'CONSENSFLOW4_INSTALL_DIR', 'CONSENSFLOW4_HOME', 'CONSENSFLOW4_NO_SERVICE', 'CONSENSFLOW4_DRY_RUN'
    )
    $script:AppDir = 'C:\Users\tester\AppData\Local\Programs\ConsensFlow 4'

    $libMatch = [regex]::Match($InstallerText, '(?s)# lib: begin\r?\n(.*?)# lib: end')
    if (-not $libMatch.Success) { throw 'install.ps1 has no lib section' }
    . ([scriptblock]::Create($libMatch.Groups[1].Value))

    $script:Scratch = Join-Path ([System.IO.Path]::GetTempPath()) ('cf4-install-ps1-tests.' + [guid]::NewGuid().ToString('N'))
    [void][System.IO.Directory]::CreateDirectory($Scratch)

    function New-TestDir([string]$Name) {
        $dir = Join-Path $Scratch ($Name + '.' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        [void][System.IO.Directory]::CreateDirectory($dir)
        $dir
    }

    function Get-FixturePath([string]$Relative) {
        $path = $Fixtures
        foreach ($part in $Relative.Split('/')) { $path = Join-Path $path $part }
        $path
    }

    # An offline mirror: feeds/alpha.json and every host manifest + .sig from the fixtures, then the
    # given files (a fixture path relative to tests/fixtures/install, a byte array, or text).
    function New-TestSource([hashtable]$Feeds = @{ 'alpha.json' = 'feeds/alpha.json' }, [hashtable]$History = @{}, [hashtable]$Assets = @{}) {
        $dir = New-TestDir 'source'
        $feedsDir = Join-Path $dir 'feeds'
        $historyDir = Join-Path $feedsDir 'history'
        $assetsDir = Join-Path $dir 'assets'
        foreach ($d in @($feedsDir, $historyDir, $assetsDir)) { [void][System.IO.Directory]::CreateDirectory($d) }
        foreach ($name in $Feeds.Keys) { Copy-Item -LiteralPath (Get-FixturePath $Feeds[$name]) -Destination (Join-Path $feedsDir $name) }
        foreach ($name in $History.Keys) { Copy-Item -LiteralPath (Get-FixturePath $History[$name]) -Destination (Join-Path $historyDir $name) }
        foreach ($file in Get-ChildItem -LiteralPath (Get-FixturePath 'assets')) { Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $assetsDir $file.Name) }
        foreach ($name in $Assets.Keys) {
            $content = $Assets[$name]
            $destination = Join-Path $assetsDir $name
            if ($content -is [byte[]]) { [System.IO.File]::WriteAllBytes($destination, $content) }
            elseif ([string]$content -match '\A[A-Za-z0-9._/-]+\z' -and (Test-Path -LiteralPath (Get-FixturePath ([string]$content)) -PathType Leaf)) { Copy-Item -LiteralPath (Get-FixturePath $content) -Destination $destination -Force }
            else { [System.IO.File]::WriteAllText($destination, [string]$content) }
        }
        $dir
    }

    # Stand-ins for the functions that touch Windows; dot-source into an It block, then adjust.
    $script:WindowsStubs = {
        $FakePlatform = @{ IsWindows = $true; Version = '10.0.26100'; Arch = 'AMD64' }
        $FakeEntries = @{}
        $FakeAppx = $false
        $FakeProcesses = @()
        $FakeSetupExit = 0
        $FakeInstalledVersion = $Version
        $SetupCalls = New-Object System.Collections.Generic.List[object]
        $ServiceCalls = New-Object System.Collections.Generic.List[object]
        function Get-Cf4Platform { $FakePlatform }
        function Get-Cf4UninstallEntry([string]$Scope) { if ($FakeEntries.ContainsKey($Scope)) { return $FakeEntries[$Scope] }; $null }
        function Test-Cf4AppxInstalled { $FakeAppx }
        function Get-Cf4Processes { $FakeProcesses }
        function Start-Cf4Setup([string]$Path, [string]$InstallDir) {
            $locked = $null
            if ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT) {
                try { $writer = [System.IO.File]::Open($Path, 'Open', 'ReadWrite', 'ReadWrite'); $writer.Dispose(); $locked = $false } catch { $locked = $true }
            }
            $SetupCalls.Add(@{ Path = $Path; InstallDir = $InstallDir; Sha256 = (Get-Cf4FileSha256 $Path); Locked = $locked })
            if ($FakeSetupExit -eq 0) { $FakeEntries['User'] = @{ DisplayVersion = $FakeInstalledVersion; InstallLocation = $InstallDir } }
            $FakeSetupExit
        }
        function Invoke-Cf4HostService([string]$Release, [string]$Home4) { $ServiceCalls.Add(@{ Release = $Release; Home = $Home4 }); 0 }
    }

    # Runs Resolve-Cf4Options + Invoke-Cf4Install with the given parameters and environment (every
    # CONSENSFLOW4_* variable cleared first, restored after): the host output, the result, the error.
    function Invoke-TestInstall([hashtable]$Bound, [string]$Source, [hashtable]$Environment = @{}) {
        $saved = @{}
        foreach ($name in $EnvNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); [Environment]::SetEnvironmentVariable($name, $null) }
        $output = New-Object System.Collections.Generic.List[string]
        $result = $null
        $errorText = ''
        try {
            if ($Source) { [Environment]::SetEnvironmentVariable('CONSENSFLOW4_INSTALL_SOURCE', $Source) }
            foreach ($name in $Environment.Keys) { [Environment]::SetEnvironmentVariable($name, [string]$Environment[$name]) }
            try {
                Invoke-Cf4Install (Resolve-Cf4Options $Bound) 6>&1 | ForEach-Object {
                    if ($_ -is [System.Management.Automation.InformationRecord]) { $output.Add([string]$_.MessageData) } else { $result = $_ }
                }
            } catch {
                $errorText = $_.Exception.Message
            }
        } finally {
            foreach ($name in $EnvNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
        }
        @{ Output = ($output -join "`n"); Result = $result; Error = $errorText }
    }

    # Runs $Run (which calls the real script, `& $Installer -Some -Parameters`) in this process with the
    # given environment: '' or the error. Parameters are written out, as a person would type them.
    function Invoke-TestScript([scriptblock]$Run, [hashtable]$Environment = @{}) {
        $saved = @{}
        foreach ($name in $EnvNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name); [Environment]::SetEnvironmentVariable($name, $null) }
        try {
            foreach ($name in $Environment.Keys) { [Environment]::SetEnvironmentVariable($name, [string]$Environment[$name]) }
            try { $null = & $Run 6>&1; '' } catch { $_.Exception.Message }
        } finally {
            foreach ($name in $EnvNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
        }
    }

    function ConvertFrom-Hex([string]$Hex) {
        $bytes = New-Object byte[] ($Hex.Length / 2)
        for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($Hex.Substring(2 * $i, 2), 16) }
        , $bytes
    }

    # RFC 8032 section 7.1: tests 1-3 and SHA(abc).
    $script:Rfc8032 = @(
        @{ Key = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'; Message = ''
            Signature = 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b' },
        @{ Key = '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c'; Message = '72'
            Signature = '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00' },
        @{ Key = 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025'; Message = 'af82'
            Signature = '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a' },
        @{ Key = 'ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf'
            Message = 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f'
            Signature = 'dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704' }
    )

    # The signature with S replaced by S + L: the point equation still holds, so only S < L refuses it.
    function Get-MalleableSignature([byte[]]$Signature) {
        $s = Cf4Number ([byte[]]$Signature[32..63])
        $bigger = $BI::Add($s, $Cf4L)
        $out = [byte[]]$Signature.Clone()
        $tail = Cf4Bytes $bigger 32
        [Array]::Copy($tail, 0, $out, 32, 32)
        , $out
    }

    function New-TestZip([string]$Path, [object[]]$Entries) {
        Add-Type -AssemblyName System.IO.Compression
        $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew)
        $zip = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($item in $Entries) {
                $entry = $zip.CreateEntry([string]$item.Name)
                if ($item.ContainsKey('Unix')) { $entry.ExternalAttributes = [int]($item.Unix -shl 16) }
                $writer = $entry.Open()
                $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$item.Data)
                $writer.Write($bytes, 0, $bytes.Length)
                $writer.Dispose()
            }
        } finally {
            $zip.Dispose()
            $stream.Dispose()
        }
    }

    # The real release file $Name from tests/.cache (gitignored), downloaded once; '' when it cannot be had.
    function Get-CachedRelease([string]$Name) {
        $path = Join-Path $CacheDir $Name
        if (Test-Path -LiteralPath $path -PathType Leaf) { return $path }
        try {
            [void][System.IO.Directory]::CreateDirectory($CacheDir)
            Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/ngvoicu/consensflow-4/releases/download/v$Version/$Name" -OutFile $path
            return $path
        } catch {
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
            return ''
        }
    }
}

AfterAll {
    Remove-Item -LiteralPath $Scratch -Recurse -Force -ErrorAction SilentlyContinue
}

Describe 'install.ps1: shape' {
    It 'parses with no errors' {
        $tokens = $null
        $errors = $null
        [void][System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        @($errors).Count | Should -Be 0
    }

    It 'runs everything inside one script block invoked on the last line' {
        $InstallerText.TrimEnd() | Should -Match '\} @args\z'
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        @($ast.EndBlock.Statements).Count | Should -Be 1
    }

    It 'never calls exit' {
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.ExitStatementAst] }, $true)).Count | Should -Be 0
    }

    It 'takes exactly the documented parameters, -HostOnly and never -Host' {
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        $block = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.ScriptBlockAst] -and $null -ne $node.ParamBlock }, $true)
        $names = @($block.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath }) -join ','
        $names | Should -BeExactly 'HostOnly,Portable,Version,Alpha,InstallDir,HomeDir,NoService,DryRun,Help'
    }

    It 'checks the language mode before anything else' {
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        $block = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.ScriptBlockAst] -and $null -ne $node.ParamBlock }, $true)
        $block.EndBlock.Statements[0].Extent.Text | Should -Match 'LanguageMode -ne .FullLanguage.'
    }

    It 'pins k1 and k2 as literals, and reads only the documented environment variables' {
        [Convert]::ToBase64String((Get-Cf4TrustedKey 'k1')) | Should -BeExactly $K1
        [Convert]::ToBase64String((Get-Cf4TrustedKey 'k2')) | Should -BeExactly 'oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek='
        Get-Cf4TrustedKey 'k3' | Should -BeNullOrEmpty
        Get-Cf4TrustedKey 'K1' | Should -BeNullOrEmpty
        $found = @([regex]::Matches($InstallerText, 'CONSENSFLOW4_[A-Z_]+') | ForEach-Object { $_.Value } | Sort-Object -Unique) -join ','
        $found | Should -BeExactly 'CONSENSFLOW4_CHANNEL,CONSENSFLOW4_DRY_RUN,CONSENSFLOW4_HOME,CONSENSFLOW4_INSTALL_DIR,CONSENSFLOW4_INSTALL_SOURCE,CONSENSFLOW4_MODE,CONSENSFLOW4_NO_SERVICE,CONSENSFLOW4_VERSION'
        $InstallerText | Should -Not -Match '(?i)RunAs|-Verb\s'
    }

    It 'holds the setup file open (FileShare.Read) from its hash until it has run' {
        $tokens = $null
        $errors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
        $setup = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Install-Cf4Setup' }, $true)
        $try = $setup.Find({ param($node) $node -is [System.Management.Automation.Language.TryStatementAst] -and $node.Body.Extent.Text -match 'Start-Cf4Setup' }, $true)
        $try | Should -Not -BeNullOrEmpty
        $try.Body.Extent.Text | Should -Match 'Get-Cf4Sha256 \$held'
        $try.Finally.Extent.Text | Should -Match '\$held\.Dispose\(\)'
        $setup.Extent.Text | Should -Match '\$held = \[System\.IO\.File\]::Open\(\$setup, \[System\.IO\.FileMode\]::Open, \[System\.IO\.FileAccess\]::Read, \[System\.IO\.FileShare\]::Read\)'
    }

    It 'runs the setup quietly with /KEEP_HOST, and /D= last and unquoted' {
        $InstallerText | Should -Match ([regex]::Escape('-ArgumentList "/S /KEEP_HOST /D=$InstallDir"'))
        $InstallerText | Should -Match ([regex]::Escape("Windows builds are not Authenticode-signed yet; this installer verified ConsensFlow's Ed25519 release signature instead."))
    }
}

Describe 'install.ps1: parameters and environment (the real script)' {
    It 'refuses -Portable at once (D-6, fail-closed)' {
        $message = Invoke-TestScript { & $Installer -Portable }
        $message | Should -BeLike '*portable Windows builds are not installed by this script (fail-closed)*'
        $message | Should -BeLike '*not Ed25519-signed yet*'
        $message | Should -BeLike '*https://github.com/ngvoicu/consensflow-4/releases*'
    }

    It 'refuses CONSENSFLOW4_MODE=<Mode> at once (D-6)' -TestCases @(@{ Mode = 'portable' }, @{ Mode = 'PORTABLE' }, @{ Mode = ' portable ' }) {
        Invoke-TestScript { & $Installer } @{ CONSENSFLOW4_MODE = $Mode } | Should -BeLike '*portable Windows builds are not installed*'
    }

    It 'refuses -Portable before any other option is looked at' {
        Invoke-TestScript { & $Installer -Portable -HostOnly -DryRun -Version 'not-a-version' } | Should -BeLike '*portable Windows builds are not installed*'
    }

    It 'refuses an unknown parameter' {
        Invoke-TestScript { & $Installer -Bogus } | Should -BeLike '*Bogus*'
    }

    It 'refuses the version <Bad>' -TestCases @(@{ Bad = '4.0' }, @{ Bad = '../4.0.0' }, @{ Bad = '4.0.0/..' }, @{ Bad = '4.0.0?x' }, @{ Bad = '04.0.0' }, @{ Bad = '4.0.0+build' }, @{ Bad = '4.0.0-' }) {
        Invoke-TestScript { & $Installer -Version $Bad } | Should -BeLike '*a version is a release number*'
        Invoke-TestScript { & $Installer } @{ CONSENSFLOW4_VERSION = $Bad } | Should -BeLike '*a version is a release number*'
    }

    It 'refuses an unknown channel or mode' {
        Invoke-TestScript { & $Installer } @{ CONSENSFLOW4_CHANNEL = 'beta' } | Should -BeLike "*CONSENSFLOW4_CHANNEL is 'stable' or 'alpha', not 'beta'*"
        Invoke-TestScript { & $Installer } @{ CONSENSFLOW4_MODE = 'msix' } | Should -BeLike "*CONSENSFLOW4_MODE is 'setup' or 'host-only', not 'msix'*"
        Invoke-TestScript { & $Installer } @{ CONSENSFLOW4_DRY_RUN = 'maybe' } | Should -BeLike "*CONSENSFLOW4_DRY_RUN is 1 or 0, not 'maybe'*"
    }

    It 'prints its help without installing anything' {
        $text = & $Installer -Help 6>&1 | Out-String
        $text | Should -BeLike '*Install ConsensFlow 4 on this PC*'
        $text | Should -BeLike '*never touches*%USERPROFILE%\.consensflow*'
        $text | Should -BeLike '*-HostOnly*'
    }

    It 'refuses to run anywhere but Windows, after reading its options' {
        if ($OnWindows) { Set-ItResult -Skipped -Because 'this host is Windows'; return }
        Invoke-TestScript { & $Installer -DryRun } | Should -BeLike '*this is the installer for Windows*'
    }

    It 'refuses under ConstrainedLanguage before anything else' {
        $pwsh = (Get-Process -Id $PID).Path
        $command = "`$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; try { & '$($Installer.Replace("'", "''"))' -DryRun } catch { `$_.Exception.Message }"
        $output = & $pwsh -NoProfile -NonInteractive -Command $command 2>&1 | Out-String
        $output | Should -BeLike '*PowerShell runs in ConstrainedLanguage mode here*'
        $output | Should -BeLike '*Nothing was installed*'
    }

    It 'reads every option from its environment variable (irm | iex)' {
        $saved = @{}
        foreach ($name in $EnvNames) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
        try {
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_CHANNEL', 'alpha')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_VERSION', 'v4.0.0-alpha.24')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_MODE', 'host-only')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_HOME', '/tmp/cf4-home')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_NO_SERVICE', '1')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_DRY_RUN', 'true')
            [Environment]::SetEnvironmentVariable('CONSENSFLOW4_INSTALL_DIR', $null)
            $options = Resolve-Cf4Options @{}
            $options.Channel | Should -BeExactly 'alpha'
            $options.Version | Should -BeExactly '4.0.0-alpha.24'
            $options.VersionNamed | Should -BeTrue
            $options.HostOnly | Should -BeTrue
            $options.HomeDir | Should -BeExactly '/tmp/cf4-home'
            $options.NoService | Should -BeTrue
            $options.DryRun | Should -BeTrue
            $named = Resolve-Cf4Options @{ Version = '4.0.0-alpha.25'; DryRun = $false }
            $named.Version | Should -BeExactly '4.0.0-alpha.25'
            $named.DryRun | Should -BeFalse
        } finally {
            foreach ($name in $EnvNames) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
        }
    }

    It 'refuses options that do not go together' {
        { Resolve-Cf4Options @{ HostOnly = $true; InstallDir = 'C:\x' } } | Should -Throw -ExpectedMessage '*-InstallDir is for the desktop app*'
        { Resolve-Cf4Options @{ HomeDir = 'C:\x' } } | Should -Throw -ExpectedMessage '*-HomeDir and -NoService go with -HostOnly*'
        { Resolve-Cf4Options @{ NoService = $true } } | Should -Throw -ExpectedMessage '*-HomeDir and -NoService go with -HostOnly*'
    }
}

Describe 'install.ps1: Ed25519 (RFC 8032)' {
    It 'accepts RFC 8032 test vector <Index> and refuses it altered' -TestCases @(@{ Index = 0 }, @{ Index = 1 }, @{ Index = 2 }, @{ Index = 3 }) {
        $vector = $Rfc8032[$Index]
        $key = ConvertFrom-Hex $vector.Key
        $message = ConvertFrom-Hex $vector.Message
        $signature = ConvertFrom-Hex $vector.Signature
        Test-Cf4Ed25519 $key $message $signature | Should -BeTrue
        Test-Cf4Ed25519 $key (Cf4Join $message ([byte[]]@(33))) $signature | Should -BeFalse
        $flipped = [byte[]]$signature.Clone()
        $flipped[0] = $flipped[0] -bxor 1
        Test-Cf4Ed25519 $key $message $flipped | Should -BeFalse
    }

    It 'refuses S >= L (malleability) for vector <Index>' -TestCases @(@{ Index = 0 }, @{ Index = 1 }, @{ Index = 2 }, @{ Index = 3 }) {
        $vector = $Rfc8032[$Index]
        $signature = Get-MalleableSignature (ConvertFrom-Hex $vector.Signature)
        Test-Cf4Ed25519 (ConvertFrom-Hex $vector.Key) (ConvertFrom-Hex $vector.Message) $signature | Should -BeFalse
    }

    It 'refuses wrong lengths and a key that is not a curve point' {
        $vector = $Rfc8032[0]
        $key = ConvertFrom-Hex $vector.Key
        $signature = ConvertFrom-Hex $vector.Signature
        Test-Cf4Ed25519 ([byte[]]$key[0..30]) ([byte[]]@()) $signature | Should -BeFalse
        Test-Cf4Ed25519 $key ([byte[]]@()) ([byte[]]$signature[0..62]) | Should -BeFalse
        $notPoint = New-Object byte[] 32
        $notPoint[0] = 2
        Test-Cf4Ed25519 $notPoint ([byte[]]@()) $signature | Should -BeFalse
    }

    It 'reads only strict base64 signatures' {
        $good = [Convert]::ToBase64String((ConvertFrom-Hex $Rfc8032[0].Signature))
        (ConvertFrom-Cf4Signature $good).Length | Should -Be 64
        ConvertFrom-Cf4Signature ($good.Substring(0, 85) + 'B==') | Should -BeNullOrEmpty
        ConvertFrom-Cf4Signature ($good + "`n") | Should -BeNullOrEmpty
        ConvertFrom-Cf4Signature $good.Substring(4) | Should -BeNullOrEmpty
    }

    It 'verifies the real feed only over the domain prefix and its exact payload (k1)' {
        $feed = Get-Content -Raw -LiteralPath (Get-FixturePath 'feeds/alpha.json') | ConvertFrom-Json
        $signature = [Convert]::FromBase64String($feed.signature)
        $payload = [System.Text.Encoding]::UTF8.GetBytes($feed.payload)
        $domain = [System.Text.Encoding]::UTF8.GetBytes("cf4-desktop-feed-v1`n")
        Test-Cf4Ed25519 (Get-Cf4TrustedKey 'k1') (Cf4Join $domain $payload) $signature | Should -BeTrue
        Test-Cf4Ed25519 (Get-Cf4TrustedKey 'k1') $payload $signature | Should -BeFalse
        Test-Cf4Ed25519 (Get-Cf4TrustedKey 'k2') (Cf4Join $domain $payload) $signature | Should -BeFalse
    }

    It 'verifies the real <Target> host manifest over its exact bytes (k1)' -TestCases @(@{ Target = 'windows-x64' }, @{ Target = 'darwin-arm64' }, @{ Target = 'linux-x64' }) {
        $manifest = [System.IO.File]::ReadAllBytes((Get-FixturePath "assets/consensflow4-host-$Target-manifest.json"))
        $signature = ConvertFrom-Cf4Signature ([System.IO.File]::ReadAllText((Get-FixturePath "assets/consensflow4-host-$Target-manifest.sig")).Trim())
        Test-Cf4Ed25519 (Get-Cf4TrustedKey 'k1') $manifest $signature | Should -BeTrue
        Test-Cf4Ed25519 (Get-Cf4TrustedKey 'k1') ([byte[]]$manifest[0..($manifest.Length - 2)]) $signature | Should -BeFalse
    }
}

Describe 'install.ps1: the signed feed' {
    It 'verifies the real alpha.json' {
        $feed = Test-Cf4Feed (Get-FixturePath 'feeds/alpha.json') 'alpha' 'fixture'
        $feed.Version | Should -BeExactly $Version
        $feed.KeyId | Should -BeExactly 'k1'
        $feed.MinWindows | Should -BeExactly '10.0.19041'
        $target = Get-Cf4Target $feed 'windows-x64' 'windows-nsis-setup' '-setup.exe'
        $target.File | Should -BeExactly "ConsensFlow4-$Version-x64-setup.exe"
        $target.Size | Should -Be 12405322
    }

    It 'refuses <Name>' -TestCases @(
        @{ Name = 'a tampered signature'; File = 'tampered/feed-bad-signature.json'; Message = "*does not carry a valid Ed25519 signature by ConsensFlow 4's release key k1*" },
        @{ Name = 'a tampered payload'; File = 'tampered/feed-tampered-payload.json'; Message = '*does not carry a valid Ed25519 signature*' },
        @{ Name = 'movedTo added under the old signature'; File = 'tampered/feed-moved-to.json'; Message = '*does not carry a valid Ed25519 signature*' },
        @{ Name = 'an unknown keyId'; File = 'tampered/feed-unknown-keyid.json'; Message = "*signed by an unknown key 'k3' (trusted: k1, k2)*" },
        @{ Name = "k1's signature presented as k2's"; File = 'tampered/feed-k2-keyid.json'; Message = "*release key k2*" },
        @{ Name = 'envelope 2'; File = 'tampered/feed-envelope-2.json'; Message = '*unsupported envelope (expected 1)*' },
        @{ Name = 'a signature without the domain prefix'; File = 'tampered/feed-missing-domain.json'; Message = '*does not carry a valid Ed25519 signature*' }
    ) {
        { Test-Cf4Feed (Get-FixturePath $File) 'alpha' 'fixture' } | Should -Throw -ExpectedMessage $Message
    }

    It 'refuses a real alpha feed fetched as the stable channel' {
        { Test-Cf4Feed (Get-FixturePath 'feeds/alpha.json') 'stable' 'fixture' } | Should -Throw -ExpectedMessage "*signed for the 'alpha' channel*"
    }

    It 'refuses a payload with <Name>' -TestCases @(
        @{ Name = 'movedTo'; Key = 'movedTo'; Value = 'https://example.com/next'; Message = '*the alpha channel has moved to https://example.com/next*' },
        @{ Name = 'schema 2'; Key = 'schema'; Value = 2; Message = '*unsupported schema*' },
        @{ Name = 'another kind'; Key = 'kind'; Value = 'cf4-host-manifest'; Message = '*not a ConsensFlow 4 desktop feed*' },
        @{ Name = 'a beta version'; Key = 'version'; Value = '4.0.0-beta.1'; Message = '*may not carry the prerelease*' },
        @{ Name = 'a non-canonical version'; Key = 'version'; Value = 'v4.0.0'; Message = '*names no valid version*' },
        @{ Name = 'no targets'; Key = 'targets'; Value = $null; Message = '*lists no targets*' }
    ) {
        $feed = Get-Content -Raw -LiteralPath (Get-FixturePath 'feeds/alpha.json') | ConvertFrom-Json
        $payload = ConvertFrom-Cf4Json $feed.payload 'payload'
        if ($null -eq $Value) { $payload.PSObject.Properties.Remove($Key) }
        elseif ($null -ne $payload.PSObject.Properties[$Key]) { $payload.$Key = $Value }
        else { $payload | Add-Member -NotePropertyName $Key -NotePropertyValue $Value }
        { Test-Cf4FeedPayload $payload 'alpha' } | Should -Throw -ExpectedMessage $Message
    }

    It 'refuses a target URL outside the release' {
        $feed = Test-Cf4Feed (Get-FixturePath 'feeds/alpha.json') 'alpha' 'fixture'
        $feed.Targets.'windows-x64'.url = 'https://example.com/ConsensFlow4-4.0.0-alpha.25-x64-setup.exe'
        { Get-Cf4Target $feed 'windows-x64' 'windows-nsis-setup' '-setup.exe' } | Should -Throw -ExpectedMessage '*is not under https://github.com/ngvoicu/consensflow-4/releases/download/v4.0.0-alpha.25/*'
    }
}

Describe 'install.ps1: setup (Windows stood in for)' {
    It 'plans the real feed''s setup.exe on a dry run, falling back from stable.json' {
        . $WindowsStubs
        $run = Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)
        $run.Error | Should -BeNullOrEmpty
        $run.Output | Should -BeLike '*there is no stable ConsensFlow 4 release yet (stable.json: 404); using the alpha channel.*'
        $run.Output | Should -BeLike "*ConsensFlow 4 $Version (alpha channel, windows-x64): feed signed by release key k1*"
        $run.Output | Should -BeLike "*dry run: would download https://github.com/ngvoicu/consensflow-4/releases/download/v$Version/ConsensFlow4-$Version-x64-setup.exe*"
        $run.Output | Should -BeLike '*nothing was changed.*'
        $SetupCalls.Count | Should -Be 0
    }

    It 'uses the per-user default folder and the alpha channel from the environment' {
        . $WindowsStubs
        $savedLocal = $env:LOCALAPPDATA
        try {
            $env:LOCALAPPDATA = 'C:\Users\tester\AppData\Local'
            $run = Invoke-TestInstall @{} (New-TestSource) @{ CONSENSFLOW4_CHANNEL = 'alpha'; CONSENSFLOW4_DRY_RUN = '1' }
        } finally {
            $env:LOCALAPPDATA = $savedLocal
        }
        $run.Error | Should -BeNullOrEmpty
        $run.Output | Should -Not -BeLike '*stable.json: 404*'
        $run.Result.InstallDir | Should -BeExactly $AppDir
    }

    It 'refuses Windows below the floor' {
        . $WindowsStubs
        $FakePlatform.Version = '10.0.19040'
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike "*needs Windows 10.0.19041 or later. This PC has Windows 10.0.19040*"
    }

    It 'refuses a PC that is not x64' {
        . $WindowsStubs
        $FakePlatform.Arch = 'ARM64'
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike '*made for x64 PCs*'
    }

    It 'refuses next to a machine-wide install' {
        . $WindowsStubs
        $FakeEntries['Machine'] = @{ DisplayVersion = '4.0.0-alpha.20'; InstallLocation = 'C:\Program Files\ConsensFlow 4' }
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike '*is installed for all users of this PC*'
    }

    It 'refuses next to a Store (MSIX) install' {
        . $WindowsStubs
        $FakeAppx = $true
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike '*Microsoft Store*'
    }

    It 'refuses a downgrade without -Version and allows it with -Version' {
        . $WindowsStubs
        $FakeEntries['User'] = @{ DisplayVersion = '99.0.0'; InstallLocation = $AppDir }
        (Invoke-TestInstall @{ DryRun = $true } (New-TestSource)).Error | Should -BeLike "*ConsensFlow 4 99.0.0 is installed, newer than $Version*-Version $Version*"
        $named = Invoke-TestInstall @{ DryRun = $true; Version = $Version } (New-TestSource)
        $named.Error | Should -BeNullOrEmpty
        $named.Output | Should -BeLike '*(replacing 99.0.0)*'
        $named.Result.InstallDir | Should -BeExactly $AppDir
    }

    It 'refuses while cf-host.exe runs anywhere (D-8), pointing at the in-app updater' {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-host'; Path = 'C:\Users\tester\.consensflow4\releases\4.0.0-alpha.20\cf-host.exe'; Id = 4242 })
        $run = Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)
        $run.Error | Should -BeLike '*cf-host.exe is running (process 4242), and the setup would stop it*'
        $run.Error | Should -BeLike '*in-app updater*'
        $run.Error | Should -BeLike '*the installer never stops it*'
    }

    It 'refuses while cf-desktop.exe runs from the install folder' {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = "$AppDir\cf-desktop.exe"; Id = 7 })
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike "*ConsensFlow 4 is running from $AppDir*"
    }

    It 'goes on while a ConsensFlow 4 runs from another folder' {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = 'C:\Users\tester\AppData\Local\ConsensFlow4\portable\x\cf-desktop.exe'; Id = 7 })
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeNullOrEmpty
    }

    It 'refuses the install folder <Label>' -TestCases @(
        @{ Label = 'relative\dir'; Bad = 'relative\dir' }, @{ Label = 'with a quote'; Bad = 'C:\with"quote' },
        @{ Label = 'with a newline'; Bad = "C:\with`nnewline" }, @{ Label = 'C:\a\..\b'; Bad = 'C:\a\..\b' }, @{ Label = 'C:\a:b'; Bad = 'C:\a:b' }
    ) {
        . $WindowsStubs
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $Bad } (New-TestSource)).Error | Should -BeLike '*cannot be the install folder*'
    }

    It 'refuses a setup.exe of the wrong size, and never runs it' {
        . $WindowsStubs
        $source = New-TestSource -Assets @{ "ConsensFlow4-$Version-x64-setup.exe" = [byte[]](1, 2, 3) }
        (Invoke-TestInstall @{ InstallDir = $AppDir } $source).Error | Should -BeLike '*-x64-setup.exe is 3 bytes; the signed feed says 12405322.*'
        $SetupCalls.Count | Should -Be 0
    }

    It 'refuses a setup.exe of the right size and the wrong SHA-256, and never runs it' {
        . $WindowsStubs
        $source = New-TestSource -Assets @{ "ConsensFlow4-$Version-x64-setup.exe" = (New-Object byte[] 12405322) }
        (Invoke-TestInstall @{ InstallDir = $AppDir } $source).Error | Should -BeLike '*-x64-setup.exe has SHA-256 *; the signed feed says 1593a357*'
        $SetupCalls.Count | Should -Be 0
    }

    It 'runs the verified real setup.exe once, held open, into the folder, and checks the version after' {
        . $WindowsStubs
        $cached = Get-CachedRelease "ConsensFlow4-$Version-x64-setup.exe"
        if (-not $cached) { Set-ItResult -Skipped -Because 'the real setup.exe could not be downloaded'; return }
        $source = New-TestSource -Assets @{ "ConsensFlow4-$Version-x64-setup.exe" = [System.IO.File]::ReadAllBytes($cached) }
        $run = Invoke-TestInstall @{ InstallDir = $AppDir } $source
        $run.Error | Should -BeNullOrEmpty
        $run.Output | Should -BeLike "*Windows builds are not Authenticode-signed yet; this installer verified ConsensFlow's Ed25519 release signature instead.*"
        $SetupCalls.Count | Should -Be 1
        $SetupCalls[0].InstallDir | Should -BeExactly $AppDir
        $SetupCalls[0].Sha256 | Should -BeExactly '1593a357cde5db03a9da5ff5a677eb901d96c9cefbc1a7efde3ed444eefe419e'
        if ($OnWindows) { $SetupCalls[0].Locked | Should -BeTrue }
        $run.Result.Version | Should -BeExactly $Version
    }

    It 'fails when the setup reports another version after running' {
        . $WindowsStubs
        $cached = Get-CachedRelease "ConsensFlow4-$Version-x64-setup.exe"
        if (-not $cached) { Set-ItResult -Skipped -Because 'the real setup.exe could not be downloaded'; return }
        $FakeInstalledVersion = '4.0.0-alpha.1'
        $source = New-TestSource -Assets @{ "ConsensFlow4-$Version-x64-setup.exe" = [System.IO.File]::ReadAllBytes($cached) }
        (Invoke-TestInstall @{ InstallDir = $AppDir } $source).Error | Should -BeLike "*Windows lists ConsensFlow 4 as version '4.0.0-alpha.1', not $Version*"
    }
}

Describe 'install.ps1: the host (-HostOnly, Windows stood in for)' {
    It 'verifies the real windows-x64 host manifest on a dry run' {
        . $WindowsStubs
        $home4 = Join-Path (New-TestDir 'host') 'home'
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; DryRun = $true } (New-TestSource)
        $run.Error | Should -BeNullOrEmpty
        $run.Output | Should -BeLike "*ConsensFlow 4 host $Version (alpha channel, windows-x64): feed signed by k1, host manifest signed by k1*"
        $run.Output | Should -BeLike '*consensflow4-host-windows-x64.zip*'
        Test-Path -LiteralPath $home4 | Should -BeFalse
    }

    It 'refuses a tampered host manifest' {
        . $WindowsStubs
        $real = [System.IO.File]::ReadAllText((Get-FixturePath 'assets/consensflow4-host-windows-x64-manifest.json'))
        $source = New-TestSource -Assets @{ 'consensflow4-host-windows-x64-manifest.json' = $real.Replace('"size": 1116', '"size": 1117') }
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = (Join-Path (New-TestDir 'host') 'home'); DryRun = $true } $source
        $run.Error | Should -BeLike "*consensflow4-host-windows-x64-manifest.json does not carry a valid Ed25519 signature by ConsensFlow 4's release keys (k1, k2)*"
    }

    It 'refuses a validly signed manifest for another target' {
        . $WindowsStubs
        $source = New-TestSource -Assets @{
            'consensflow4-host-windows-x64-manifest.json' = 'assets/consensflow4-host-linux-x64-manifest.json'
            'consensflow4-host-windows-x64-manifest.sig' = 'assets/consensflow4-host-linux-x64-manifest.sig'
        }
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = (Join-Path (New-TestDir 'host') 'home'); DryRun = $true } $source
        $run.Error | Should -BeLike "*is for target 'linux-x64', not windows-x64*"
    }

    It 'refuses a newer current host (current.txt) without -Version' {
        . $WindowsStubs
        $home4 = New-TestDir 'host'
        [System.IO.File]::WriteAllText((Join-Path $home4 'current.txt'), (Join-Path (Join-Path $home4 'releases') '99.0.0') + "`n")
        (Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; DryRun = $true } (New-TestSource)).Error | Should -BeLike "*ConsensFlow 4 host 99.0.0 is current in*newer than $Version*"
        $named = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; DryRun = $true; Version = $Version } (New-TestSource)
        $named.Error | Should -BeNullOrEmpty
        $named.Output | Should -BeLike '*(current: 99.0.0)*'
    }

    It 'refuses while cf-host.exe runs' {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-host'; Path = 'C:\x\cf-host.exe'; Id = 99 })
        (Invoke-TestInstall @{ HostOnly = $true; HomeDir = (New-TestDir 'host'); DryRun = $true } (New-TestSource)).Error | Should -BeLike '*cf-host.exe is running (process 99)*never stops it*'
    }

    It 'refuses ConsensFlow 3''s home' {
        . $WindowsStubs
        $profile4 = New-TestDir 'profile'
        $savedProfile = $env:USERPROFILE
        try {
            $env:USERPROFILE = $profile4
            $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = (Join-Path $profile4 '.consensflow'); DryRun = $true } (New-TestSource)
        } finally {
            $env:USERPROFILE = $savedProfile
        }
        $run.Error | Should -BeLike '*ConsensFlow 3''s .consensflow (or inside it) or the profile folder itself*'
    }

    It 'refuses an archive whose SHA-256 is not the manifest''s' {
        . $WindowsStubs
        $zip = Join-Path (New-TestDir 'zip') 'fake.zip'
        New-TestZip $zip @(@{ Name = 'cf-host.exe'; Data = 'x' })
        $source = New-TestSource -Assets @{ 'consensflow4-host-windows-x64.zip' = [System.IO.File]::ReadAllBytes($zip) }
        $home4 = Join-Path (New-TestDir 'host') 'home'
        (Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; NoService = $true } $source).Error | Should -BeLike '*consensflow4-host-windows-x64.zip has SHA-256 *; the signed manifest says 0133f252*'
        Test-Path -LiteralPath (Join-Path (Join-Path $home4 'releases') $Version) | Should -BeFalse
    }

    It 'installs the real host zip into a temporary home, every file verified' {
        . $WindowsStubs
        $cached = Get-CachedRelease 'consensflow4-host-windows-x64.zip'
        if (-not $cached) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $source = New-TestSource -Assets @{ 'consensflow4-host-windows-x64.zip' = [System.IO.File]::ReadAllBytes($cached) }
        $home4 = Join-Path (New-TestDir 'host') 'home'
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4 } $source
        $run.Error | Should -BeNullOrEmpty
        $release = Join-Path (Join-Path $home4 'releases') $Version
        $manifest = Get-Content -Raw -LiteralPath (Get-FixturePath 'assets/consensflow4-host-windows-x64-manifest.json') | ConvertFrom-Json
        foreach ($file in $manifest.files) {
            $path = Join-Path $release $file.name
            (Get-Item -LiteralPath $path).Length | Should -Be $file.size
            Get-Cf4FileSha256 $path | Should -BeExactly $file.sha256
        }
        [System.IO.File]::ReadAllText((Join-Path $home4 'current.txt')) | Should -BeExactly "$release`n"
        $current = Get-Item -LiteralPath (Join-Path $home4 'current') -Force
        [System.IO.Path]::GetFullPath((Get-Cf4LinkTarget $current)) | Should -BeExactly ([System.IO.Path]::GetFullPath($release))
        $ServiceCalls.Count | Should -Be 1
        $ServiceCalls[0].Release | Should -BeExactly $release
        @(Get-ChildItem -LiteralPath (Join-Path $home4 'releases') -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly $Version
    }
}

Describe 'install.ps1: review fixes (T-212 #1-#11)' {
    BeforeAll {
        # A home with the real ConsensFlow 4 host alpha.25 installed from the cached zip, or $null.
        function New-InstalledTestHost {
            $cached = Get-CachedRelease 'consensflow4-host-windows-x64.zip'
            if (-not $cached) { return $null }
            $source = New-TestSource -Assets @{ 'consensflow4-host-windows-x64.zip' = [System.IO.File]::ReadAllBytes($cached) }
            $home4 = Join-Path (New-TestDir 'installed') 'home'
            $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; NoService = $true } $source
            if ($run.Error) { throw "the first install failed: $($run.Error)" }
            @{ Home = $home4; Source = $source; Release = (Join-Path (Join-Path $home4 'releases') $Version) }
        }

        function Get-TestTree([string]$Path) {
            (@(Get-ChildItem -LiteralPath $Path -Recurse -Force | ForEach-Object { $_.FullName.Substring($Path.Length) } | Sort-Object) -join '|')
        }

        function Get-TestFunctionText([string]$Name) {
            $tokens = $null
            $errors = $null
            $ast = [System.Management.Automation.Language.Parser]::ParseFile($Installer, [ref]$tokens, [ref]$errors)
            $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name }, $true).Extent.Text
        }

        # The real Start-Cf4Setup, kept before any test stands in for it.
        $script:RealStartSetup = ${function:Start-Cf4Setup}

        function New-TestLink([string]$Path, [string]$Target) {
            $type = if ($OnWindows) { 'Junction' } else { 'SymbolicLink' }
            $null = New-Item -ItemType $type -Path ([System.IO.Path]::GetDirectoryName($Path)) -Name ([System.IO.Path]::GetFileName($Path)) -Value $Target
        }
    }

    It '#1 returns cf-host''s exit code <Code> as one [int], what it prints going to the host' -TestCases @(@{ Code = 0 }, @{ Code = 3 }) {
        if ($OnWindows) { Set-ItResult -Skipped -Because 'the stand-in cf-host.exe is a shell script'; return }
        $release = New-TestDir 'service release'
        $argsFile = Join-Path $release 'args.txt'
        $program = Join-Path $release 'cf-host.exe'
        $text = @'
#!/bin/sh
printf '%s\n' "$*" > "ARGS"
echo '{'
echo '  "state": "running"'
echo '}'
exit CODE
'@
        [System.IO.File]::WriteAllText($program, $text.Replace('ARGS', $argsFile).Replace('CODE', [string]$Code))
        & (Get-Command chmod -CommandType Application | Select-Object -First 1).Source 755 $program
        $records = @(Invoke-Cf4HostService $release '/tmp/cf4 home' 6>&1)
        $values = @($records | Where-Object { $_ -isnot [System.Management.Automation.InformationRecord] })
        $printed = @($records | Where-Object { $_ -is [System.Management.Automation.InformationRecord] } | ForEach-Object { [string]$_.MessageData }) -join "`n"
        $values.Count | Should -Be 1
        ($values[0] -is [int]) | Should -BeTrue
        $values[0] | Should -Be $Code
        $printed | Should -BeLike '*"state": "running"*'
        [System.IO.File]::ReadAllText($argsFile).Trim() | Should -BeExactly "service install --mode user --from $release --home /tmp/cf4 home"
    }

    It '#2 refuses a ConsensFlow 4 running from the install folder written <Label>' -TestCases @(
        @{ Label = 'with a . segment'; Running = 'C:\Users\tester\AppData\Local\Programs\.\ConsensFlow 4\cf-desktop.exe' },
        @{ Label = 'with / separators'; Running = 'C:/Users/tester/AppData/Local/Programs/ConsensFlow 4/cf-desktop.exe' },
        @{ Label = 'with doubled separators and another case'; Running = 'c:\users\TESTER\AppData\\Local\Programs\consensflow 4\cf-desktop.exe' }
    ) {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = $Running; Id = 8 })
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike '*ConsensFlow 4 is running from*'
    }

    It '#2 normalizes an install folder given with / and . segments, for the checks and the setup' {
        . $WindowsStubs
        $given = 'C:/Users/tester/AppData/Local/./Programs/ConsensFlow 4/'
        $run = Invoke-TestInstall @{ DryRun = $true; InstallDir = $given } (New-TestSource)
        $run.Error | Should -BeNullOrEmpty
        $run.Result.InstallDir | Should -BeExactly $AppDir
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = "$AppDir\cf-desktop.exe"; Id = 8 })
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $given } (New-TestSource)).Error | Should -BeLike '*ConsensFlow 4 is running from*'
    }

    It '#2 refuses a running cf-desktop.exe whose location cannot be read' -TestCases @(@{ Label = 'null'; Running = $null }, @{ Label = 'empty'; Running = '' }) {
        . $WindowsStubs
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = $Running; Id = 9 })
        (Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource)).Error | Should -BeLike '*cf-desktop.exe, process 9) is running, and where it runs from cannot be read*'
    }

    It '#3 hands the setup /S /KEEP_HOST /D=<folder>, /D= last' {
        $text = Get-TestFunctionText 'Start-Cf4Setup'
        $text | Should -Match ([regex]::Escape('"/S /KEEP_HOST /D=$InstallDir"'))
        . $WindowsStubs
        $cached = Get-CachedRelease "ConsensFlow4-$Version-x64-setup.exe"
        if (-not $cached) { Set-ItResult -Skipped -Because 'the real setup.exe could not be downloaded'; return }
        # The real Start-Cf4Setup runs; only Start-Process is stood in for.
        function Start-Process { param([string]$FilePath, [string]$ArgumentList, [switch]$Wait, [switch]$PassThru) $SetupCalls.Add(@{ Arguments = $ArgumentList }); [pscustomobject]@{ ExitCode = 0 } }
        function Start-Cf4Setup([string]$Path, [string]$InstallDir) { & $RealStartSetup $Path $InstallDir }
        $source = New-TestSource -Assets @{ "ConsensFlow4-$Version-x64-setup.exe" = [System.IO.File]::ReadAllBytes($cached) }
        $FakeEntries['User'] = @{ DisplayVersion = $Version; InstallLocation = $AppDir }
        $run = Invoke-TestInstall @{ InstallDir = $AppDir; Version = $Version } $source
        $run.Error | Should -BeNullOrEmpty
        $SetupCalls.Count | Should -Be 1
        $SetupCalls[0].Arguments | Should -BeExactly "/S /KEEP_HOST /D=$AppDir"
    }

    It '#5 refuses a home that leads into ConsensFlow 3''s .consensflow through a link (<Label>), making nothing' -TestCases @(
        @{ Label = 'the leaf does not exist yet'; Leaf = 'cf4-home' },
        @{ Label = 'the link itself'; Leaf = '' },
        @{ Label = 'an existing folder inside'; Leaf = 'inside' }
    ) {
        . $WindowsStubs
        $profile4 = New-TestDir 'profile'
        $cf3 = Join-Path $profile4 '.consensflow'
        [void][System.IO.Directory]::CreateDirectory((Join-Path $cf3 'inside'))
        $link = Join-Path (New-TestDir 'elsewhere') 'link'
        New-TestLink $link $cf3
        $homeDir = if ($Leaf) { Join-Path $link $Leaf } else { $link }
        $before = Get-TestTree $cf3
        $savedProfile = $env:USERPROFILE
        try {
            $env:USERPROFILE = $profile4
            $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $homeDir; NoService = $true } (New-TestSource)
        } finally {
            $env:USERPROFILE = $savedProfile
        }
        $run.Error | Should -BeLike '*through its links*ConsensFlow 3''s .consensflow (or inside it)*'
        Get-TestTree $cf3 | Should -BeExactly $before
    }

    It '#5 refuses a releases folder that is a link' {
        . $WindowsStubs
        $home4 = New-TestDir 'linked-releases'
        New-TestLink (Join-Path $home4 'releases') (New-TestDir 'somewhere')
        (Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; DryRun = $true } (New-TestSource)).Error | Should -BeLike '*releases is a link or junction, which ConsensFlow 4 never makes*'
    }

    It '#6 leaves an existing release folder holding a stray file alone, refusing' {
        . $WindowsStubs
        $installed = New-InstalledTestHost
        if (-not $installed) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $stray = Join-Path $installed.Release 'my-notes.txt'
        [System.IO.File]::WriteAllText($stray, 'mine')
        $before = Get-TestTree $installed.Release
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $installed.Home; NoService = $true } $installed.Source
        $run.Error | Should -BeLike '*holds a file that is not part of the release: my-notes.txt*left alone*'
        [System.IO.File]::ReadAllText($stray) | Should -BeExactly 'mine'
        Get-TestTree $installed.Release | Should -BeExactly $before
        @(Get-ChildItem -LiteralPath (Join-Path $installed.Home 'releases') -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly $Version
    }

    It '#6 replaces an existing release that holds only its own files' {
        . $WindowsStubs
        $installed = New-InstalledTestHost
        if (-not $installed) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $installed.Home; NoService = $true } $installed.Source
        $run.Error | Should -BeNullOrEmpty
        @(Get-ChildItem -LiteralPath (Join-Path $installed.Home 'releases') -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly $Version
    }

    It '#7 never hands a path to cmd.exe' {
        $InstallerText | Should -Not -Match '(?i)cmd(\.exe)?\s+/[cdk]'
        $InstallerText | Should -Not -Match '(?i)\bmklink\b'
    }

    It '#7 points current at the release through a path holding & and spaces, replacing the previous link' {
        $home4 = New-TestDir 'a&b c'
        $first = Join-Path (Join-Path $home4 'releases') '4.0.0-alpha.24'
        $second = Join-Path (Join-Path $home4 'releases') $Version
        foreach ($d in @($first, $second)) { [void][System.IO.Directory]::CreateDirectory($d) }
        [System.IO.File]::WriteAllText((Join-Path $first 'keep.txt'), 'first')
        Set-Cf4CurrentJunction $home4 $first
        Set-Cf4CurrentJunction $home4 $second
        $item = Get-Item -LiteralPath (Join-Path $home4 'current') -Force
        [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) | Should -BeTrue
        [System.IO.Path]::GetFullPath((Get-Cf4LinkTarget $item)) | Should -BeExactly ([System.IO.Path]::GetFullPath($second))
        [System.IO.File]::ReadAllText((Join-Path $first 'keep.txt')) | Should -BeExactly 'first'
    }

    It '#7 throws on a current that is a real folder, leaving its files alone' {
        $home4 = New-TestDir 'real-current'
        $current = Join-Path $home4 'current'
        [void][System.IO.Directory]::CreateDirectory($current)
        [System.IO.File]::WriteAllText((Join-Path $current 'keep.txt'), 'mine')
        { Set-Cf4CurrentJunction $home4 (New-TestDir 'release') } | Should -Throw -ExpectedMessage '*is a folder, not a junction, so it was left alone*'
        [System.IO.File]::ReadAllText((Join-Path $current 'keep.txt')) | Should -BeExactly 'mine'
    }

    It '#8 puts the previous release and current.txt back when <Label>' -TestCases @(
        @{ Label = 'the junction cannot be made'; Fail = 'junction' },
        @{ Label = 'the new release cannot be moved into place'; Fail = 'move' }
    ) {
        . $WindowsStubs
        $installed = New-InstalledTestHost
        if (-not $installed) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $marker = Join-Path $installed.Release 'OpenConsole-LICENSE.txt'
        [System.IO.File]::WriteAllText($marker, 'the previous release')
        $currentTxt = Join-Path $installed.Home 'current.txt'
        [System.IO.File]::WriteAllText($currentTxt, "$($installed.Release)`nas it was`n")
        $currentBefore = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($currentTxt))
        if ($Fail -eq 'junction') {
            function Set-Cf4CurrentJunction([string]$Home4, [string]$Release) { throw 'no junction today' }
        } else {
            function Move-Cf4Directory([string]$From, [string]$To) {
                if ($From -like '*.staging.*') { throw 'no move today' }
                [System.IO.Directory]::Move($From, $To)
            }
        }
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $installed.Home; NoService = $true } $installed.Source
        $run.Error | Should -BeLike '*could not be put in place (*today*). Everything was put back as it was.*'
        [System.IO.File]::ReadAllText($marker) | Should -BeExactly 'the previous release'
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($currentTxt)) | Should -BeExactly $currentBefore
        @(Get-ChildItem -LiteralPath (Join-Path $installed.Home 'releases') -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly $Version
        @(Get-ChildItem -LiteralPath $installed.Home -Force -Filter '*.tmp').Count | Should -Be 0
    }

    It '#8 replaces current.txt through a sibling temporary file, never deleting it first' {
        $home4 = New-TestDir 'current-text'
        [System.IO.File]::WriteAllText((Join-Path $home4 'current.txt'), "old`n")
        Set-Cf4CurrentText $home4 '/x/releases/4.0.0'
        [System.IO.File]::ReadAllText((Join-Path $home4 'current.txt')) | Should -BeExactly "/x/releases/4.0.0`n"
        @(Get-ChildItem -LiteralPath $home4 -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly 'current.txt'
        Get-TestFunctionText 'Write-Cf4FileAtomically' | Should -Match ([regex]::Escape('[System.IO.File]::Replace($temporary, $Path, [NullString]::Value)'))
        Get-TestFunctionText 'Install-Cf4Host' | Should -Not -Match 'Delete\(\$currentTxt\)'
    }

    It '#2 refuses an install folder that is a link to the folder a cf-desktop.exe runs from (T-214)' {
        . $WindowsStubs
        $real = New-TestDir 'running-target'
        $link = Join-Path (New-TestDir 'link-parent') 'ConsensFlow 4'
        New-TestLink $link $real
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = (Join-Path $real 'cf-desktop.exe'); Id = 11 })
        { Assert-Cf4NotRunning $link $false } | Should -Throw -ExpectedMessage '*ConsensFlow 4 is running from*'
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = (Join-Path $link 'cf-desktop.exe'); Id = 12 })
        { Assert-Cf4NotRunning $real $false } | Should -Throw -ExpectedMessage '*ConsensFlow 4 is running from*'
        $FakeProcesses = @([pscustomobject]@{ Name = 'cf-desktop'; Path = (Join-Path (New-TestDir 'other') 'cf-desktop.exe'); Id = 13 })
        { Assert-Cf4NotRunning $link $false } | Should -Not -Throw
    }

    It '#6 refuses a release folder holding only an unsigned manifest.json, leaving it alone (T-214)' {
        . $WindowsStubs
        $cached = Get-CachedRelease 'consensflow4-host-windows-x64.zip'
        if (-not $cached) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $source = New-TestSource -Assets @{ 'consensflow4-host-windows-x64.zip' = [System.IO.File]::ReadAllBytes($cached) }
        $home4 = Join-Path (New-TestDir 'bogus-manifest') 'home'
        $release = Join-Path (Join-Path $home4 'releases') $Version
        [void][System.IO.Directory]::CreateDirectory($release)
        [System.IO.File]::WriteAllText((Join-Path $release 'manifest.json'), '{"not": "a release"}')
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $home4; NoService = $true } $source
        $run.Error | Should -BeLike "*holds manifest.json, which is not the release's own*so it was left alone*"
        [System.IO.File]::ReadAllText((Join-Path $release 'manifest.json')) | Should -BeExactly '{"not": "a release"}'
        Get-TestTree $release | Should -BeExactly ([System.IO.Path]::DirectorySeparatorChar + 'manifest.json')
        @(Get-ChildItem -LiteralPath (Join-Path $home4 'releases') -Force | ForEach-Object { $_.Name }) -join ',' | Should -BeExactly $Version
    }

    It '#8 points current back at the previous release when a junction to the new one was made before the failure (T-214)' {
        . $WindowsStubs
        $installed = New-InstalledTestHost
        if (-not $installed) { Set-ItResult -Skipped -Because 'the real host zip could not be downloaded'; return }
        $previous = Join-Path (Join-Path $installed.Home 'releases') '4.0.0-alpha.24'
        [void][System.IO.Directory]::CreateDirectory($previous)
        Set-Cf4CurrentText $installed.Home $previous
        Set-Cf4CurrentJunction $installed.Home $previous
        $currentTxt = Join-Path $installed.Home 'current.txt'
        $currentBefore = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($currentTxt))
        # The junction to the new release is made, then found wrong: the rollback must undo it.
        function Set-Cf4CurrentJunction([string]$Home4, [string]$Release) {
            Remove-Cf4CurrentLink (Join-Path $Home4 'current')
            New-Cf4CurrentLink $Home4 $Release
            throw 'the junction did not check out'
        }
        $run = Invoke-TestInstall @{ HostOnly = $true; HomeDir = $installed.Home; NoService = $true } $installed.Source
        $run.Error | Should -BeLike '*could not be put in place (the junction did not check out). Everything was put back as it was.*'
        $current = Get-Item -LiteralPath (Join-Path $installed.Home 'current') -Force
        Test-Cf4SameTarget (Get-Cf4LinkTarget $current) $previous $installed.Home | Should -BeTrue
        [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($currentTxt)) | Should -BeExactly $currentBefore
        @(Get-ChildItem -LiteralPath (Join-Path $installed.Home 'releases') -Force | ForEach-Object { $_.Name } | Sort-Object) -join ',' | Should -BeExactly "4.0.0-alpha.24,$Version"
    }

    It '#9 opens HKLM explicitly in both the 64-bit and the 32-bit registry view' {
        $text = Get-TestFunctionText 'Get-Cf4UninstallEntry'
        $text | Should -Match ([regex]::Escape('[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)'))
        $text | Should -Match ([regex]::Escape('[Microsoft.Win32.RegistryView]::Registry64'))
        $text | Should -Match ([regex]::Escape('[Microsoft.Win32.RegistryView]::Registry32'))
        $text | Should -Match ([regex]::Escape('$base.Dispose()'))
        $text | Should -Not -Match 'HKLM:'
        if ($OnWindows) { { Get-Cf4UninstallEntry 'Machine'; Get-Cf4UninstallEntry 'Machine32' } | Should -Not -Throw }
    }

    It '#10 falls back from stable.json to alpha with CONSENSFLOW4_CHANNEL=stable' {
        . $WindowsStubs
        $run = Invoke-TestInstall @{ DryRun = $true; InstallDir = $AppDir } (New-TestSource) @{ CONSENSFLOW4_CHANNEL = 'stable' }
        $run.Error | Should -BeNullOrEmpty
        $run.Output | Should -BeLike '*there is no stable ConsensFlow 4 release yet (stable.json: 404); using the alpha channel.*'
        $run.Result.Version | Should -BeExactly $Version
    }

    It '#11 reads the host manifest from the bytes whose signature held (strict UTF-8), never from the file again' {
        $text = Get-TestFunctionText 'Install-Cf4Host'
        $text | Should -Match ([regex]::Escape('(New-Object System.Text.UTF8Encoding($false, $true)).GetString($manifestBytes)'))
        $text | Should -Not -Match 'Read-Cf4Text \$manifestPath'
    }
}

Describe 'install.ps1: Zip Slip' {
    It 'refuses the entry name <Name>' -TestCases @(
        @{ Name = '../evil.exe' }, @{ Name = 'a/../../evil.exe' }, @{ Name = '/abs/evil.exe' }, @{ Name = 'C:/evil.exe' },
        @{ Name = 'C:evil.exe' }, @{ Name = 'a\..\evil.exe' }, @{ Name = '..\evil.exe' }, @{ Name = 'a//b' }, @{ Name = './a' },
        @{ Name = 'cf-host.exe:stream' }, @{ Name = '' }
    ) {
        Get-Cf4EntryProblem $Name | Should -Not -BeNullOrEmpty
    }

    It 'accepts the plain entry name <Name>' -TestCases @(@{ Name = 'cf-host.exe' }, @{ Name = 'bin/cf4.exe' }, @{ Name = 'docs/' }) {
        Get-Cf4EntryProblem $Name | Should -BeNullOrEmpty
    }

    It 'refuses a zip with a traversing entry before writing anything' {
        $dir = New-TestDir 'slip'
        $zip = Join-Path $dir 'slip.zip'
        New-TestZip $zip @(@{ Name = 'cf-host.exe'; Data = 'ok' }, @{ Name = '../evil.txt'; Data = 'evil' })
        $into = Join-Path $dir 'into'
        [void][System.IO.Directory]::CreateDirectory($into)
        { Expand-Cf4Zip $zip $into } | Should -Throw -ExpectedMessage '*leaves its folder: ../evil.txt*'
        Test-Path -LiteralPath (Join-Path $dir 'evil.txt') | Should -BeFalse
        @(Get-ChildItem -LiteralPath $into).Count | Should -Be 0
    }

    It 'refuses a zip entry that is a symbolic link' {
        $dir = New-TestDir 'link'
        $zip = Join-Path $dir 'link.zip'
        New-TestZip $zip @(@{ Name = 'cf-host.exe'; Data = '/bin/sh'; Unix = 0xA1FF })
        $into = Join-Path $dir 'into'
        [void][System.IO.Directory]::CreateDirectory($into)
        { Expand-Cf4Zip $zip $into } | Should -Throw -ExpectedMessage '*link or special file*'
    }

    It 'unpacks a plain zip' {
        $dir = New-TestDir 'plain'
        $zip = Join-Path $dir 'plain.zip'
        New-TestZip $zip @(@{ Name = 'cf-host.exe'; Data = 'host' }, @{ Name = 'sub/cf4.exe'; Data = 'cf4' })
        $into = Join-Path $dir 'into'
        [void][System.IO.Directory]::CreateDirectory($into)
        Expand-Cf4Zip $zip $into
        [System.IO.File]::ReadAllText((Join-Path $into 'cf-host.exe')) | Should -BeExactly 'host'
        [System.IO.File]::ReadAllText((Join-Path (Join-Path $into 'sub') 'cf4.exe')) | Should -BeExactly 'cf4'
    }
}

Describe 'install.ps1: versions and floors' {
    It 'orders <A> against <B> as <Expected>' -TestCases @(
        @{ A = '4.0.0'; B = '4.0.0-alpha.25'; Expected = 1 },
        @{ A = '4.0.0-alpha.25'; B = '4.0.0-alpha.9'; Expected = 1 },
        @{ A = '4.0.0-alpha.9'; B = '4.0.0-alpha.25'; Expected = -1 },
        @{ A = '4.0.0-alpha.25'; B = '4.0.0-alpha.25'; Expected = 0 },
        @{ A = '4.0.0-beta'; B = '4.0.0-alpha.99'; Expected = 1 },
        @{ A = '4.0.0-alpha.1.1'; B = '4.0.0-alpha.1'; Expected = 1 },
        @{ A = '4.0.0-alpha.x'; B = '4.0.0-alpha.99'; Expected = 1 },
        @{ A = '4.10.0'; B = '4.9.9'; Expected = 1 },
        @{ A = '99.0.0'; B = '4.0.0-alpha.25'; Expected = 1 }
    ) {
        Compare-Cf4Version $A $B | Should -Be $Expected
    }

    It 'checks Windows <Have> against the floor <Need>: <Expected>' -TestCases @(
        @{ Have = '10.0.26100'; Need = '10.0.19041'; Expected = 0 },
        @{ Have = '10.0.19041'; Need = '10.0.19041'; Expected = 0 },
        @{ Have = '10.0.19040'; Need = '10.0.19041'; Expected = 1 },
        @{ Have = '6.3.9600'; Need = '10.0.19041'; Expected = 1 },
        @{ Have = ''; Need = '10.0.19041'; Expected = 2 },
        @{ Have = '10.0.26100'; Need = 'ten'; Expected = 3 },
        @{ Have = '10.0.26100'; Need = '10.0.1.2'; Expected = 3 }
    ) {
        Test-Cf4OsAtLeast $Have $Need | Should -Be $Expected
    }

    It 'takes only canonical versions' {
        '4.0.0-alpha.25' | Should -MatchExactly $Cf4SemVer
        '4.0.0' | Should -MatchExactly $Cf4SemVer
        foreach ($bad in @('4.0', '04.0.0', '4.0.0-01', '4.0.0+b', 'v4.0.0', '4.0.0-alpha..1', '4.0.0-')) {
            $bad | Should -Not -MatchExactly $Cf4SemVer
        }
    }
}
