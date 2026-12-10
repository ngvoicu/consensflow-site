# ConsensFlow 4 installer for Windows:
#
#     irm https://consensflow.ngvoicu.dev/install.ps1 | iex
#
# It installs ConsensFlow 4 side by side with ConsensFlow 3: it never reads, moves or deletes
# "$env:USERPROFILE\.consensflow" or ConsensFlow 3's app. ConsensFlow 4 installs per user into
# "$env:LOCALAPPDATA\Programs\ConsensFlow 4" (the headless host into "$env:USERPROFILE\.consensflow4").
#
# Nothing is installed until every check below has passed, and everything it installs is
# Ed25519-verified against the two release keys built into this script (k1 active, k2 offline spare:
# the keys ConsensFlow 4 itself pins). No parameter or environment variable changes them.
#
# - The release comes from ConsensFlow 4's signed update feed (stable.json, or alpha.json while there
#   is no stable release, or with -Alpha), or from that feed's history for -Version. The signature is
#   checked over "cf4-desktop-feed-v1\n" followed by the exact payload; the envelope, schema, kind and
#   channel must be the expected ones, and a feed that says the channel has moved is refused.
# - Setup (default): the feed pins the windows-x64 setup.exe by size and SHA-256. The file is held
#   open (others may only read it) from before its hash is taken until it has run, so nothing can
#   change it in between. Windows must be 10.0.19041 or later, x64. It runs the per-user setup
#   quietly (setup.exe /S /D=<folder>). The Windows builds are not Authenticode-signed yet.
# - Host (-HostOnly): the release's signed host manifest (a detached Ed25519 signature over its exact
#   bytes, by k1 or k2) pins the .zip and every file in it; every entry is checked before unpacking.
# - Portable builds are refused (-Portable, CONSENSFLOW4_MODE=portable): their checksum list is not
#   Ed25519-signed yet. Download them from https://github.com/ngvoicu/consensflow-4/releases.
#
# An installed ConsensFlow 4 newer than the release is never replaced unless -Version names the
# release. It refuses while ConsensFlow 4 runs from the install folder or any cf-host.exe runs (the
# setup would stop the host), where ConsensFlow 4 is installed for all users or from the Store, and
# under PowerShell's ConstrainedLanguage mode. It never asks for administrator rights.
#
# Options: -Alpha, -Version <v>, -HostOnly, -InstallDir <dir>, -HomeDir <dir>, -NoService, -DryRun,
# -Help. `irm | iex` takes no arguments, so each also reads an environment variable:
#
#     $env:CONSENSFLOW4_CHANNEL = 'alpha'        # or 'stable' (the default)
#     $env:CONSENSFLOW4_VERSION = '4.0.0'
#     $env:CONSENSFLOW4_MODE = 'host-only'       # or 'setup' (the default)
#     $env:CONSENSFLOW4_INSTALL_DIR = 'D:\Apps\ConsensFlow 4'
#     $env:CONSENSFLOW4_HOME = 'D:\cf4-home'     # with host-only
#     $env:CONSENSFLOW4_NO_SERVICE = '1'         # with host-only
#     $env:CONSENSFLOW4_DRY_RUN = '1'
#
# or:  & ([scriptblock]::Create((irm https://consensflow.ngvoicu.dev/install.ps1))) -HostOnly -DryRun
#
# Errors are thrown, never `exit`: under `irm | iex` an exit would close the PowerShell window.
# Everything is inside the script block run on the last line, so a download cut short runs nothing.

& {
    [CmdletBinding()]
    param(
        [switch]$HostOnly,
        [switch]$Portable,
        [string]$Version,
        [switch]$Alpha,
        [string]$InstallDir,
        [string]$HomeDir,
        [switch]$NoService,
        [switch]$DryRun,
        [switch]$Help
    )

    # A policy that puts PowerShell in ConstrainedLanguage mode forbids the .NET types the checks
    # need: refuse before anything else rather than install anything unchecked.
    if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
        throw "consensflow4: PowerShell runs in $($ExecutionContext.SessionState.LanguageMode) mode here, where the installer cannot verify ConsensFlow 4's Ed25519 release signature. Nothing was installed. Download ConsensFlow 4 from https://github.com/ngvoicu/consensflow-4/releases instead."
    }
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    # lib: begin
    $Cf4ReleasesPage = 'https://github.com/ngvoicu/consensflow-4/releases'
    $Cf4FeedsUrl = 'https://raw.githubusercontent.com/ngvoicu/consensflow-4/refs/heads/feeds'
    $Cf4HistoryApi = 'https://api.github.com/repos/ngvoicu/consensflow-4/commits'
    $Cf4RawUrl = 'https://raw.githubusercontent.com/ngvoicu/consensflow-4'
    $Cf4DownloadPrefix = 'https://github.com/ngvoicu/consensflow-4/releases/download'
    $Cf4FeedDomain = "cf4-desktop-feed-v1`n"
    $Cf4WindowsFloor = '10.0.19041'
    $Cf4SemVer = '\A(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?\z'
    $Cf4AuthenticodeNote = "Windows builds are not Authenticode-signed yet; this installer verified ConsensFlow's Ed25519 release signature instead."
    $Cf4PortableRefusal = "consensflow4: portable Windows builds are not installed by this script (fail-closed): their SHA256SUMS.txt is not Ed25519-signed yet, and everything this installer installs is Ed25519-verified. Nothing was installed. Download the portable .exe or .zip by hand from https://github.com/ngvoicu/consensflow-4/releases, or run this without -Portable (and without CONSENSFLOW4_MODE=portable) for the verified per-user setup."

    # The release verifying keys ConsensFlow 4 pins (crates/cf-host/src/release.rs): raw 32-byte
    # Ed25519 keys in base64. Literals in a function: nothing from outside can replace them.
    function Get-Cf4TrustedKey([string]$Id) {
        switch -CaseSensitive ($Id) {
            'k1' { return [Convert]::FromBase64String('DI1k8yZadBgJWGIg38SDZUIzekpEXcqPWI7B2ZujdeQ=') }
            'k2' { return [Convert]::FromBase64String('oF81hz0wrPKqFyT1//9fn9MsirBuLPmOtDUEZxTXjek=') }
        }
        $null
    }

    # Refuses: the reason, and that nothing was installed.
    function Stop-Cf4([string]$Why) {
        throw "consensflow4: $Why Nothing was installed."
    }

    function Write-Cf4([string]$Text) {
        Write-Host "consensflow4: $Text"
    }

    function Get-Cf4Usage {
        @'
Install ConsensFlow 4 on this PC (per user, no administrator rights).

    irm https://consensflow.ngvoicu.dev/install.ps1 | iex
    & ([scriptblock]::Create((irm https://consensflow.ngvoicu.dev/install.ps1))) [options]

ConsensFlow 4 installs side by side with ConsensFlow 3: this never touches
%USERPROFILE%\.consensflow or ConsensFlow 3's app.

Options (environment variable for irm | iex):
  -Alpha               CONSENSFLOW4_CHANNEL=alpha   the alpha channel (default:
                       stable, or alpha while there is no stable release yet)
  -Version VERSION     CONSENSFLOW4_VERSION         exactly this release, also
                       the way to go back to an older one
  -HostOnly            CONSENSFLOW4_MODE=host-only  only the headless host into
                       %USERPROFILE%\.consensflow4
  -InstallDir DIR      CONSENSFLOW4_INSTALL_DIR     where the app goes (default
                       %LOCALAPPDATA%\Programs\ConsensFlow 4)
  -HomeDir DIR         CONSENSFLOW4_HOME            the host's home (-HostOnly)
  -NoService           CONSENSFLOW4_NO_SERVICE=1    do not register the host
                       service (-HostOnly)
  -DryRun              CONSENSFLOW4_DRY_RUN=1       check and print the plan;
                       change nothing
  -Help                this help

Portable builds (-Portable, CONSENSFLOW4_MODE=portable) are refused: they are
not Ed25519-signed yet. Releases: https://github.com/ngvoicu/consensflow-4/releases
'@
    }

    function Get-Cf4Env([string]$Name) {
        $value = [Environment]::GetEnvironmentVariable($Name)
        if ($null -eq $value) { return '' }
        $value.Trim()
    }

    function Test-Cf4Flag([string]$Name, [string]$Value) {
        switch ($Value.ToLowerInvariant()) {
            '' { return $false }
            '0' { return $false }
            'false' { return $false }
            'no' { return $false }
            '1' { return $true }
            'true' { return $true }
            'yes' { return $true }
        }
        Stop-Cf4 "$Name is 1 or 0, not '$Value'."
    }

    # The options from the parameters, each falling back to its environment variable (irm | iex
    # passes no arguments). -Portable and CONSENSFLOW4_MODE=portable are refused at once (D-6).
    function Resolve-Cf4Options($Bound) {
        $mode = (Get-Cf4Env 'CONSENSFLOW4_MODE').ToLowerInvariant()
        if (($Bound.ContainsKey('Portable') -and [bool]$Bound['Portable']) -or $mode -eq 'portable') {
            throw $Cf4PortableRefusal
        }
        $options = @{
            Help = $false; HostOnly = $false; Channel = ''; Version = ''; VersionNamed = $false
            InstallDir = ''; HomeDir = ''; NoService = $false; DryRun = $false; Source = ''
        }
        if ($Bound.ContainsKey('Help') -and [bool]$Bound['Help']) { $options.Help = $true; return $options }
        switch ($mode) {
            '' { }
            'setup' { }
            'host-only' { $options.HostOnly = $true }
            default { Stop-Cf4 "CONSENSFLOW4_MODE is 'setup' or 'host-only', not '$mode'." }
        }
        if ($Bound.ContainsKey('HostOnly')) { $options.HostOnly = [bool]$Bound['HostOnly'] }

        $channel = (Get-Cf4Env 'CONSENSFLOW4_CHANNEL').ToLowerInvariant()
        if ($channel -cne '' -and $channel -cne 'stable' -and $channel -cne 'alpha') {
            Stop-Cf4 "CONSENSFLOW4_CHANNEL is 'stable' or 'alpha', not '$channel'."
        }
        if ($Bound.ContainsKey('Alpha') -and [bool]$Bound['Alpha']) { $channel = 'alpha' }
        $options.Channel = $channel

        $version = if ($Bound.ContainsKey('Version')) { [string]$Bound['Version'] } else { Get-Cf4Env 'CONSENSFLOW4_VERSION' }
        if ($version) {
            if ($version.StartsWith('v', [StringComparison]::Ordinal)) { $version = $version.Substring(1) }
            if ($version.Length -gt 128 -or $version -cnotmatch $Cf4SemVer) {
                Stop-Cf4 "a version is a release number such as 4.0.0 or 4.0.0-alpha.25, not '$version'."
            }
            $options.Version = $version
            $options.VersionNamed = $true
        }

        $options.InstallDir = if ($Bound.ContainsKey('InstallDir')) { [string]$Bound['InstallDir'] } else { Get-Cf4Env 'CONSENSFLOW4_INSTALL_DIR' }
        $options.HomeDir = if ($Bound.ContainsKey('HomeDir')) { [string]$Bound['HomeDir'] } else { Get-Cf4Env 'CONSENSFLOW4_HOME' }
        $options.NoService = if ($Bound.ContainsKey('NoService')) { [bool]$Bound['NoService'] } else { Test-Cf4Flag 'CONSENSFLOW4_NO_SERVICE' (Get-Cf4Env 'CONSENSFLOW4_NO_SERVICE') }
        $options.DryRun = if ($Bound.ContainsKey('DryRun')) { [bool]$Bound['DryRun'] } else { Test-Cf4Flag 'CONSENSFLOW4_DRY_RUN' (Get-Cf4Env 'CONSENSFLOW4_DRY_RUN') }
        $options.Source = Get-Cf4Env 'CONSENSFLOW4_INSTALL_SOURCE'

        if ($options.HostOnly -and $Bound.ContainsKey('InstallDir')) { Stop-Cf4 '-InstallDir is for the desktop app; with -HostOnly use -HomeDir.' }
        if (-not $options.HostOnly -and ($Bound.ContainsKey('HomeDir') -or ($Bound.ContainsKey('NoService') -and $options.NoService))) {
            Stop-Cf4 '-HomeDir and -NoService go with -HostOnly.'
        }
        $options
    }

    # ---------------------------------------------------------------------------------------------
    # Ed25519 (RFC 8032), because neither Windows PowerShell's .NET nor PowerShell 7's checks it:
    # .NET's own BigInteger and SHA-512. Strict: a canonical A and R that decode to curve points,
    # S below L, and [S]B = R + [k]A checked by encoding (cofactorless).
    Add-Type -AssemblyName System.Numerics
    $BI = [System.Numerics.BigInteger]
    $Cf4P = $BI::Subtract($BI::Pow([System.Numerics.BigInteger]2, 255), [System.Numerics.BigInteger]19)
    $Cf4L = $BI::Add($BI::Pow([System.Numerics.BigInteger]2, 252), $BI::Parse('27742317777372353535851937790883648493'))
    $Cf4Two = [System.Numerics.BigInteger]2

    function Cf4Mod($a) {
        $r = $BI::Remainder($a, $Cf4P)
        if ($r.Sign -lt 0) { $r = $BI::Add($r, $Cf4P) }
        $r
    }

    function Cf4Inverse($a) { $BI::ModPow((Cf4Mod $a), $BI::Subtract($Cf4P, $Cf4Two), $Cf4P) }

    $Cf4D = Cf4Mod ($BI::Multiply([System.Numerics.BigInteger](-121665), (Cf4Inverse ([System.Numerics.BigInteger]121666))))
    $Cf4D2 = Cf4Mod ($BI::Multiply($Cf4Two, $Cf4D))
    $Cf4SqrtM1 = $BI::ModPow($Cf4Two, $BI::Divide($BI::Subtract($Cf4P, [System.Numerics.BigInteger]1), [System.Numerics.BigInteger]4), $Cf4P)

    function Cf4Number([byte[]]$Bytes) {
        $unsigned = New-Object byte[] ($Bytes.Length + 1)
        [Array]::Copy($Bytes, $unsigned, $Bytes.Length)
        New-Object System.Numerics.BigInteger (, $unsigned)
    }

    function Cf4Bytes($N, [int]$Length) {
        $out = New-Object byte[] $Length
        $le = $N.ToByteArray()
        [Array]::Copy($le, $out, [Math]::Min($le.Length, $Length))
        , $out
    }

    # Points in extended coordinates (X, Y, Z, T): x = X/Z, y = Y/Z, x*y = T/Z.
    function Cf4Add($p, $q) {
        $a = $BI::Remainder($BI::Multiply($BI::Subtract($p[1], $p[0]), $BI::Subtract($q[1], $q[0])), $Cf4P)
        $b = $BI::Remainder($BI::Multiply($BI::Add($p[1], $p[0]), $BI::Add($q[1], $q[0])), $Cf4P)
        $c = $BI::Remainder($BI::Multiply($BI::Multiply($Cf4D2, $p[3]), $q[3]), $Cf4P)
        $d = $BI::Remainder($BI::Multiply($BI::Multiply($Cf4Two, $p[2]), $q[2]), $Cf4P)
        $e = $BI::Subtract($b, $a)
        $f = $BI::Subtract($d, $c)
        $g = $BI::Add($d, $c)
        $h = $BI::Add($b, $a)
        , @(
            $BI::Remainder($BI::Multiply($e, $f), $Cf4P),
            $BI::Remainder($BI::Multiply($g, $h), $Cf4P),
            $BI::Remainder($BI::Multiply($f, $g), $Cf4P),
            $BI::Remainder($BI::Multiply($e, $h), $Cf4P)
        )
    }

    function Cf4Multiply($Scalar, $Point) {
        $result = @($BI::Zero, $BI::One, $BI::One, $BI::Zero)
        $p = $Point
        $s = $Scalar
        while ($s.Sign -gt 0) {
            if (-not $s.IsEven) { $result = Cf4Add $result $p }
            $p = Cf4Add $p $p
            $s = $BI::Divide($s, $Cf4Two)
        }
        , $result
    }

    function Cf4Encode($p) {
        $zi = Cf4Inverse $p[2]
        $x = Cf4Mod ($BI::Multiply($p[0], $zi))
        $y = Cf4Mod ($BI::Multiply($p[1], $zi))
        if (-not $x.IsEven) { $y = $BI::Add($y, $BI::Pow($Cf4Two, 255)) }
        Cf4Bytes $y 32
    }

    # RFC 8032 5.1.3; a point not on the curve, or not in canonical form, is $null.
    function Cf4Decode([byte[]]$Bytes) {
        $n = Cf4Number $Bytes
        $sign = ($Bytes[31] -shr 7) -band 1
        $y = $BI::Remainder($n, $BI::Pow($Cf4Two, 255))
        if ($y -ge $Cf4P) { return $null }
        $y2 = $BI::Multiply($y, $y)
        $u = Cf4Mod ($BI::Subtract($y2, $BI::One))
        $v = Cf4Mod ($BI::Add($BI::Multiply($Cf4D, $y2), $BI::One))
        $x2 = Cf4Mod ($BI::Multiply($u, (Cf4Inverse $v)))
        $x = $BI::ModPow($x2, $BI::Divide($BI::Add($Cf4P, [System.Numerics.BigInteger]3), [System.Numerics.BigInteger]8), $Cf4P)
        if (-not (Cf4Mod ($BI::Subtract($BI::Multiply($x, $x), $x2))).IsZero) { $x = Cf4Mod ($BI::Multiply($x, $Cf4SqrtM1)) }
        if (-not (Cf4Mod ($BI::Subtract($BI::Multiply($x, $x), $x2))).IsZero) { return $null }
        if ($x.IsZero -and $sign -eq 1) { return $null }
        if (($x.IsEven -and $sign -eq 1) -or (-not $x.IsEven -and $sign -eq 0)) { $x = $BI::Subtract($Cf4P, $x) }
        , @($x, $y, $BI::One, (Cf4Mod ($BI::Multiply($x, $y))))
    }

    $Cf4Base = Cf4Decode (Cf4Bytes (Cf4Mod ($BI::Multiply([System.Numerics.BigInteger]4, (Cf4Inverse ([System.Numerics.BigInteger]5))))) 32)

    function Cf4Join {
        $out = New-Object System.Collections.Generic.List[byte]
        foreach ($part in $args) { $out.AddRange([byte[]]$part) }
        , $out.ToArray()
    }

    function Test-Cf4SameBytes([byte[]]$A, [byte[]]$B) {
        if ($A.Length -ne $B.Length) { return $false }
        for ($i = 0; $i -lt $A.Length; $i++) { if ($A[$i] -ne $B[$i]) { return $false } }
        $true
    }

    # RFC 8032 5.1.7: whether the 64-byte $Signature of $Message holds under the 32-byte $Key.
    function Test-Cf4Ed25519([byte[]]$Key, [byte[]]$Message, [byte[]]$Signature) {
        if ($null -eq $Key -or $null -eq $Signature -or $Key.Length -ne 32 -or $Signature.Length -ne 64) { return $false }
        if ($null -eq $Message) { $Message = New-Object byte[] 0 }
        $a = Cf4Decode $Key
        $r = [byte[]]$Signature[0..31]
        if ($null -eq $a -or $null -eq (Cf4Decode $r)) { return $false }
        $s = Cf4Number ([byte[]]$Signature[32..63])
        if ($s -ge $Cf4L) { return $false }
        $sha = [System.Security.Cryptography.SHA512]::Create()
        try { $digest = $sha.ComputeHash((Cf4Join $r $Key $Message)) } finally { $sha.Dispose() }
        $k = $BI::Remainder((Cf4Number $digest), $Cf4L)
        $ka = Cf4Multiply $k $a
        $minusKa = @((Cf4Mod ($BI::Negate($ka[0]))), $ka[1], $ka[2], (Cf4Mod ($BI::Negate($ka[3]))))
        Test-Cf4SameBytes (Cf4Encode (Cf4Add (Cf4Multiply $s $Cf4Base) $minusKa)) $r
    }

    # A strict base64 Ed25519 signature (64 bytes; no stray bits), or $null.
    function ConvertFrom-Cf4Signature([string]$Text) {
        if ($null -eq $Text -or $Text -cnotmatch '\A[A-Za-z0-9+/]{85}[AQgw]==\z') { return $null }
        try { $bytes = [Convert]::FromBase64String($Text) } catch { return $null }
        if ($bytes.Length -ne 64 -or [Convert]::ToBase64String($bytes) -cne $Text) { return $null }
        , $bytes
    }

    function Get-Cf4Sha256([System.IO.Stream]$Stream) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try { $hash = $sha.ComputeHash($Stream) } finally { $sha.Dispose() }
        -join ($hash | ForEach-Object { $_.ToString('x2') })
    }

    function Get-Cf4FileSha256([string]$Path) {
        $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        try { Get-Cf4Sha256 $stream } finally { $stream.Dispose() }
    }

    # ---------------------------------------------------------------------------------------------
    # Versions.

    # version order: begin
    # Whether $A comes after $B by SemVer precedence, as scripts/publish-feed.sh key() orders them.
    function Get-Cf4Field([string]$X, [string]$Y) {
        $xn = $X -cmatch '\A[0-9]+\z'
        $yn = $Y -cmatch '\A[0-9]+\z'
        if ($xn -and $yn) {
            $X = $X.TrimStart([char]'0'); $Y = $Y.TrimStart([char]'0')
            if ($X.Length -ne $Y.Length) { return [Math]::Sign($X.Length - $Y.Length) }
            return [Math]::Sign([string]::CompareOrdinal($X, $Y))
        }
        if ($xn) { return -1 }
        if ($yn) { return 1 }
        [Math]::Sign([string]::CompareOrdinal($X, $Y))
    }

    function Compare-Cf4Version([string]$A, [string]$B) {
        $parts = foreach ($v in @($A, $B)) {
            $v = ($v -split '\+', 2)[0]
            $at = $v.IndexOf([char]'-')
            if ($at -ge 0) { , @($v.Substring(0, $at), $v.Substring($at + 1)) } else { , @($v, '') }
        }
        $am = $parts[0][0].Split([char]'.'); $bm = $parts[1][0].Split([char]'.')
        for ($k = 0; $k -lt 3; $k++) {
            $x = if ($k -lt $am.Length) { [regex]::Match($am[$k], '\A[0-9]*').Value } else { '' }
            $y = if ($k -lt $bm.Length) { [regex]::Match($bm[$k], '\A[0-9]*').Value } else { '' }
            $c = Get-Cf4Field $(if ($x) { $x } else { '0' }) $(if ($y) { $y } else { '0' })
            if ($c -ne 0) { return $c }
        }
        $ap = $parts[0][1]; $bp = $parts[1][1]
        if ($ap.Length -eq 0 -and $bp.Length -eq 0) { return 0 }
        if ($ap.Length -eq 0) { return 1 }
        if ($bp.Length -eq 0) { return -1 }
        $af = $ap.Split([char]'.'); $bf = $bp.Split([char]'.')
        for ($k = 0; $k -lt [Math]::Min($af.Length, $bf.Length); $k++) {
            $c = Get-Cf4Field $af[$k] $bf[$k]
            if ($c -ne 0) { return $c }
        }
        [Math]::Sign($af.Length - $bf.Length)
    }

    function Test-Cf4Newer([string]$A, [string]$B) { (Compare-Cf4Version $A $B) -gt 0 }
    # version order: end

    # Whether the OS version $Have is at least the floor $Need (desktop_feed.rs os_version_meets_floor):
    # one to three dotted parts of one to nine digits, missing parts 0; of $Have only the dotted
    # digits it begins with count. 0 where it is, 1 where it is not, 2 where $Have cannot be read,
    # 3 where $Need cannot.
    function Test-Cf4OsAtLeast([string]$Have, [string]$Need) {
        $needParts = @($Need.Split([char]'.'))
        if ($needParts.Count -gt 3) { return 3 }
        foreach ($part in $needParts) { if ($part -cnotmatch '\A[0-9]{1,9}\z') { return 3 } }
        $haveText = [regex]::Match([string]$Have, '\A[0-9.]*').Value
        $haveParts = @($haveText.Split([char]'.'))
        foreach ($part in $haveParts) { if ($part -cnotmatch '\A[0-9]{1,9}\z') { return 2 } }
        for ($k = 0; $k -lt [Math]::Max($haveParts.Count, $needParts.Count); $k++) {
            $a = if ($k -lt $haveParts.Count) { [long]$haveParts[$k] } else { 0 }
            $b = if ($k -lt $needParts.Count) { [long]$needParts[$k] } else { 0 }
            if ($a -gt $b) { return 0 }
            if ($a -lt $b) { return 1 }
        }
        0
    }

    # ---------------------------------------------------------------------------------------------
    # JSON, read strictly: an object document, fields by their exact names.

    function ConvertFrom-Cf4Json([string]$Text, [string]$What) {
        $trimmed = $Text.TrimStart()
        if (-not ($trimmed.StartsWith('{') -or $trimmed.StartsWith('['))) { Stop-Cf4 "$What is not a JSON document." }
        try { ConvertFrom-Json -InputObject $Text } catch { Stop-Cf4 "$What is not well-formed JSON: $($_.Exception.Message)" }
    }

    # The field $Name of the JSON object $Object by its exact name, as @{ Value = ... } (so a null
    # is told from no field), or $null where $Object is no object or has no such field.
    function Get-Cf4JsonField($Object, [string]$Name) {
        if ($Object -isnot [System.Management.Automation.PSCustomObject]) { return $null }
        foreach ($field in $Object.PSObject.Properties) {
            if ([string]::Equals($field.Name, $Name, [StringComparison]::Ordinal)) { return @{ Value = $field.Value } }
        }
        $null
    }

    function Get-Cf4JsonString($Object, [string]$Name) {
        $field = Get-Cf4JsonField $Object $Name
        if ($null -ne $field -and $field.Value -is [string]) { return $field.Value }
        $null
    }

    function Get-Cf4JsonInteger($Object, [string]$Name) {
        $field = Get-Cf4JsonField $Object $Name
        if ($null -ne $field -and ($field.Value -is [int] -or $field.Value -is [long])) { return [long]$field.Value }
        $null
    }

    function Read-Cf4Text([string]$Path, [string]$What) {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        if ($bytes.Length -eq 0 -or $bytes.Length -gt 1048576) { Stop-Cf4 "$What is empty or larger than 1 MiB." }
        try { (New-Object System.Text.UTF8Encoding($false, $true)).GetString($bytes) } catch { Stop-Cf4 "$What is not UTF-8 text." }
    }

    # ---------------------------------------------------------------------------------------------
    # The signed feed.

    # Checks a signed feed payload (already parsed) for the channel $Channel, as ConsensFlow 4's own
    # updater does once the signature holds: schema 1, kind cf4-desktop-feed, the channel, no
    # movedTo, a canonical version the channel admits, readable OS floors, and targets.
    function Test-Cf4FeedPayload($Payload, [string]$Channel) {
        if ($Payload -isnot [System.Management.Automation.PSCustomObject]) { Stop-Cf4 "the signed $Channel feed's payload is not a JSON object." }
        if ((Get-Cf4JsonInteger $Payload 'schema') -ne 1) { Stop-Cf4 "the $Channel feed has an unsupported schema (expected 1)." }
        if ((Get-Cf4JsonString $Payload 'kind') -cne 'cf4-desktop-feed') { Stop-Cf4 "the $Channel feed is not a ConsensFlow 4 desktop feed (kind cf4-desktop-feed)." }
        $said = Get-Cf4JsonString $Payload 'channel'
        if ($said -cne $Channel) { Stop-Cf4 "the feed fetched as the $Channel channel is signed for the '$said' channel." }
        $moved = Get-Cf4JsonField $Payload 'movedTo'
        if ($null -ne $moved) { Stop-Cf4 "the $Channel channel has moved to $([string]$moved.Value). See $Cf4ReleasesPage." }
        $version = Get-Cf4JsonString $Payload 'version'
        if ($null -eq $version -or $version -cnotmatch $Cf4SemVer) { Stop-Cf4 "the $Channel feed names no valid version." }
        $at = $version.IndexOf([char]'-')
        if ($at -ge 0) {
            $first = $version.Substring($at + 1).Split([char]'.')[0]
            if ($Channel -cne 'alpha' -or $first -cne 'alpha') { Stop-Cf4 "the $Channel channel may not carry the prerelease $version." }
        }
        $systems = (Get-Cf4JsonField $Payload 'minimumSystem')
        $windows = if ($null -ne $systems) { Get-Cf4JsonString $systems.Value 'windows' } else { $null }
        if ($null -eq $windows -or (Test-Cf4OsAtLeast '0' $windows) -eq 3) { Stop-Cf4 "the $Channel feed's Windows floor cannot be read." }
        $targets = Get-Cf4JsonField $Payload 'targets'
        if ($null -eq $targets -or $targets.Value -isnot [System.Management.Automation.PSCustomObject]) { Stop-Cf4 "the $Channel feed lists no targets." }
        @{ Version = $version; Channel = $Channel; MinWindows = $windows; Targets = $targets.Value; Payload = $Payload }
    }

    # Verifies the feed document at $Path for the channel $Channel ($Where says where it came from):
    # envelope 1, a keyId of k1 or k2, and that key's Ed25519 signature over "cf4-desktop-feed-v1\n"
    # followed by the exact payload; then the payload (Test-Cf4FeedPayload).
    function Test-Cf4Feed([string]$Path, [string]$Channel, [string]$Where) {
        $envelope = ConvertFrom-Cf4Json (Read-Cf4Text $Path "the $Channel feed from $Where") "the $Channel feed from $Where"
        if ($envelope -isnot [System.Management.Automation.PSCustomObject]) { Stop-Cf4 "the $Channel feed from $Where is not a JSON object." }
        if ((Get-Cf4JsonInteger $envelope 'envelope') -ne 1) { Stop-Cf4 "the $Channel feed from $Where has an unsupported envelope (expected 1)." }
        $keyId = Get-Cf4JsonString $envelope 'keyId'
        $key = Get-Cf4TrustedKey $keyId
        if ($null -eq $key) { Stop-Cf4 "the $Channel feed from $Where is signed by an unknown key '$keyId' (trusted: k1, k2)." }
        $signature = ConvertFrom-Cf4Signature (Get-Cf4JsonString $envelope 'signature')
        if ($null -eq $signature) { Stop-Cf4 "the $Channel feed from $Where carries no well-formed Ed25519 signature." }
        $payloadText = Get-Cf4JsonString $envelope 'payload'
        if ($null -eq $payloadText) { Stop-Cf4 "the $Channel feed from $Where has no payload text." }
        $message = Cf4Join ([System.Text.Encoding]::UTF8.GetBytes($Cf4FeedDomain)) ([System.Text.Encoding]::UTF8.GetBytes($payloadText))
        if (-not (Test-Cf4Ed25519 $key $message $signature)) {
            Stop-Cf4 "the $Channel feed from $Where does not carry a valid Ed25519 signature by ConsensFlow 4's release key $keyId; nothing from it was used."
        }
        $feed = Test-Cf4FeedPayload (ConvertFrom-Cf4Json $payloadText "the signed $Channel feed's payload") $Channel
        $feed.KeyId = $keyId
        $feed
    }

    # Checks the feed's target $Name of kind $Kind whose file ends in $Suffix: an HTTPS URL under
    # ConsensFlow 4's GitHub release for this version naming one plain file that carries the version
    # (desktop_feed.rs validate_release_download_url), a SHA-256 and a size.
    function Get-Cf4Target($Feed, [string]$Name, [string]$Kind, [string]$Suffix) {
        $field = Get-Cf4JsonField $Feed.Targets $Name
        if ($null -eq $field -or $field.Value -isnot [System.Management.Automation.PSCustomObject]) { Stop-Cf4 "ConsensFlow 4 $($Feed.Version) has no $Name build in the feed." }
        $target = $field.Value
        if ((Get-Cf4JsonString $target 'kind') -cne $Kind) { Stop-Cf4 "the feed's $Name target is not a $Kind." }
        $url = [string](Get-Cf4JsonString $target 'url')
        $prefix = "$Cf4DownloadPrefix/v$($Feed.Version)/"
        if (-not $url.StartsWith($prefix, [StringComparison]::Ordinal)) { Stop-Cf4 "the feed's $Name URL is not under ${prefix}: $url" }
        $file = $url.Substring($prefix.Length)
        if ($file -cnotmatch '\A[A-Za-z0-9._-]+\z' -or $file -eq '.' -or $file -eq '..') { Stop-Cf4 "the feed's $Name URL does not name one plain file: $url" }
        if (-not $file.Contains($Feed.Version) -or -not $file.EndsWith($Suffix, [StringComparison]::Ordinal)) {
            Stop-Cf4 "the feed's $Name file '$file' does not carry the version $($Feed.Version) and end in $Suffix."
        }
        $sha = [string](Get-Cf4JsonString $target 'sha256')
        if ($sha -cnotmatch '\A[0-9a-f]{64}\z') { Stop-Cf4 "the feed's $Name SHA-256 is not 64 lowercase hex digits." }
        $size = Get-Cf4JsonInteger $target 'size'
        if ($null -eq $size -or $size -le 0 -or $size -gt 1073741824) { Stop-Cf4 "the feed's $Name size is not a positive whole number up to 1 GiB." }
        @{ Url = $url; File = $file; Sha256 = $sha; Size = [long]$size }
    }

    # ---------------------------------------------------------------------------------------------
    # Fetching: HTTPS only, or the offline mirror CONSENSFLOW4_INSTALL_SOURCE (feeds/<channel>.json,
    # feeds/history/<channel>-<version>.json, assets/<file>), which is verified the same way.

    function Get-Cf4HttpStatus($ErrorRecord) {
        try {
            $response = $ErrorRecord.Exception.Response
            if ($null -eq $response) { return 0 }
            return [int]$response.StatusCode
        } catch { return 0 }
    }

    # Fetches $Url (or the mirror's $Offline) into $Destination, at most $MaxBytes: $true, or
    # $false where it does not exist (404 / no such file).
    function Get-Cf4File($Context, [string]$Url, [string]$Offline, [string]$Destination, [long]$MaxBytes, [string]$Accept) {
        if ($Context.Source) {
            $from = Join-Path $Context.Source $Offline
            if (-not (Test-Path -LiteralPath $from -PathType Leaf)) { return $false }
            Copy-Item -LiteralPath $from -Destination $Destination -Force
        } else {
            if (-not $Url.StartsWith('https://', [StringComparison]::Ordinal)) { Stop-Cf4 "$Url is not HTTPS." }
            $headers = @{}
            if ($Accept) { $headers['Accept'] = $Accept }
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -Headers $headers -MaximumRedirection 10
            } catch {
                if ((Get-Cf4HttpStatus $_) -eq 404) { return $false }
                Stop-Cf4 "could not download ${Url}: $($_.Exception.Message)"
            }
        }
        if ((Get-Item -LiteralPath $Destination).Length -gt $MaxBytes) { Stop-Cf4 "$Url is larger than $MaxBytes bytes." }
        $true
    }

    function Get-Cf4FeedWhere($Context, [string]$Channel) {
        if ($Context.Source) { return (Join-Path (Join-Path $Context.Source 'feeds') "$Channel.json") }
        "$Cf4FeedsUrl/$Channel.json"
    }

    # The latest release (stable, or alpha while there is no stable feed), or the one -Version names:
    # the channel's current feed if it is that version, else the feed history, newest first, each
    # verified the same way.
    # Stable (the default, and CONSENSFLOW4_CHANNEL=stable) falls back to alpha while stable.json is
    # 404, as install.sh does; -Alpha / CONSENSFLOW4_CHANNEL=alpha is alpha only. Always an array.
    function Resolve-Cf4Release($Context, $Options) {
        [string[]]$channels = @('stable', 'alpha')
        if ($Options.Channel -eq 'alpha') { [string[]]$channels = @('alpha') }
        # A prerelease is only ever on the alpha channel.
        if ($Options.VersionNamed -and $Options.Version.Contains('-')) { [string[]]$channels = @('alpha') }
        $path = Join-Path $Context.Temp 'feed.json'
        foreach ($channel in $channels) {
            $found = Get-Cf4File $Context "$Cf4FeedsUrl/$channel.json" "feeds/$channel.json" $path 1048576 ''
            if ($found) {
                $feed = Test-Cf4Feed $path $channel (Get-Cf4FeedWhere $Context $channel)
                if (-not $Options.VersionNamed -or $feed.Version -ceq $Options.Version) { return $feed }
            } elseif ($channel -eq 'stable' -and $channels.Count -gt 1) {
                Write-Cf4 'there is no stable ConsensFlow 4 release yet (stable.json: 404); using the alpha channel.'
                continue
            }
            if ($Options.VersionNamed) {
                $feed = Find-Cf4FeedInHistory $Context $channel $Options.Version
                if ($null -ne $feed) { return $feed }
            }
        }
        if ($Options.VersionNamed) { Stop-Cf4 "ConsensFlow 4 $($Options.Version) is not in the signed release feed history. See $Cf4ReleasesPage" }
        Stop-Cf4 "no ConsensFlow 4 release feed was found. See $Cf4ReleasesPage"
    }

    function Find-Cf4FeedInHistory($Context, [string]$Channel, [string]$Wanted) {
        $path = Join-Path $Context.Temp 'history-feed.json'
        if ($Context.Source) {
            $offline = "feeds/history/$Channel-$Wanted.json"
            if (-not (Get-Cf4File $Context '' $offline $path 1048576 '')) { return $null }
            $feed = Test-Cf4Feed $path $Channel (Join-Path $Context.Source $offline)
            if ($feed.Version -cne $Wanted) { Stop-Cf4 "the history feed for $Wanted names $($feed.Version)." }
            return $feed
        }
        $list = "${Cf4HistoryApi}?sha=feeds&path=$Channel.json&per_page=100"
        $listPath = Join-Path $Context.Temp 'history.json'
        if (-not (Get-Cf4File $Context $list '' $listPath 8388608 'application/vnd.github+json')) { Stop-Cf4 "could not list the $Channel feed history ($list)." }
        $text = [System.IO.File]::ReadAllText($listPath)
        if (-not $text.TrimStart().StartsWith('[')) { Stop-Cf4 "the $Channel feed history from $list is not a list." }
        $parsed = ConvertFrom-Cf4Json $text "the $Channel feed history"
        foreach ($commit in @($parsed | ForEach-Object { $_ })) {
            $sha = Get-Cf4JsonString $commit 'sha'
            if ($null -eq $sha -or $sha -cnotmatch '\A[0-9a-f]{40}\z') { Stop-Cf4 "the $Channel feed history lists a commit '$sha' that is no commit id." }
            $url = "$Cf4RawUrl/$sha/$Channel.json"
            if (-not (Get-Cf4File $Context $url '' $path 1048576 '')) { Stop-Cf4 "could not download $url." }
            $feed = Test-Cf4Feed $path $Channel $url
            if ($feed.Version -ceq $Wanted) { return $feed }
            # The history only goes back in version: once past the one asked for, it is not there.
            if (Test-Cf4Newer $Wanted $feed.Version) { return $null }
        }
        $null
    }

    # ---------------------------------------------------------------------------------------------
    # This PC. Each is a function of its own, so the tests can stand in for Windows.

    function Get-Cf4Platform {
        if ($PSVersionTable.PSEdition -eq 'Core' -and -not $IsWindows) {
            return @{ IsWindows = $false; Version = ''; Arch = '' }
        }
        $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
        $version = ''
        try {
            $nt = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
            $version = '{0}.{1}.{2}' -f $nt.CurrentMajorVersionNumber, $nt.CurrentMinorVersionNumber, $nt.CurrentBuildNumber
        } catch {
            try { $version = [string](Get-CimInstance Win32_OperatingSystem).Version } catch { $version = '' }
        }
        @{ IsWindows = $true; Version = $version; Arch = [string]$arch }
    }

    # ConsensFlow 4's uninstall entry: per user (HKCU), or for all users (HKLM) in the 64-bit and the
    # 32-bit registry view, each opened explicitly, so that a 32-bit PowerShell on 64-bit Windows
    # (whose HKLM: drive sees only the 32-bit view) still finds a 64-bit machine-wide install.
    function Get-Cf4UninstallEntry([string]$Scope) {
        $subKey = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ConsensFlow4'
        switch ($Scope) {
            'User' { $hive = [Microsoft.Win32.RegistryHive]::CurrentUser; $view = [Microsoft.Win32.RegistryView]::Default }
            'Machine' { $hive = [Microsoft.Win32.RegistryHive]::LocalMachine; $view = [Microsoft.Win32.RegistryView]::Registry64 }
            'Machine32' { $hive = [Microsoft.Win32.RegistryHive]::LocalMachine; $view = [Microsoft.Win32.RegistryView]::Registry32 }
            default { throw "consensflow4: unknown registry scope '$Scope'." }
        }
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
            $key = $base.OpenSubKey($subKey)
            if ($null -eq $key) { return $null }
            try {
                $entry = @{ DisplayVersion = ''; InstallLocation = '' }
                foreach ($name in @('DisplayVersion', 'InstallLocation')) {
                    $value = $key.GetValue($name, $null)
                    if ($null -ne $value) { $entry[$name] = ([string]$value).Trim().Trim('"') }
                }
                return $entry
            } finally {
                $key.Dispose()
            }
        } finally {
            $base.Dispose()
        }
    }

    # Whether a ConsensFlow 4 MSIX (Store or sideloaded) package is installed for this user.
    function Test-Cf4AppxInstalled {
        if (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue) {
            try { return (@(Get-AppxPackage -Name '*consensflow4*' -ErrorAction Stop).Count -gt 0) } catch { }
        }
        $repository = 'HKCU:\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages'
        if (-not (Test-Path -LiteralPath $repository)) { return $false }
        @(Get-ChildItem -LiteralPath $repository -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -like '*consensflow4*' }).Count -gt 0
    }

    # The running processes: name (without .exe) and executable path where it can be read.
    function Get-Cf4Processes {
        @(Get-Process -ErrorAction SilentlyContinue | ForEach-Object {
                $path = $null
                try { $path = $_.Path } catch { $path = $null }
                [pscustomobject]@{ Name = [string]$_.ProcessName; Path = $path; Id = $_.Id }
            })
    }

    # Runs the verified setup quietly into $InstallDir; its exit code. /KEEP_HOST: the setup never
    # stops a cf-host (none runs: Assert-Cf4NotRunning refused before; this closes the race of one
    # starting since). NSIS takes /D= last and unquoted.
    function Start-Cf4Setup([string]$Path, [string]$InstallDir) {
        $run = Start-Process -FilePath $Path -ArgumentList "/S /KEEP_HOST /D=$InstallDir" -Wait -PassThru
        $run.ExitCode
    }

    # Runs `cf-host.exe service install` from the release; returns its exit code, one [int] only.
    # What it prints (pretty JSON) goes to the host, never into the returned value.
    function Invoke-Cf4HostService([string]$Release, [string]$Home4) {
        $PSNativeCommandUseErrorActionPreference = $false
        $program = Join-Path $Release 'cf-host.exe'
        if (-not (Test-Path -LiteralPath $program -PathType Leaf)) { return [int]127 }
        & $program service install --mode user --from $Release --home $Home4 | ForEach-Object { Write-Host "  $_" }
        [int]$LASTEXITCODE
    }

    function Test-Cf4OnWindows { [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT }

    # The target of the link $Item (a symbolic link or junction), or $null: .LinkTarget (PowerShell 7)
    # or .Target (Windows PowerShell 5.1), without the \??\ or \\?\ prefix Windows may give it.
    function Get-Cf4LinkTarget($Item) {
        foreach ($name in @('LinkTarget', 'Target')) {
            $property = $Item.PSObject.Properties[$name]
            if ($null -eq $property -or $null -eq $property.Value) { continue }
            $first = @(@($property.Value) | Where-Object { $_ }) | Select-Object -First 1
            if (-not $first) { continue }
            $text = [string]$first
            if ($text.StartsWith('\??\') -or $text.StartsWith('\\?\')) { $text = $text.Substring(4) }
            if ($text.StartsWith('UNC\')) { $text = '\\' + $text.Substring(4) }
            return $text
        }
        $null
    }

    # The physical path $Path names, without making anything: each existing part with its links
    # (symbolic links, junctions) followed, then the parts that do not exist yet as written. $null
    # where a link cannot be followed.
    function Resolve-Cf4PhysicalPath([string]$Path) {
        if (-not $Path) { return $null }
        try { $full = [System.IO.Path]::GetFullPath($Path) } catch { return $null }
        $separators = [char[]]@('\', '/')
        $root = [System.IO.Path]::GetPathRoot($full)
        $pending = New-Object System.Collections.Generic.List[string]
        foreach ($part in $full.Substring($root.Length).Split($separators, [System.StringSplitOptions]::RemoveEmptyEntries)) { $pending.Add($part) }
        $current = $root
        $hops = 0
        $missing = $false
        while ($pending.Count -gt 0) {
            $part = $pending[0]
            $pending.RemoveAt(0)
            $next = [System.IO.Path]::Combine($current, $part)
            if (-not $missing) {
                $item = Get-Item -LiteralPath $next -Force -ErrorAction SilentlyContinue
                if ($null -eq $item) {
                    $missing = $true
                } elseif ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                    $target = Get-Cf4LinkTarget $item
                    $hops++
                    if (-not $target -or $hops -gt 40) { return $null }
                    if (-not [System.IO.Path]::IsPathRooted($target)) { $target = [System.IO.Path]::Combine($current, $target) }
                    try { $target = [System.IO.Path]::GetFullPath($target) } catch { return $null }
                    $root = [System.IO.Path]::GetPathRoot($target)
                    $pending.InsertRange(0, [string[]]$target.Substring($root.Length).Split($separators, [System.StringSplitOptions]::RemoveEmptyEntries))
                    $current = $root
                    continue
                }
            }
            $current = $next
        }
        $current
    }

    # Whether the path $Path is $Parent or inside it (separators and case set aside).
    function Test-Cf4PathWithin([string]$Path, [string]$Parent) {
        if (-not $Path -or -not $Parent) { return $false }
        $a = $Path.Replace('\', '/').TrimEnd('/')
        $b = $Parent.Replace('\', '/').TrimEnd('/')
        $a -ieq $b -or $a.StartsWith($b + '/', [StringComparison]::OrdinalIgnoreCase)
    }

    # Refuses where $Path is, physically (links followed, before anything is made), ConsensFlow 3's
    # %USERPROFILE%\.consensflow or inside it, or the profile folder itself.
    function Assert-Cf4NotProtected([string]$Path) {
        $physical = Resolve-Cf4PhysicalPath $Path
        if (-not $physical) { Stop-Cf4 "could not tell where $Path leads (a link in it cannot be followed)." }
        if (-not $env:USERPROFILE) { return }
        $cf3 = Resolve-Cf4PhysicalPath (Join-Path $env:USERPROFILE '.consensflow')
        $profileFolder = Resolve-Cf4PhysicalPath $env:USERPROFILE
        if (-not $cf3 -or -not $profileFolder) { Stop-Cf4 "could not tell where $($env:USERPROFILE) leads." }
        if ((Test-Cf4PathWithin $physical $cf3) -or $physical.Replace('\', '/').TrimEnd('/') -ieq $profileFolder.Replace('\', '/').TrimEnd('/')) {
            Stop-Cf4 "'$Path' is, through its links, ${physical}: ConsensFlow 3's .consensflow (or inside it) or the profile folder itself, which ConsensFlow 4 never uses."
        }
    }

    function Move-Cf4Directory([string]$From, [string]$To) {
        [System.IO.Directory]::Move($From, $To)
    }

    # Writes $Bytes to $Path in one step: a sibling temporary file, then File.Replace over the old
    # file (or File.Move where there is none). The old file is never deleted first. ([NullString]:
    # a $null passed to a .NET string parameter would arrive as "", which Replace refuses.)
    function Write-Cf4FileAtomically([string]$Path, [byte[]]$Bytes) {
        $temporary = Join-Path ([System.IO.Path]::GetDirectoryName($Path)) ([System.IO.Path]::GetFileName($Path) + '.' + [guid]::NewGuid().ToString('N') + '.tmp')
        [System.IO.File]::WriteAllBytes($temporary, $Bytes)
        try {
            if ([System.IO.File]::Exists($Path)) { [System.IO.File]::Replace($temporary, $Path, [NullString]::Value) }
            else { [System.IO.File]::Move($temporary, $Path) }
        } finally {
            if ([System.IO.File]::Exists($temporary)) { [System.IO.File]::Delete($temporary) }
        }
    }

    # Points current.txt at $Release (the path and a newline, as cf-host writes it), atomically.
    function Set-Cf4CurrentText([string]$Home4, [string]$Release) {
        Write-Cf4FileAtomically (Join-Path $Home4 'current.txt') ((New-Object System.Text.UTF8Encoding($false)).GetBytes("$Release`n"))
    }

    # Points the `current` junction cf-host keeps (service.rs set_current_release) at $Release, with
    # no shell in between (paths are never parsed by cmd.exe): an existing junction is removed as a
    # link (never its target's contents), a real folder there is refused, and the new junction must
    # point at $Release. Anything else throws. (A symbolic link where junctions do not exist: tests.)
    function Set-Cf4CurrentJunction([string]$Home4, [string]$Release) {
        if ($Home4 -match '[\[\]*?]' -or $Release -match '[\[\]*?]') {
            throw "consensflow4: '$Home4' holds a wildcard character ([, ], * or ?), which New-Item cannot take literally; choose another -HomeDir."
        }
        $link = Join-Path $Home4 'current'
        if ($null -ne (Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue)) { Remove-Cf4CurrentLink $link }
        New-Cf4CurrentLink $Home4 $Release
    }

    # Whether the link target $Target (relative to $Home4 where it is relative) names $Path.
    function Test-Cf4SameTarget([string]$Target, [string]$Path, [string]$Home4) {
        if (-not $Target -or -not $Path) { return $false }
        if (-not [System.IO.Path]::IsPathRooted($Target)) { $Target = [System.IO.Path]::Combine($Home4, $Target) }
        $a = [System.IO.Path]::GetFullPath($Target)
        $b = [System.IO.Path]::GetFullPath($Path)
        (Test-Cf4PathWithin $a $b) -and (Test-Cf4PathWithin $b $a)
    }

    # Removes the link or junction $Link itself, never what it points at; a real folder throws.
    function Remove-Cf4CurrentLink([string]$Link) {
        $existing = Get-Item -LiteralPath $Link -Force -ErrorAction Stop
        if (-not ($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw "consensflow4: $Link is a folder, not a junction, so it was left alone. Move it away and run this again."
        }
        if (Test-Cf4OnWindows) { [System.IO.Directory]::Delete($Link, $false) } else { [System.IO.File]::Delete($Link) }
    }

    # Makes <Home4>\current a junction to $Target (a symbolic link where junctions do not exist) and
    # checks that it points there; throws otherwise.
    function New-Cf4CurrentLink([string]$Home4, [string]$Target) {
        $link = Join-Path $Home4 'current'
        $type = if (Test-Cf4OnWindows) { 'Junction' } else { 'SymbolicLink' }
        $null = New-Item -ItemType $type -Path $Home4 -Name 'current' -Value $Target
        $made = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
        $points = if ($null -ne $made) { Get-Cf4LinkTarget $made } else { $null }
        if ($null -eq $made -or -not ($made.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or -not (Test-Cf4SameTarget $points $Target $Home4)) {
            throw "consensflow4: the junction $link does not point at $Target."
        }
    }

    # A Windows path in one comparable form: GetFullPath (on Windows), '/' as '\', no '.' or empty
    # segment, '..' applied, no trailing '\'. $null where it cannot be read.
    function Get-Cf4ComparablePath([string]$Path) {
        if (-not $Path) { return $null }
        $text = $Path.Replace('/', '\')
        if (Test-Cf4OnWindows) {
            try { $text = [System.IO.Path]::GetFullPath($text) } catch { return $null }
        }
        if ($text.StartsWith('\\?\UNC\')) { $text = '\\' + $text.Substring(8) }
        elseif ($text.StartsWith('\\?\')) { $text = $text.Substring(4) }
        $prefix = ''
        if ($text.StartsWith('\\')) { $prefix = '\\'; $text = $text.Substring(2) }
        $parts = New-Object System.Collections.Generic.List[string]
        foreach ($segment in $text.Split([char]'\')) {
            if ($segment -eq '' -or $segment -eq '.') { continue }
            if ($segment -eq '..') { if ($parts.Count -gt 1) { $parts.RemoveAt($parts.Count - 1) }; continue }
            $parts.Add($segment)
        }
        if ($parts.Count -eq 0) { return $null }
        $prefix + ($parts -join '\')
    }

    # D-8: refuses while any cf-host.exe runs (a setup without /KEEP_HOST stops it), or, for the app,
    # while anything runs from its folder (paths compared in one normalized form), or while a
    # cf-desktop.exe runs whose location cannot be read. Nothing is ever stopped.
    function Assert-Cf4NotRunning([string]$InstallDir, [bool]$HostOnly) {
        $processes = @(Get-Cf4Processes)
        $hosts = @($processes | Where-Object { $_.Name -ieq 'cf-host' })
        if ($hosts.Count -gt 0) {
            $ids = ($hosts | ForEach-Object { $_.Id }) -join ', '
            if ($HostOnly) {
                Stop-Cf4 "cf-host.exe is running (process $ids). Stop the ConsensFlow 4 host first (quit ConsensFlow 4, or run its cf-host.exe service uninstall --mode user); the installer never stops it."
            }
            Stop-Cf4 "cf-host.exe is running (process $ids), and the setup would stop it. Update from inside ConsensFlow 4 (its in-app updater keeps the host running), or quit ConsensFlow 4 and stop its host first; the installer never stops it."
        }
        if ($HostOnly -or -not $InstallDir) { return }
        foreach ($desktop in @($processes | Where-Object { $_.Name -ieq 'cf-desktop' })) {
            if (-not (Get-Cf4ComparablePath ([string]$desktop.Path))) {
                Stop-Cf4 "ConsensFlow 4 (cf-desktop.exe, process $($desktop.Id)) is running, and where it runs from cannot be read. Close ConsensFlow 4 and run this again, or update from inside the app; the installer never stops it."
            }
        }
        # Both sides physically (links and junctions followed), then in one form: an install folder
        # that is a junction to the folder a copy runs from is that folder.
        $physicalFolder = $InstallDir
        if ([System.IO.Path]::IsPathRooted($InstallDir)) {
            $physicalFolder = Resolve-Cf4PhysicalPath $InstallDir
            if (-not $physicalFolder) { Stop-Cf4 "the install folder '$InstallDir' cannot be read (a link in it cannot be followed)." }
        }
        $folder = Get-Cf4ComparablePath $physicalFolder
        if (-not $folder) { Stop-Cf4 "the install folder '$InstallDir' cannot be read." }
        $inside = $folder + '\'
        $open = @($processes | Where-Object {
                $path = [string]$_.Path
                $running = Get-Cf4ComparablePath $path
                $match = $running -and $running.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase)
                if (-not $match -and $_.Name -ieq 'cf-desktop' -and $path -and [System.IO.Path]::IsPathRooted($path)) {
                    $physical = Resolve-Cf4PhysicalPath $path
                    $running = if ($physical) { Get-Cf4ComparablePath $physical } else { $null }
                    $match = $running -and $running.StartsWith($inside, [StringComparison]::OrdinalIgnoreCase)
                }
                $match
            })
        if ($open.Count -gt 0) {
            $names = ($open | ForEach-Object { $_.Path } | Sort-Object -Unique) -join ', '
            Stop-Cf4 "ConsensFlow 4 is running from $InstallDir ($names). Quit it and run this again, or update from inside the app; the installer never stops it."
        }
    }

    # An install folder NSIS takes after /D=: absolute (drive or UNC), no quotes, no control characters.
    function Test-Cf4InstallDir([string]$Path) {
        if ($Path.Length -gt 240) { return $false }
        if ($Path -cnotmatch '\A([A-Za-z]:\\|\\\\[^\\/]+\\[^\\/]+)') { return $false }
        if ($Path -match '["\x00-\x1f\x7f*?<>|]') { return $false }
        if ($Path.Substring(2) -match ':') { return $false }
        foreach ($segment in $Path.Substring(2).Split([char[]]@('\', '/'))) { if ($segment -eq '..') { return $false } }
        $true
    }

    # ---------------------------------------------------------------------------------------------
    # The host's .zip: every entry checked before anything is unpacked (Zip Slip).

    # Why the zip entry name $Name is not a safe relative path, or $null: no absolute or drive-rooted
    # path, no backslash, no ':', no control character, no '.', '..' or empty segment.
    function Get-Cf4EntryProblem([string]$Name) {
        if (-not $Name) { return 'an entry without a name' }
        if ($Name -match '[\x00-\x1f\x7f]') { return "a name with a control character" }
        if ($Name.Contains('\')) { return "a name with a backslash: $Name" }
        if ($Name.StartsWith('/')) { return "an absolute path: $Name" }
        if ($Name.Contains(':')) { return "a drive or stream name: $Name" }
        $trimmed = if ($Name.EndsWith('/')) { $Name.Substring(0, $Name.Length - 1) } else { $Name }
        foreach ($segment in $trimmed.Split([char]'/')) {
            if ($segment -eq '..') { return "a path that leaves its folder: $Name" }
            if ($segment -eq '' -or $segment -eq '.') { return "a path that is not plain: $Name" }
        }
        $null
    }

    # Why the existing release folder $Release must not be replaced, or $null where it may: it must
    # hold only regular files the signed manifest lists ($Listed) or its manifest.json/manifest.sig,
    # and the folders on the way to them; no link, no junction, nothing else. And names are no
    # proof: it must be empty, or carry a manifest.json whose manifest.sig holds under k1 or k2, or
    # hold only the verified release's exact bytes ($ManifestBytes, $SigText, and $Listed's files).
    function Get-Cf4ReleaseProblem([string]$Release, [object[]]$Listed, [byte[]]$ManifestBytes, [string]$SigText) {
        $allowed = @{}
        $folders = @{}
        foreach ($name in @(@($Listed | ForEach-Object { $_.Name }) + @('manifest.json', 'manifest.sig'))) {
            $allowed[$name] = $true
            $parts = $name.Split('/')
            for ($i = 1; $i -lt $parts.Length; $i++) { $folders[($parts[0..($i - 1)] -join '/')] = $true }
        }
        $separator = [System.IO.Path]::DirectorySeparatorChar
        $root = [System.IO.Path]::GetFullPath($Release).TrimEnd('\', '/') + $separator
        foreach ($item in @(Get-ChildItem -LiteralPath $Release -Recurse -Force -ErrorAction Stop)) {
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return "a link or junction: $($item.FullName)" }
            $full = [System.IO.Path]::GetFullPath($item.FullName)
            if (-not $full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { return "an entry outside it: $full" }
            $relative = $full.Substring($root.Length).Replace('\', '/')
            if ($item.PSIsContainer) {
                if (-not $folders.ContainsKey($relative)) { return "a folder that is not part of the release: $relative" }
            } elseif (-not $allowed.ContainsKey($relative)) {
                return "a file that is not part of the release: $relative"
            }
        }
        $files = @(Get-ChildItem -LiteralPath $Release -Recurse -Force -File -ErrorAction Stop)
        if ($files.Count -eq 0) { return $null }
        $heldManifest = Join-Path $Release 'manifest.json'
        $heldSig = Join-Path $Release 'manifest.sig'
        if ([System.IO.File]::Exists($heldManifest) -and [System.IO.File]::Exists($heldSig) -and (Get-Item -LiteralPath $heldSig -Force).Length -le 4096) {
            $signature = ConvertFrom-Cf4Signature ([System.IO.File]::ReadAllText($heldSig).Trim())
            if ($null -ne $signature) {
                $bytes = [System.IO.File]::ReadAllBytes($heldManifest)
                foreach ($keyId in @('k1', 'k2')) {
                    if (Test-Cf4Ed25519 (Get-Cf4TrustedKey $keyId) $bytes $signature) { return $null }
                }
            }
        }
        $byName = @{}
        foreach ($entry in @($Listed)) { $byName[$entry.Name] = $entry }
        foreach ($file in $files) {
            $relative = [System.IO.Path]::GetFullPath($file.FullName).Substring($root.Length).Replace('\', '/')
            $same = $false
            if ($relative -ceq 'manifest.json') {
                $same = $null -ne $ManifestBytes -and (Test-Cf4SameBytes ([System.IO.File]::ReadAllBytes($file.FullName)) $ManifestBytes)
            } elseif ($relative -ceq 'manifest.sig') {
                $same = [System.IO.File]::ReadAllText($file.FullName).Trim() -ceq $SigText
            } elseif ($byName.ContainsKey($relative)) {
                $same = $file.Length -eq $byName[$relative].Size -and (Get-Cf4FileSha256 $file.FullName) -ceq $byName[$relative].Sha256
            }
            if (-not $same) {
                return "$relative, which is not the release's own (no manifest.sig by ConsensFlow 4's release keys vouches for it, and its bytes are not the verified release's)"
            }
        }
        $null
    }

    # Unpacks the verified zip $Zip into the empty folder $Into after checking every entry.
    function Expand-Cf4Zip([string]$Zip, [string]$Into) {
        Add-Type -AssemblyName System.IO.Compression
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($Zip)
        try {
            $entries = @($archive.Entries)
            if ($entries.Count -eq 0 -or $entries.Count -gt 20000) { Stop-Cf4 'the host archive is empty or holds too many entries.' }
            $total = [long]0
            foreach ($entry in $entries) {
                $problem = Get-Cf4EntryProblem $entry.FullName
                if ($problem) { Stop-Cf4 "the host archive holds $problem" }
                $unixType = ($entry.ExternalAttributes -shr 16) -band 0xF000
                if ($unixType -ne 0 -and $unixType -ne 0x8000 -and $unixType -ne 0x4000) { Stop-Cf4 "the host archive holds a link or special file: $($entry.FullName)" }
                $total += $entry.Length
            }
            if ($total -gt 1073741824) { Stop-Cf4 'the host archive expands to more than 1 GiB.' }
            $root = [System.IO.Path]::GetFullPath($Into).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
            foreach ($entry in $entries) {
                $relative = $entry.FullName.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
                $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($root, $relative))
                if (-not $target.StartsWith($root, [StringComparison]::Ordinal)) { Stop-Cf4 "the host archive holds a path that leaves its folder: $($entry.FullName)" }
                if ($entry.FullName.EndsWith('/')) { [void][System.IO.Directory]::CreateDirectory($target); continue }
                [void][System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($target))
                $in = $entry.Open()
                try {
                    $out = [System.IO.File]::Open($target, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                    try { $in.CopyTo($out) } finally { $out.Dispose() }
                } finally { $in.Dispose() }
            }
        } finally {
            $archive.Dispose()
        }
    }

    # ---------------------------------------------------------------------------------------------
    # Setup (the desktop app).

    function Install-Cf4Setup($Context, $Options, $Feed) {
        $platform = $Context.Platform
        if ($platform.Arch -ne 'AMD64') { Stop-Cf4 "ConsensFlow 4 for Windows is made for x64 PCs; this one's processor is '$($platform.Arch)'." }
        foreach ($floor in @($Cf4WindowsFloor, $Feed.MinWindows)) {
            $status = Test-Cf4OsAtLeast $platform.Version $floor
            if ($status -eq 1) { Stop-Cf4 "ConsensFlow 4 $($Feed.Version) needs Windows $floor or later. This PC has Windows $($platform.Version)." }
            if ($status -ne 0) { Stop-Cf4 "ConsensFlow 4 $($Feed.Version) needs Windows $floor or later, and this PC's version could not be read ('$($platform.Version)')." }
        }
        foreach ($scope in @('Machine', 'Machine32')) {
            $machine = Get-Cf4UninstallEntry $scope
            if ($null -ne $machine) {
                Stop-Cf4 "ConsensFlow 4 $($machine.DisplayVersion) is installed for all users of this PC. This installer installs per user and would put a second copy beside it: keep updating that one from the app, or uninstall it first."
            }
        }
        if (Test-Cf4AppxInstalled) {
            Stop-Cf4 'ConsensFlow 4 is installed from the Microsoft Store (or as an MSIX package) for this user. Keep updating it from the Store, or uninstall it first.'
        }
        $target = Get-Cf4Target $Feed 'windows-x64' 'windows-nsis-setup' '-setup.exe'

        $user = Get-Cf4UninstallEntry 'User'
        $installed = if ($null -ne $user) { $user.DisplayVersion } else { '' }
        if ($installed -and -not $Options.VersionNamed -and $installed -cmatch $Cf4SemVer -and (Test-Cf4Newer $installed $Feed.Version)) {
            Stop-Cf4 "ConsensFlow 4 $installed is installed, newer than $($Feed.Version), which the $($Feed.Channel) channel names. To go back to $($Feed.Version), run this with -Version $($Feed.Version) (or `$env:CONSENSFLOW4_VERSION = '$($Feed.Version)')."
        }
        $installDir = $Options.InstallDir
        if (-not $installDir -and $null -ne $user -and $user.InstallLocation) { $installDir = $user.InstallLocation }
        if (-not $installDir) {
            if (-not $env:LOCALAPPDATA) { Stop-Cf4 'LOCALAPPDATA is not set, so the per-user install folder is not known; pass -InstallDir.' }
            $installDir = $env:LOCALAPPDATA.TrimEnd('\') + '\Programs\ConsensFlow 4'
        }
        $installDir = $installDir.Replace('/', '\').TrimEnd('\')
        if (-not (Test-Cf4InstallDir $installDir)) { Stop-Cf4 "'$installDir' cannot be the install folder: it must be an absolute path (C:\... or \\server\share\...) without quotes or control characters." }
        # One form from here on (no '.' segment, no doubled separator), for the setup and the checks.
        $installDir = Get-Cf4ComparablePath $installDir
        if (-not $installDir -or -not (Test-Cf4InstallDir $installDir)) { Stop-Cf4 'the install folder cannot be read.' }
        Assert-Cf4NotRunning $installDir $false

        Write-Cf4 "ConsensFlow 4 $($Feed.Version) ($($Feed.Channel) channel, windows-x64): feed signed by release key $($Feed.KeyId)"
        if ($Options.DryRun) {
            Write-Cf4 "dry run: would download $($target.Url)"
            Write-Cf4 "dry run: SHA-256 $($target.Sha256), $($target.Size) bytes"
            $was = if ($installed) { " (replacing $installed)" } else { '' }
            Write-Cf4 "dry run: would run the per-user setup into $installDir$was; nothing was changed."
            return @{ DryRun = $true; InstallDir = $installDir; Target = $target; Version = $Feed.Version }
        }

        $setup = Join-Path $Context.Temp $target.File
        Write-Cf4 "downloading $($target.File) ($($target.Size) bytes)"
        if (-not (Get-Cf4File $Context $target.Url "assets/$($target.File)" $setup $target.Size '')) { Stop-Cf4 "$($target.Url) does not exist. See $Cf4ReleasesPage" }
        # Held from before its hash is taken until it has run: others may read it (Windows runs it),
        # and nothing may write, rename or delete it in between.
        $held = [System.IO.File]::Open($setup, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        try {
            if ($held.Length -ne $target.Size) { Stop-Cf4 "$($target.File) is $($held.Length) bytes; the signed feed says $($target.Size)." }
            $got = Get-Cf4Sha256 $held
            if ($got -cne $target.Sha256) { Stop-Cf4 "$($target.File) has SHA-256 $got; the signed feed says $($target.Sha256)." }
            Write-Cf4 "$($target.File) matches the signed feed (size and SHA-256)"
            Write-Cf4 $Cf4AuthenticodeNote
            Assert-Cf4NotRunning $installDir $false
            Write-Cf4 "installing ConsensFlow 4 $($Feed.Version) into $installDir"
            $code = Start-Cf4Setup $setup $installDir
        } finally {
            $held.Dispose()
        }
        if ($code -ne 0) { throw "consensflow4: the setup ended with exit code $code." }
        $after = Get-Cf4UninstallEntry 'User'
        if ($null -eq $after -or $after.DisplayVersion -cne $Feed.Version) {
            $said = if ($null -ne $after) { $after.DisplayVersion } else { 'nothing' }
            throw "consensflow4: the setup ran, and Windows lists ConsensFlow 4 as version '$said', not $($Feed.Version)."
        }
        Write-Cf4 "ConsensFlow 4 $($Feed.Version) is installed in $installDir. Open it from the Start menu."
        @{ DryRun = $false; InstallDir = $installDir; Target = $target; Version = $Feed.Version }
    }

    # ---------------------------------------------------------------------------------------------
    # The headless host (-HostOnly).

    function Install-Cf4Host($Context, $Options, $Feed) {
        $platform = $Context.Platform
        if ($platform.Arch -ne 'AMD64') { Stop-Cf4 "the ConsensFlow 4 host for Windows is made for x64 PCs; this one's processor is '$($platform.Arch)'." }
        $status = Test-Cf4OsAtLeast $platform.Version $Feed.MinWindows
        if ($status -ne 0) { Stop-Cf4 "ConsensFlow 4 $($Feed.Version) needs Windows $($Feed.MinWindows) or later; this PC has '$($platform.Version)'." }
        $targetName = 'windows-x64'

        $home4 = $Options.HomeDir
        if (-not $home4) {
            if (-not $env:USERPROFILE) { Stop-Cf4 'USERPROFILE is not set, so the host home is not known; pass -HomeDir.' }
            $home4 = Join-Path $env:USERPROFILE '.consensflow4'
        }
        if (-not [System.IO.Path]::IsPathRooted($home4) -or $home4 -match '[\x00-\x1f\x7f"]') { Stop-Cf4 "the host home must be an absolute path, not '$home4'." }
        $home4 = [System.IO.Path]::GetFullPath($home4).TrimEnd('\', '/')
        # Where the home is physically (links and junctions followed, nothing made yet) must not be
        # ConsensFlow 3's .consensflow, inside it, or the profile folder.
        Assert-Cf4NotProtected $home4
        $releases = Join-Path $home4 'releases'
        $release = Join-Path $releases $Feed.Version
        foreach ($part in @($releases, $release)) {
            $item = Get-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
            if ($null -ne $item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                Stop-Cf4 "$part is a link or junction, which ConsensFlow 4 never makes; it was left alone."
            }
        }
        $installed = ''
        $currentTxt = Join-Path $home4 'current.txt'
        if (Test-Path -LiteralPath $currentTxt -PathType Leaf) {
            $line = @(Get-Content -LiteralPath $currentTxt -TotalCount 1)
            if ($line.Count -gt 0) {
                $leaf = Split-Path -Leaf ([string]$line[0]).Trim().TrimEnd('\', '/')
                if ($leaf -cmatch $Cf4SemVer) { $installed = $leaf }
            }
        }
        if ($installed -and -not $Options.VersionNamed -and (Test-Cf4Newer $installed $Feed.Version)) {
            Stop-Cf4 "ConsensFlow 4 host $installed is current in $home4, newer than $($Feed.Version), which the $($Feed.Channel) channel names. To go back to $($Feed.Version), run this with -Version $($Feed.Version)."
        }
        Assert-Cf4NotRunning '' $true

        $manifestName = "consensflow4-host-$targetName-manifest.json"
        $sigName = "consensflow4-host-$targetName-manifest.sig"
        $base = "$Cf4DownloadPrefix/v$($Feed.Version)"
        $manifestPath = Join-Path $Context.Temp $manifestName
        $sigPath = Join-Path $Context.Temp $sigName
        if (-not (Get-Cf4File $Context "$base/$manifestName" "assets/$manifestName" $manifestPath 1048576 '')) { Stop-Cf4 "$base/$manifestName does not exist." }
        if (-not (Get-Cf4File $Context "$base/$sigName" "assets/$sigName" $sigPath 4096 '')) { Stop-Cf4 "$base/$sigName does not exist." }
        $manifestBytes = [System.IO.File]::ReadAllBytes($manifestPath)
        $sigText = ([System.IO.File]::ReadAllText($sigPath)).Trim()
        $signature = ConvertFrom-Cf4Signature $sigText
        if ($null -eq $signature) { Stop-Cf4 "$sigName holds no well-formed Ed25519 signature." }
        $manifestKey = $null
        foreach ($keyId in @('k1', 'k2')) {
            if (Test-Cf4Ed25519 (Get-Cf4TrustedKey $keyId) $manifestBytes $signature) { $manifestKey = $keyId; break }
        }
        if ($null -eq $manifestKey) { Stop-Cf4 "$manifestName does not carry a valid Ed25519 signature by ConsensFlow 4's release keys (k1, k2); nothing from it was used." }

        # The very bytes whose signature held are what is read (strict UTF-8), never the file again.
        if ($manifestBytes.Length -eq 0 -or $manifestBytes.Length -gt 1048576) { Stop-Cf4 "$manifestName is empty or larger than 1 MiB." }
        try { $manifestText = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($manifestBytes) } catch { Stop-Cf4 "$manifestName is not UTF-8 text." }
        $manifest = ConvertFrom-Cf4Json $manifestText $manifestName
        $said = Get-Cf4JsonString $manifest 'version'
        if ($said -cne $Feed.Version) { Stop-Cf4 "$manifestName is for version '$said', not $($Feed.Version)." }
        $said = Get-Cf4JsonString $manifest 'target'
        if ($said -cne $targetName) { Stop-Cf4 "$manifestName is for target '$said', not $targetName." }
        $archiveName = [string](Get-Cf4JsonString $manifest 'archiveName')
        if ($archiveName -cnotmatch '\A[A-Za-z0-9._-]+\.zip\z') { Stop-Cf4 "$manifestName names an archive that is not one plain .zip file name: '$archiveName'." }
        $archiveSha = [string](Get-Cf4JsonString $manifest 'archiveSha256')
        if ($archiveSha -cnotmatch '\A[0-9a-f]{64}\z') { Stop-Cf4 "$manifestName's archiveSha256 is not 64 lowercase hex digits." }
        $filesField = Get-Cf4JsonField $manifest 'files'
        $files = @()
        if ($null -ne $filesField -and $null -ne $filesField.Value) { $files = @($filesField.Value) }
        if ($files.Count -eq 0) { Stop-Cf4 "$manifestName lists no files." }
        $listed = @()
        foreach ($file in $files) {
            $name = Get-Cf4JsonString $file 'name'
            $sha = Get-Cf4JsonString $file 'sha256'
            $size = Get-Cf4JsonInteger $file 'size'
            if ($null -eq $name -or $null -ne (Get-Cf4EntryProblem $name) -or $name.EndsWith('/')) { Stop-Cf4 "$manifestName lists a file at an unsafe path: '$name'." }
            if ($null -eq $sha -or $sha -cnotmatch '\A[0-9a-f]{64}\z') { Stop-Cf4 "$manifestName lists $name with a SHA-256 that is not 64 lowercase hex digits." }
            if ($null -eq $size -or $size -lt 0) { Stop-Cf4 "$manifestName lists $name without a whole-number size." }
            $listed += @{ Name = $name; Sha256 = $sha; Size = [long]$size }
        }
        foreach ($program in @('cf-host.exe', 'cf4.exe')) {
            if (-not ($listed | Where-Object { $_.Name -ceq $program })) { Stop-Cf4 "$manifestName does not list $program." }
        }

        Write-Cf4 "ConsensFlow 4 host $($Feed.Version) ($($Feed.Channel) channel, $targetName): feed signed by $($Feed.KeyId), host manifest signed by $manifestKey"
        if ($Options.DryRun) {
            Write-Cf4 "dry run: would download $base/$archiveName"
            Write-Cf4 "dry run: SHA-256 $archiveSha"
            $was = if ($installed) { " (current: $installed)" } else { '' }
            Write-Cf4 "dry run: would install $release$was and point $currentTxt at it"
            if ($Options.NoService) { Write-Cf4 'dry run: would not register the host service (-NoService); nothing was changed.' }
            else { Write-Cf4 "dry run: would run `"$release\cf-host.exe`" service install --mode user --from `"$release`" --home `"$home4`"; nothing was changed." }
            return @{ DryRun = $true; Release = $release; Home = $home4; Version = $Feed.Version }
        }

        $zip = Join-Path $Context.Temp $archiveName
        Write-Cf4 "downloading $archiveName"
        if (-not (Get-Cf4File $Context "$base/$archiveName" "assets/$archiveName" $zip 536870912 '')) { Stop-Cf4 "$base/$archiveName does not exist." }
        $held = [System.IO.File]::Open($zip, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        try {
            $got = Get-Cf4Sha256 $held
            if ($got -cne $archiveSha) { Stop-Cf4 "$archiveName has SHA-256 $got; the signed manifest says $archiveSha." }
            Assert-Cf4NotProtected $releases
            [void][System.IO.Directory]::CreateDirectory($releases)
            # Checked again once made: what was made is where it was meant to be.
            if ((Get-Item -LiteralPath $releases -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { Stop-Cf4 "$releases is a link or junction, which ConsensFlow 4 never makes." }
            Assert-Cf4NotProtected $releases
            $stage = Join-Path $releases ('.staging.' + [guid]::NewGuid().ToString('N'))
            [void][System.IO.Directory]::CreateDirectory($stage)
            $Context.Stage = $stage
            Expand-Cf4Zip $zip $stage
        } finally {
            $held.Dispose()
        }
        foreach ($file in $listed) {
            $path = Join-Path $stage ($file.Name.Replace('/', [System.IO.Path]::DirectorySeparatorChar))
            if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Stop-Cf4 "$archiveName has no file $($file.Name), which the signed manifest lists." }
            $item = Get-Item -LiteralPath $path -Force
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { Stop-Cf4 "$($file.Name) in $archiveName is a link." }
            if ($item.Length -ne $file.Size) { Stop-Cf4 "$($file.Name) in $archiveName is not the $($file.Size) bytes the signed manifest says." }
            if ((Get-Cf4FileSha256 $path) -cne $file.Sha256) { Stop-Cf4 "$($file.Name) in $archiveName does not have the SHA-256 the signed manifest says." }
        }
        [System.IO.File]::WriteAllBytes((Join-Path $stage 'manifest.json'), $manifestBytes)
        [System.IO.File]::WriteAllText((Join-Path $stage 'manifest.sig'), "$sigText`n", (New-Object System.Text.UTF8Encoding($false)))
        Write-Cf4 'every file matches the signed manifest (size and SHA-256)'

        $previousCurrent = $null
        if ([System.IO.File]::Exists($currentTxt)) { $previousCurrent = [System.IO.File]::ReadAllBytes($currentTxt) }
        # Where the `current` junction points before the commit (empty where there is none), so a
        # rollback can point it back even if a new one was made in between.
        $previousLink = ''
        $linkItem = Get-Item -LiteralPath (Join-Path $home4 'current') -Force -ErrorAction SilentlyContinue
        if ($null -ne $linkItem -and ($linkItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            $previousLink = [string](Get-Cf4LinkTarget $linkItem)
            if ($previousLink -and -not [System.IO.Path]::IsPathRooted($previousLink)) { $previousLink = [System.IO.Path]::Combine($home4, $previousLink) }
        }
        if (Test-Path -LiteralPath $release) {
            # Only a folder that holds nothing but this release is replaced; anything else is left.
            $problem = Get-Cf4ReleaseProblem $release $listed $manifestBytes $sigText
            if ($problem) { Stop-Cf4 "$release holds $problem. It is not only ConsensFlow 4 host $($Feed.Version), so it was left alone: move that away and run this again." }
            $old = Join-Path $releases ('.old.' + [guid]::NewGuid().ToString('N'))
            [void][System.IO.Directory]::CreateDirectory($old)
            $Context.Old = $old
            Move-Cf4Directory $release (Join-Path $old $Feed.Version)
        }
        # The previous release stays in .old until the new one is in place and current.txt and the
        # junction point at it; any failure on the way puts everything back.
        $placed = $false
        try {
            Move-Cf4Directory $stage $release
            $placed = $true
            $Context.Stage = $null
            Set-Cf4CurrentText $home4 $release
            Set-Cf4CurrentJunction $home4 $release
        } catch {
            $why = $_.Exception.Message
            $rollback = Undo-Cf4HostActivation $Context $release $stage $placed $previousCurrent $home4 $Feed.Version $previousLink
            throw "consensflow4: ConsensFlow 4 host $($Feed.Version) could not be put in place ($why). $rollback"
        }
        if ($Context.Old) {
            Remove-Item -LiteralPath $Context.Old -Recurse -Force -ErrorAction SilentlyContinue
            $Context.Old = $null
        }
        Write-Cf4 "ConsensFlow 4 host $($Feed.Version) is installed in $release ($currentTxt points at it)"
        if ($Options.NoService) {
            Write-Cf4 "the host service was not registered (-NoService). To start it: & `"$release\cf-host.exe`" service install --mode user --from `"$release`" --home `"$home4`""
        } else {
            Write-Cf4 "registering the host service: `"$release\cf-host.exe`" service install --mode user --from `"$release`" --home `"$home4`""
            $code = Invoke-Cf4HostService $release $home4
            if ($code -ne 0) { throw "consensflow4: the host is installed in $release, but its service could not be registered (exit code $code)." }
        }
        @{ DryRun = $false; Release = $release; Home = $home4; Version = $Feed.Version }
    }

    # Puts back what was there before an activation that failed: the new release out (into its
    # staging folder, removed at the end), the previous release back from .old, current.txt as it
    # was, and the `current` junction pointing where it pointed before ($PreviousLink; none, where
    # it is empty), even where a junction to the new release was made meanwhile. Says what it could
    # not do.
    function Undo-Cf4HostActivation($Context, [string]$Release, [string]$Stage, [bool]$Placed, $PreviousCurrent, [string]$Home4, [string]$Version, [string]$PreviousLink) {
        $problems = New-Object System.Collections.Generic.List[string]
        if ($Placed -and (Test-Path -LiteralPath $Release)) {
            try { Move-Cf4Directory $Release $Stage; $Context.Stage = $Stage } catch { $problems.Add("the new release stays at $Release") }
        }
        if ($Context.Old) {
            $saved = Join-Path $Context.Old $Version
            if (Test-Path -LiteralPath $saved) {
                if (Test-Path -LiteralPath $Release) {
                    $problems.Add("the previous release is kept at $saved")
                } else {
                    try {
                        Move-Cf4Directory $saved $Release
                        Remove-Item -LiteralPath $Context.Old -Recurse -Force -ErrorAction SilentlyContinue
                        $Context.Old = $null
                    } catch {
                        $problems.Add("the previous release is kept at $saved")
                    }
                }
            }
        }
        $currentTxt = Join-Path $Home4 'current.txt'
        try {
            if ($null -ne $PreviousCurrent) {
                Write-Cf4FileAtomically $currentTxt $PreviousCurrent
            } elseif ([System.IO.File]::Exists($currentTxt)) {
                [System.IO.File]::Delete($currentTxt)
            }
        } catch {
            $problems.Add('current.txt could not be put back')
        }
        $link = Join-Path $Home4 'current'
        try {
            $now = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
            $isLink = $null -ne $now -and [bool]($now.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
            if ($null -ne $now -and -not $isLink) {
                # A real folder: this run never makes or removes one; it stays as it is.
            } elseif ($PreviousLink) {
                $pointsAt = if ($isLink) { [string](Get-Cf4LinkTarget $now) } else { '' }
                if (-not (Test-Cf4SameTarget $pointsAt $PreviousLink $Home4)) {
                    if ($isLink) { Remove-Cf4CurrentLink $link }
                    New-Cf4CurrentLink $Home4 $PreviousLink
                }
            } elseif ($isLink) {
                # There was none before: the one made for the new release goes.
                Remove-Cf4CurrentLink $link
            }
        } catch {
            $problems.Add("the current junction could not be pointed back at $(if ($PreviousLink) { $PreviousLink } else { 'nothing' }) ($($_.Exception.Message))")
        }
        if ($problems.Count -eq 0) { return 'Everything was put back as it was.' }
        'The rollback was incomplete: ' + ($problems -join '; ') + '.'
    }

    function Invoke-Cf4Install($Options) {
        if ($Options.Help) { Write-Host (Get-Cf4Usage); return }
        $platform = Get-Cf4Platform
        if (-not $platform.IsWindows) {
            Stop-Cf4 'this is the installer for Windows. On macOS or Linux, run in a terminal: curl -fsSL https://consensflow.ngvoicu.dev/install.sh | sh'
        }
        $context = @{ Source = ''; Temp = ''; Stage = $null; Old = $null; Platform = $platform }
        if ($Options.Source) {
            if (-not [System.IO.Path]::IsPathRooted($Options.Source) -or -not (Test-Path -LiteralPath $Options.Source -PathType Container)) {
                Stop-Cf4 "CONSENSFLOW4_INSTALL_SOURCE ($($Options.Source)) is not an absolute folder path."
            }
            $context.Source = $Options.Source
            Write-Cf4 "offline source: $($Options.Source) (still verified against the built-in release keys)"
        } else {
            [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
        }
        $context.Temp = Join-Path ([System.IO.Path]::GetTempPath()) ('consensflow4-install.' + [guid]::NewGuid().ToString('N'))
        [void][System.IO.Directory]::CreateDirectory($context.Temp)
        try {
            Write-Cf4 'installing ConsensFlow 4, side by side with ConsensFlow 3 (which is left alone)'
            $feed = Resolve-Cf4Release $context $Options
            if ($Options.HostOnly) { Install-Cf4Host $context $Options $feed } else { Install-Cf4Setup $context $Options $feed }
        } finally {
            if ($context.Stage -and (Test-Path -LiteralPath $context.Stage)) { Remove-Item -LiteralPath $context.Stage -Recurse -Force -ErrorAction SilentlyContinue }
            if ($context.Old -and (Test-Path -LiteralPath $context.Old)) { Write-Host "consensflow4: the previous release is kept at $($context.Old)" }
            Remove-Item -LiteralPath $context.Temp -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    # lib: end

    $null = Invoke-Cf4Install (Resolve-Cf4Options $PSBoundParameters)
} @args
