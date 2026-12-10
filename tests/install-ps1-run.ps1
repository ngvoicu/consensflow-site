# Runs tests/install-ps1.Tests.ps1 with plain pwsh and no PowerShell Gallery module (Chief m-533,
# Option B): a small runner that understands the Pester v5 subset that file uses (Describe, Context,
# BeforeAll, AfterAll, It with -TestCases, Set-ItResult -Skipped, and Should with -Be, -BeExactly,
# -BeTrue, -BeFalse, -BeNullOrEmpty, -BeLike, -Match, -MatchExactly, -Contain, -Throw
# [-ExpectedMessage], each with -Not). Pester itself and PSScriptAnalyzer run in Ubuntu CI (WEB-11).
#
#     pwsh -NoProfile -File tests/install-ps1-run.ps1
#
# Like Pester v5: the file is read first (blocks and tests are registered, nothing runs), then each
# block runs its BeforeAll in one scope, each test in a child scope of it (so it sees what BeforeAll
# defined), then its AfterAll. A test case's keys are variables in its test. Exits 1 if any fails.

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function New-ShimBlock([string]$Name) {
    [pscustomobject]@{
        Kind = 'block'
        Name = $Name
        Before = New-Object System.Collections.Generic.List[scriptblock]
        After = New-Object System.Collections.Generic.List[scriptblock]
        Children = New-Object System.Collections.Generic.List[object]
    }
}

$script:ShimRootBlock = New-ShimBlock 'install-ps1.Tests.ps1'
$script:ShimStack = New-Object System.Collections.Generic.Stack[object]
$script:ShimStack.Push($script:ShimRootBlock)
$script:ShimPassed = 0
$script:ShimFailed = 0
$script:ShimSkipped = 0
$script:ShimFailures = New-Object System.Collections.Generic.List[string]

function Describe {
    param([Parameter(Mandatory, Position = 0)][string]$Name, [Parameter(Mandatory, Position = 1)][scriptblock]$Fixture)
    $block = New-ShimBlock $Name
    $script:ShimStack.Peek().Children.Add($block)
    $script:ShimStack.Push($block)
    try { . $Fixture } finally { [void]$script:ShimStack.Pop() }
}

function Context {
    param([Parameter(Mandatory, Position = 0)][string]$Name, [Parameter(Mandatory, Position = 1)][scriptblock]$Fixture)
    Describe $Name $Fixture
}

function BeforeAll {
    param([Parameter(Mandatory, Position = 0)][scriptblock]$Scriptblock)
    $script:ShimStack.Peek().Before.Add($Scriptblock)
}

function AfterAll {
    param([Parameter(Mandatory, Position = 0)][scriptblock]$Scriptblock)
    $script:ShimStack.Peek().After.Add($Scriptblock)
}

function It {
    param(
        [Parameter(Mandatory, Position = 0)][string]$Name,
        [Parameter(Mandatory, Position = 1)][scriptblock]$Test,
        [Alias('ForEach')][hashtable[]]$TestCases,
        [switch]$Skip
    )
    $script:ShimStack.Peek().Children.Add([pscustomobject]@{ Kind = 'it'; Name = $Name; Test = $Test; Cases = $TestCases; Skip = [bool]$Skip })
}

function Set-ItResult {
    param([switch]$Skipped, [switch]$Inconclusive, [string]$Because)
    throw "SHIM-SKIP: $Because"
}

function Format-ShimValue($Value) {
    if ($null -eq $Value) { return '$null' }
    if ($Value -is [string]) { return "'$Value'" }
    if ($Value -is [array]) { return '@(' + (($Value | ForEach-Object { Format-ShimValue $_ }) -join ', ') + ')' }
    "$Value"
}

function Should {
    [CmdletBinding()]
    param(
        [Parameter(ValueFromPipeline)] $ActualValue,
        [switch]$Not,
        $Be, $BeExactly, $BeLike, $Match, $MatchExactly, $Contain,
        [switch]$BeTrue, [switch]$BeFalse, [switch]$BeNullOrEmpty,
        [switch]$Throw, [string]$ExpectedMessage,
        [string]$Because
    )
    begin { $items = New-Object System.Collections.Generic.List[object] }
    process { $items.Add($ActualValue) }
    end {
        $actual = if ($items.Count -eq 0) { $null } elseif ($items.Count -eq 1) { $items[0] } else { , $items.ToArray() }
        $bound = $PSBoundParameters
        $ok = $false
        $what = ''
        if ($bound.ContainsKey('Be')) {
            $ok = if ($actual -is [array] -or $Be -is [array]) { (@($actual) -join "`u{1}") -eq (@($Be) -join "`u{1}") } else { $actual -eq $Be }
            $what = "be $(Format-ShimValue $Be)"
        } elseif ($bound.ContainsKey('BeExactly')) {
            $ok = if ($actual -is [array] -or $BeExactly -is [array]) { (@($actual) -join "`u{1}") -ceq (@($BeExactly) -join "`u{1}") } else { $actual -ceq $BeExactly }
            $what = "be exactly $(Format-ShimValue $BeExactly)"
        } elseif ($bound.ContainsKey('BeLike')) {
            $ok = [string]$actual -like $BeLike
            $what = "be like '$BeLike'"
        } elseif ($bound.ContainsKey('Match')) {
            $ok = [string]$actual -match $Match
            $what = "match '$Match'"
        } elseif ($bound.ContainsKey('MatchExactly')) {
            $ok = [string]$actual -cmatch $MatchExactly
            $what = "match exactly '$MatchExactly'"
        } elseif ($bound.ContainsKey('Contain')) {
            $ok = @($actual) -contains $Contain
            $what = "contain $(Format-ShimValue $Contain)"
        } elseif ($BeTrue) {
            $ok = [bool]$actual
            $what = 'be true'
        } elseif ($BeFalse) {
            $ok = -not [bool]$actual
            $what = 'be false'
        } elseif ($BeNullOrEmpty) {
            $ok = $null -eq $actual -or ($actual -is [string] -and $actual.Length -eq 0) -or (($actual -is [array] -or $actual -is [System.Collections.ICollection]) -and @($actual).Count -eq 0)
            $what = 'be null or empty'
        } elseif ($Throw) {
            if ($actual -isnot [scriptblock]) { throw 'Should -Throw needs a script block' }
            $thrown = $null
            try { $null = & $actual } catch { $thrown = $_ }
            if ($Not) {
                if ($null -ne $thrown) { throw "Expected no exception, but got: $($thrown.Exception.Message)" }
                return
            }
            if ($null -eq $thrown) { throw "Expected an exception$(if ($ExpectedMessage) { " like '$ExpectedMessage'" }), but none was thrown." }
            if ($ExpectedMessage -and -not ($thrown.Exception.Message -like $ExpectedMessage)) {
                throw "Expected an exception like '$ExpectedMessage', but got: $($thrown.Exception.Message)"
            }
            return
        } else {
            throw 'Should: unsupported assertion'
        }
        if ($Not) { $ok = -not $ok }
        if (-not $ok) {
            $text = Format-ShimValue $actual
            if ($text.Length -gt 600) { $text = $text.Substring(0, 600) + '...' }
            throw "Expected the value $(if ($Not) { 'not ' })to $what, but got $text."
        }
    }
}

function Invoke-ShimTest($ShimTestNode, [string]$ShimTestPath) {
    # A test without cases runs once, with no case: an array holding one $null.
    $shimCases = New-Object object[] 1
    if ($ShimTestNode.Cases) { $shimCases = $ShimTestNode.Cases }
    foreach ($shimCase in $shimCases) {
        $shimName = $ShimTestNode.Name
        if ($null -ne $shimCase) { foreach ($shimKey in $shimCase.Keys) { $shimName = $shimName.Replace("<$shimKey>", [string]$shimCase[$shimKey]) } }
        $shimFull = "$ShimTestPath > $shimName"
        if ($ShimTestNode.Skip) { $script:ShimSkipped++; Write-Host "  [skip] $shimFull"; continue }
        try {
            & {
                param($ShimCaseValues, $ShimTestBody)
                if ($null -ne $ShimCaseValues) {
                    foreach ($ShimCaseKey in $ShimCaseValues.Keys) { Set-Variable -Name $ShimCaseKey -Value $ShimCaseValues[$ShimCaseKey] }
                }
                . $ShimTestBody
            } $shimCase $ShimTestNode.Test
            $script:ShimPassed++
            Write-Host "  [pass] $shimFull"
        } catch {
            $message = $_.Exception.Message
            if ($message.StartsWith('SHIM-SKIP: ')) {
                $script:ShimSkipped++
                Write-Host "  [skip] $shimFull ($($message.Substring(11)))"
            } else {
                $script:ShimFailed++
                $script:ShimFailures.Add("$shimFull`n      $message`n      $($_.ScriptStackTrace -split "`n" | Select-Object -First 3)")
                Write-Host "  [FAIL] $shimFull`n      $message"
            }
        }
    }
}

function Invoke-ShimBlock($ShimBlockNode, [string]$ShimBlockPath) {
    $shimSetupError = $null
    try {
        foreach ($shimBefore in $ShimBlockNode.Before) { . $shimBefore }
    } catch {
        $shimSetupError = $_
    }
    foreach ($shimChild in $ShimBlockNode.Children) {
        $shimChildPath = if ($ShimBlockPath) { "$ShimBlockPath > $($shimChild.Name)" } else { $shimChild.Name }
        if ($null -ne $shimSetupError) {
            $script:ShimFailed++
            $script:ShimFailures.Add("$shimChildPath`n      BeforeAll failed: $($shimSetupError.Exception.Message)")
            Write-Host "  [FAIL] $shimChildPath (BeforeAll failed: $($shimSetupError.Exception.Message))"
            continue
        }
        if ($shimChild.Kind -eq 'it') { Invoke-ShimTest $shimChild $ShimBlockPath } else { Invoke-ShimBlock $shimChild $shimChildPath }
    }
    foreach ($shimAfter in $ShimBlockNode.After) {
        try { . $shimAfter } catch { Write-Host "  [warn] AfterAll of '$($ShimBlockNode.Name)' failed: $($_.Exception.Message)" }
    }
}

$shimFile = Join-Path $PSScriptRoot 'install-ps1.Tests.ps1'
$shimClock = [System.Diagnostics.Stopwatch]::StartNew()
Write-Host "Running $shimFile without Pester (PowerShell $($PSVersionTable.PSVersion), $([System.Runtime.InteropServices.RuntimeInformation]::OSDescription))"
. $shimFile
Invoke-ShimBlock $script:ShimRootBlock ''
$shimClock.Stop()
Write-Host ''
Write-Host ("install-ps1 tests: {0} passed, {1} failed, {2} skipped ({3:n1} s)" -f $script:ShimPassed, $script:ShimFailed, $script:ShimSkipped, $shimClock.Elapsed.TotalSeconds)
if ($script:ShimFailed -gt 0) {
    Write-Host ''
    Write-Host 'Failures:'
    foreach ($failure in $script:ShimFailures) { Write-Host "  $failure" }
    exit 1
}
exit 0
