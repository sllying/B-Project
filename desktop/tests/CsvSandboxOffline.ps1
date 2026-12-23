#requires -Version 5.1
# Run with Windows PowerShell. No application, worker or complete build is run.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# Import only the build helpers, leaving all top-level build statements inert.
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile("$root\build.ps1", [ref]$null, [ref]$errors)
if ($errors.Count) { throw $errors[0] }
foreach ($node in $ast.EndBlock.Statements) {
    if ($node -is [Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -in 'Assert-LocalPath', 'Get-WorkerDigest', 'Publish-DesktopPair') {
        . ([scriptblock]::Create($node.Extent.Text))
    }
}

Assert-LocalPath $root
[void][IO.Directory]::CreateDirectory("$root\obj")
Assert-LocalPath "$root\obj"
$suite = "$root\obj\csv-offline-$([Guid]::NewGuid().ToString('N'))"
[void](New-Item -ItemType Directory -Path $suite)
Assert-LocalPath $suite

# Compile only the sandbox partial class. Call Parse directly without inspecting a file.
$fx = "$([Environment]::GetFolderPath('Windows'))\Microsoft.NET\Framework64\v4.0.30319"
Assert-LocalPath "$fx\csc.exe"
$sources = 'CsvSandbox', 'SandboxIdentity', 'SandboxNative', 'SandboxPackage', 'SandboxProcess' |
    ForEach-Object { "$root\src\$_.cs" }
foreach ($source in $sources) { Assert-LocalPath $source }
$saveTemp, $saveTmp = $env:TEMP, $env:TMP
try {
    $env:TEMP = $env:TMP = $suite
    & "$fx\csc.exe" /nologo /noconfig /langversion:5 /codepage:65001 /target:library /platform:x64 `
        "/out:$suite\Sandbox.dll" "/reference:$fx\System.dll" "/reference:$fx\System.Core.dll" $sources
    if ($LASTEXITCODE) { throw 'Sandbox compilation failed' }
} finally {
    $env:TEMP, $env:TMP = $saveTemp, $saveTmp
}
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes("$suite\Sandbox.dll"))
$parse = $assembly.GetType('BProject.Desktop.CsvSandbox').GetMethod('Parse', [Reflection.BindingFlags]'NonPublic,Static')
$digest = 'a' * 64
$valid = [Text.Encoding]::ASCII.GetBytes("BP1 5 $digest 2 3`n")
$summary = $parse.Invoke($null, @($valid, 5L, $digest))
if (!$summary) { throw 'Rejected a valid 5/2/3 frame' }
$invalid = [Text.Encoding]::ASCII.GetBytes("BP1 1 $digest 2 1`n")
try {
    [void]$parse.Invoke($null, @($invalid, 1L, $digest))
    throw 'Accepted an impossible 1/2/1 frame'
} catch {
    if ($_.Exception.GetBaseException() -isnot [InvalidOperationException]) { throw }
}

$worker = 'BProject.CsvWorker.exe'
$client = 'BProject.Desktop.exe'
$bin = "$suite\bin"
$work = "$suite\work"
foreach ($dir in $bin, $work) {
    [void][IO.Directory]::CreateDirectory($dir)
    $tag = [IO.Path]::GetFileName($dir)
    foreach ($exe in $worker, $client) { [IO.File]::WriteAllText("$dir\$exe", "$tag-$exe") }
}
$expected = Get-WorkerDigest "$work\$worker"
function Assert-OriginalPair {
    foreach ($exe in $worker, $client) {
        if ([IO.File]::ReadAllText("$bin\$exe") -cne "bin-$exe" -or
            [IO.File]::ReadAllText("$work\$exe") -cne "work-$exe") { throw "Rollback lost $exe" }
    }
}

# Deny rename on the second backup, then on the second installation.
foreach ($dir in $bin, $work) {
    $lock = [IO.File]::OpenRead("$dir\$client")
    try {
        Publish-DesktopPair $work $bin $expected
        throw 'Published a locked pair'
    } catch {
        if ($_.Exception.GetBaseException() -isnot [IO.IOException]) { throw }
    } finally { $lock.Dispose() }
    Assert-OriginalPair
}
try {
    Publish-DesktopPair $work $bin (Get-WorkerDigest "$bin\$worker")
    throw 'Accepted a mismatched worker'
} catch {
    if ($_.Exception.Message -notmatch 'SHA-256') { throw }
}
Assert-OriginalPair
Publish-DesktopPair $work $bin $expected
foreach ($exe in $worker, $client) {
    if ([IO.File]::ReadAllText("$bin\$exe") -cne "work-$exe" -or
        [IO.File]::ReadAllText("$work\$exe.previous") -cne "bin-$exe") { throw "Pair mismatch for $exe" }
}

# Create a collision at the first worker rollback destination during final verification.
# Recovery must continue for the client and identify both pending worker moves.
$next = "$suite\next"
[void][IO.Directory]::CreateDirectory($next)
foreach ($exe in $worker, $client) { [IO.File]::WriteAllText("$next\$exe", "next-$exe") }
& {
    function Get-WorkerDigest([string]$Path) {
        [IO.File]::Open("$next\$worker", [IO.FileMode]::CreateNew).Dispose()
        throw 'Verification interrupted'
    }
    try {
        Publish-DesktopPair $next $bin $expected
        throw 'Ignored a rollback conflict'
    } catch {
        $message = $_.Exception.Message
        if (!$message.Contains("$bin\$worker -> $next\$worker") -or
            !$message.Contains("$next\$worker.previous -> $bin\$worker")) { throw }
    }
}
if ([IO.File]::ReadAllText("$next\$worker") -cne '' -or
    [IO.File]::ReadAllText("$bin\$worker") -cne "next-$worker" -or
    [IO.File]::ReadAllText("$next\$worker.previous") -cne "work-$worker" -or
    [IO.File]::ReadAllText("$bin\$client") -cne "work-$client") { throw 'Unsafe conflict recovery' }
Write-Output 'CSV frames, locked backup/install, digest rollback, publication and manual recovery passed.'
