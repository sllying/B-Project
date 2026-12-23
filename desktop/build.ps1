#requires -Version 5.1
[CmdletBinding(PositionalBinding = $false)]
param(
    [ValidateNotNullOrEmpty()]
    [ValidatePattern('\A[0-9a-fA-F]{40}\z')]
    [string]$SigningThumbprint
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$signBuild = $PSBoundParameters.ContainsKey('SigningThumbprint')
# PowerShell also puts session defaults in PSBoundParameters. Require a clean signing invocation.
if ($signBuild -and $PSDefaultParameterValues.Count) {
    throw '签名构建不接受会话默认参数，请在新的 powershell.exe -NoProfile 进程中显式指定指纹。'
}
$version = '0.1.0.0'
$client = 'BProject.Desktop.exe'
$worker = 'BProject.CsvWorker.exe'
$workerResource = 'BProject.CsvWorker.sha256'

# Never follow a redirected workspace, tool or output directory.
function Assert-LocalPath([string]$Path) {
    $root = [IO.Path]::GetPathRoot($Path)
    if ($root -notmatch '^[A-Za-z]:\\$' -or [IO.DriveInfo]::new($root).DriveType -ne 'Fixed') {
        throw "需要本地磁盘路径 $Path"
    }
    $part = $root
    foreach ($name in $Path.Substring($root.Length).Split('\')) {
        $part = [IO.Path]::Combine($part, $name)
        if ([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint) {
            throw "拒绝重解析点 $part"
        }
    }
}

function Get-Sources([string]$Folder, [string]$Extension) {
    $dir = Join-Path $PSScriptRoot $Folder
    if (![IO.Directory]::Exists($dir)) { return }
    Assert-LocalPath $dir
    [string[]]$paths = @(Get-ChildItem -LiteralPath $dir -File |
        Where-Object Extension -eq $Extension | Select-Object -ExpandProperty FullName)
    [Array]::Sort($paths, [StringComparer]::Ordinal)
    foreach ($path in $paths) {
        Assert-LocalPath $path
        $path
    }
}

function Get-WorkerDigest([string]$Path) {
    Assert-LocalPath $Path
    $image = [IO.File]::OpenRead($Path)
    try {
        if ($image.Length -eq 0 -or $image.Length -gt 16MB) { throw '工作进程文件大小不符合运行要求。' }
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            return [BitConverter]::ToString($sha256.ComputeHash($image)).Replace('-', '').ToLowerInvariant()
        } finally {
            $sha256.Dispose()
        }
    } finally {
        $image.Dispose()
    }
}

function Get-DesktopSigningCertificate([string]$Thumbprint) {
    $store = [Security.Cryptography.X509Certificates.X509Store]::new(
        'My', [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser)
    try {
        $store.Open([Security.Cryptography.X509Certificates.OpenFlags]'ReadOnly, OpenExistingOnly')
        # Count exact matches before checking eligibility. Never choose between candidates.
        $found = $store.Certificates.Find('FindByThumbprint', $Thumbprint, $false)
        if ($found.Count -ne 1 -or $found[0].Thumbprint -ine $Thumbprint) {
            throw '当前用户的 My 证书库中没有唯一匹配指定指纹的证书。'
        }
        $certificate = $found[0]
        $now = [DateTime]::Now
        $eku = $certificate.Extensions['2.5.29.37']
        if (!$certificate.HasPrivateKey -or $now -lt $certificate.NotBefore -or $now -ge $certificate.NotAfter -or
            $null -eq $eku -or $null -eq $eku.EnhancedKeyUsages['1.3.6.1.5.5.7.3.3']) {
            throw '指定证书须在有效期内，具备私钥并明确允许代码签名。'
        }
        return $certificate
    } finally {
        $store.Dispose()
    }
}

function Set-DesktopSignature([string]$Path, [Security.Cryptography.X509Certificates.X509Certificate2]$Certificate) {
    Assert-LocalPath $Path
    $result = Microsoft.PowerShell.Security\Set-AuthenticodeSignature -LiteralPath $Path `
        -Certificate $Certificate -HashAlgorithm SHA256 -IncludeChain NotRoot
    if ($result.Status -ne 'Valid' -or $result.SignerCertificate.Thumbprint -ine $Certificate.Thumbprint) {
        throw "代码签名失败 $Path"
    }
}

function Get-VerifiedImageDigest([string]$Path, [string]$Thumbprint) {
    Assert-LocalPath $Path
    # Keep the verified image read-locked until its full-file digest is pinned.
    $image = [IO.File]::OpenRead($Path)
    try {
        $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $Path
        if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
            $signature.SignerCertificate.Thumbprint -ine $Thumbprint) {
            throw "未能验证指定发布者的 Authenticode 签名 $Path"
        }
        if ([IO.Path]::GetFileName($Path) -ceq $worker) { return Get-WorkerDigest $Path }
        return (Microsoft.PowerShell.Utility\Get-FileHash -InputStream $image -Algorithm SHA256).Hash
    } finally {
        $image.Dispose()
    }
}

function Publish-DesktopPair([string]$Work, [string]$Bin, [string]$WorkerDigest, [string]$ClientDigest) {
    Assert-LocalPath $Work
    Assert-LocalPath $Bin
    $moves = @()
    foreach ($exe in @($worker, $client)) {
        if ([IO.File]::Exists("$Bin\$exe")) {
            $moves += @{ From = "$Bin\$exe"; To = "$Work\$exe.previous" }
        }
    }
    foreach ($exe in @($worker, $client)) {
        $moves += @{ From = "$Work\$exe"; To = "$Bin\$exe" }
    }

    # File.Move never overwrites a destination. Undo only completed moves, newest first.
    $undo = [Collections.Stack]::new()
    try {
        foreach ($move in $moves) {
            Assert-LocalPath $move.From
            Assert-LocalPath ([IO.Path]::GetDirectoryName($move.To))
            $move.Hash = (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $move.From -Algorithm SHA256).Hash
            [IO.File]::Move($move.From, $move.To)
            $undo.Push($move)
        }
        if ((Get-WorkerDigest "$Bin\$worker") -cne $WorkerDigest) {
            throw '输出的工作进程与客户端构建时的 SHA-256 不匹配，请勿分发。'
        }
        if ($ClientDigest) {
            Assert-LocalPath "$Bin\$client"
            if ((Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath "$Bin\$client" -Algorithm SHA256).Hash -cne $ClientDigest) {
                throw '输出的客户端与已验签的文件不匹配，请勿分发。'
            }
        }
    } catch {
        $failure = $_
        $pending = @()
        foreach ($move in $undo) {
            try {
                Assert-LocalPath $move.To
                Assert-LocalPath ([IO.Path]::GetDirectoryName($move.From))
                if ((Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $move.To -Algorithm SHA256).Hash -cne $move.Hash) {
                    throw '文件已变化，保留原位。'
                }
                [IO.File]::Move($move.To, $move.From)
            } catch {
                $pending += "$($move.To) -> $($move.From) ($($_.Exception.Message))"
            }
        }
        if ($pending.Count) {
            throw ("替换失败（$failure），自动回滚不完整，请勿分发。请解除占用，核对并保留冲突文件，" +
                "确认目标不存在后按以下顺序人工恢复：`n" + ($pending -join "`n"))
        }
        throw
    }
}

function Invoke-Compiler([string]$Tool, [string[]]$Options) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $Tool
    $start.WorkingDirectory = $work
    $start.UseShellExecute = $false
    # Arguments are fixed switches and filenames, without embedded quotes or trailing slashes.
    $start.Arguments = ($Options | ForEach-Object { '"' + $_ + '"' }) -join ' '
    # Do not inherit compiler switches, response paths or a developer shell's environment.
    $start.EnvironmentVariables.Clear()
    foreach ($key in $buildEnv.Keys) { $start.EnvironmentVariables[$key] = $buildEnv[$key] }
    $process = [Diagnostics.Process]::Start($start)
    try {
        $process.WaitForExit()
        if ($process.ExitCode -ne 0) { throw "$Tool 编译失败，退出码 $($process.ExitCode)" }
    } finally {
        $process.Dispose()
    }
}

if (![Environment]::Is64BitProcess -or [Environment]::OSVersion.Platform -ne 'Win32NT') {
    throw '请使用 64 位 Windows PowerShell。'
}
Assert-LocalPath $PSScriptRoot
$cs = @(Get-Sources 'src' '.cs')
$cpp = @(Get-Sources 'worker' '.cpp')
$missing = @()
if (!$cs.Count) { $missing += 'src/*.cs' }
if (!$cpp.Count) { $missing += 'worker/*.cpp' }
if ($missing.Count) { throw "缺少源码 $($missing -join '、')，未启动编译。" }

$windows = [Environment]::GetFolderPath('Windows')
$programs = [Environment]::GetFolderPath('ProgramFilesX86')
$fx = "$windows\Microsoft.NET\Framework64\v4.0.30319"
$vc = "$programs\Microsoft Visual Studio\2019\BuildTools\VC\Tools\MSVC\14.29.30133"
$tools = "$vc\bin\Hostx64\x64"
$kit = "$programs\Windows Kits\10"
$sdk = '10.0.19041.0'
$inc = "$kit\Include\$sdk"
$lib = "$kit\Lib\$sdk"
$csc = "$fx\csc.exe"
$cl = "$tools\cl.exe"
$link = "$tools\link.exe"
$rc = "$kit\bin\$sdk\x64\rc.exe"
$release = [Microsoft.Win32.Registry]::GetValue(
    'HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full', 'Release', 0)
if ($release -lt 528040) { throw '构建需要 .NET Framework 4.8 或更高版本。' }
$includes = @("$vc\include", "$inc\ucrt", "$inc\shared", "$inc\um", "$inc\winrt")
$libraries = @("$vc\lib\x64", "$lib\ucrt\x64", "$lib\um\x64")
$assemblies = @('mscorlib', 'System', 'System.Core', 'System.Drawing', 'System.Windows.Forms',
    'System.Net.Http', 'System.Runtime.Serialization', 'System.Security', 'System.Web',
    'System.Web.Extensions', 'System.Xml', 'System.Xml.Linq', 'Microsoft.CSharp')
$references = @($assemblies | ForEach-Object { "$fx\$_.dll" })
foreach ($path in (@($csc, $cl, $link, $rc) + $includes + $libraries + $references)) {
    if (!(Test-Path -LiteralPath $path)) { throw "缺少本机工具链文件或目录 $path" }
    Assert-LocalPath $path
}

$obj = "$PSScriptRoot\obj"
$bin = "$PSScriptRoot\bin"
foreach ($dir in @($obj, $bin)) {
    [void][IO.Directory]::CreateDirectory($dir)
    Assert-LocalPath $dir
}
$work = Join-Path $obj ([Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $work)
Assert-LocalPath $work
$buildEnv = @{
    SystemRoot = $windows
    WINDIR = $windows
    PATH = "$tools;$kit\bin\$sdk\x64;$windows\System32;$windows"
    INCLUDE = $includes -join ';'
    LIB = $libraries -join ';'
    TEMP = $work
    TMP = $work
}

foreach ($exe in @($client, $worker)) {
    $identity = [IO.Path]::GetFileNameWithoutExtension($exe)
    $manifest = @"
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity type="win32" name="$identity" version="$version" processorArchitecture="amd64"/>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security><requestedPrivileges>
      <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
    </requestedPrivileges></security>
  </trustInfo>
  <compatibility xmlns="urn:schemas-microsoft-com:compatibility.v1">
    <application><supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/></application>
  </compatibility>
</assembly>
"@
    [IO.File]::WriteAllText("$work\$exe.manifest", $manifest)
}

$tuple = $version.Replace('.', ',')
$resource = @"
1 24 "$worker.manifest"
LANGUAGE 4, 2
1 VERSIONINFO
FILEVERSION $tuple
PRODUCTVERSION $tuple
FILEOS 0x40004
FILETYPE 1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "080404B0"
    BEGIN
      VALUE "FileDescription", "B-Project CSV 结构检查进程\0"
      VALUE "FileVersion", "$version\0"
      VALUE "OriginalFilename", "$worker\0"
      VALUE "ProductName", "B-Project\0"
      VALUE "ProductVersion", "$version\0"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0804, 1200
  END
END
"@
[IO.File]::WriteAllText("$work\worker.rc", $resource, [Text.Encoding]::Unicode)
Invoke-Compiler $rc @('/nologo', '/x', '/fo', 'worker.res', 'worker.rc')
Invoke-Compiler $cl (@('/nologo', '/c', '/std:c++17', '/utf-8', '/MT', '/O2', '/EHsc',
    '/DUNICODE', '/D_UNICODE', '/D_WIN32_WINNT=0x0A00', '/GS', '/guard:cf') + $cpp)
$objects = @($cpp | ForEach-Object { Join-Path $work ([IO.Path]::GetFileNameWithoutExtension($_) + '.obj') })
Invoke-Compiler $link (@('/NOLOGO', '/MACHINE:X64', '/SUBSYSTEM:CONSOLE', '/INCREMENTAL:NO',
    '/DYNAMICBASE', '/HIGHENTROPYVA', '/NXCOMPAT', '/GUARD:CF', '/MANIFEST:NO', "/OUT:$worker",
    'worker.res', 'kernel32.lib', 'advapi32.lib', 'bcrypt.lib') + $objects)

$metadata = @"
using System.Reflection;
[assembly: AssemblyTitle("B-Project 本机 CSV 结构检查")]
[assembly: AssemblyProduct("B-Project")]
[assembly: AssemblyVersion("$version")]
[assembly: AssemblyFileVersion("$version")]
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.8")]
"@
[IO.File]::WriteAllText("$work\Version.cs", $metadata, [Text.Encoding]::UTF8)
$refs = @($references | ForEach-Object { "/reference:$_" })
$signer = $null
try {
    # SandboxPackage hashes every byte, including the Authenticode signature.
    if ($signBuild) {
        $signer = Get-DesktopSigningCertificate $SigningThumbprint
        Set-DesktopSignature "$work\$worker" $signer
        $workerDigest = Get-VerifiedImageDigest "$work\$worker" $SigningThumbprint
    } else {
        $workerDigest = Get-WorkerDigest "$work\$worker"
    }

    [IO.File]::WriteAllText("$work\$workerResource", $workerDigest, [Text.Encoding]::ASCII)
    Invoke-Compiler $csc (@('/noconfig', '/nostdlib+', '/nologo', '/langversion:5', '/codepage:65001',
        '/target:winexe', '/platform:x64', '/highentropyva+', '/debug-', '/optimize+',
        "/win32manifest:$client.manifest", "/resource:$workerResource,$workerResource",
        "/out:$client", 'Version.cs') + $refs + $cs)
    if ($signBuild) { Set-DesktopSignature "$work\$client" $signer }
} finally {
    if ($null -ne $signer) { $signer.Dispose() }
}

# Replace the pair only after both targets have been built and checked.
foreach ($exe in @($worker, $client)) {
    Assert-LocalPath "$work\$exe"
    if ([Diagnostics.FileVersionInfo]::GetVersionInfo("$work\$exe").FileVersion -ne $version) {
        throw "文件版本不匹配 $exe"
    }
}
$clientDigest = $null
if ($signBuild) {
    $clientDigest = Get-VerifiedImageDigest "$work\$client" $SigningThumbprint
    if ((Get-VerifiedImageDigest "$work\$worker" $SigningThumbprint) -cne $workerDigest) {
        throw '签名后的工作进程与嵌入客户端的 SHA-256 不匹配，请勿分发。'
    }
}
Publish-DesktopPair $work $bin $workerDigest $clientDigest
if ($signBuild) { Write-Output '已验证两份程序的 Authenticode 签名、指定证书指纹和文件摘要。' }
foreach ($exe in @($worker, $client)) {
    Write-Output "已构建 $bin\$exe  $version  x64"
}
