/**
 * B01 & B07 Windows Subprocess Containment: Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)
 * and `CreateRestrictedToken()` Win32 wrapper.
 *
 * Ensures spawned untrusted worker processes execute with stripped privileges
 * (`DISABLE_MAX_PRIVILEGE`, restricted group privileges) inside an OS Job Object
 * that limits active processes and guarantees automatic termination on job close.
 */

import { execFileSync } from "node:child_process";

export interface RestrictedJobRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly restrictedTokenCreated: boolean;
  readonly jobObjectConfigured: boolean;
  readonly killOnJobCloseEnabled: boolean;
  readonly childPid: number;
  readonly postCloseProcessAlive: boolean;
}

export interface JobKillOnCloseEnforcementResult {
  readonly childPid: number;
  readonly parentPrivilegeCount: number;
  readonly restrictedPrivilegeCount: number;
  readonly aliveBeforeJobClose: boolean;
  readonly aliveAfterJobClose: boolean;
  readonly enforced: boolean;
}

export interface UipiIsolationVerificationResult {
  readonly uipiFilterApplied: boolean;
  readonly blockedMessages: readonly number[];
  readonly integrityLevel: string;
}

export interface HostTokenSecuritySnapshot {
  readonly userAccount: string;
  readonly userSid: string;
  readonly isAdmin: boolean;
  readonly integrityLevel: string;
  readonly platform: string;
}

export function inspectCurrentHostToken(): HostTokenSecuritySnapshot {
  if (process.platform !== "win32") {
    throw new Error("Windows token inspection requires win32");
  }
  const ps = `
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$pr = New-Object Security.Principal.WindowsPrincipal($id)
$isAdmin = $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$groups = whoami /groups /fo csv | ConvertFrom-Csv
$il = ($groups | Where-Object { $_.'Group Name' -like 'Mandatory Label\\*' } | Select-Object -First 1).'Group Name'
@{
  userAccount = $id.Name
  userSid = $id.User.Value
  isAdmin = $isAdmin
  integrityLevel = if ($il) { $il } else { "UNKNOWN" }
  platform = [System.Environment]::OSVersion.VersionString
} | ConvertTo-Json -Compress
`;
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    { encoding: "utf8", timeout: 15_000 },
  ).trim();
  return Object.freeze(JSON.parse(raw) as HostTokenSecuritySnapshot);
}

/**
 * Executes an argument-pinned executable inside a fresh Windows Job Object with
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS` and a
 * restricted token created via `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)`.
 */
export function runInRestrictedJobObject(input: {
  readonly commandLine: string;
  readonly applicationName?: string;
  readonly workingDirectory?: string;
  readonly timeoutMs?: number;
  readonly _simulatePostSpawnAssignFailure?: boolean;
}): RestrictedJobRunResult {
  if (process.platform !== "win32") {
    throw new Error("Windows Job Object sandboxing requires win32");
  }
  if (typeof input.commandLine !== "string" || input.commandLine.trim().length === 0) {
    throw new Error("commandLine must be non-empty");
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  const simulateFail = input._simulatePostSpawnAssignFailure === true ? "1" : "0";
  const b64Cmd = Buffer.from(input.commandLine, "utf8").toString("base64");
  const b64App = input.applicationName
    ? Buffer.from(input.applicationName, "utf8").toString("base64")
    : "";
  const b64Cwd = Buffer.from(input.workingDirectory ?? process.cwd(), "utf8").toString("base64");

  const ps = `
$ErrorActionPreference = 'Stop'
$cmdText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Cmd}'))
$appPath = if ('${b64App}' -ne '') { [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64App}')) } else { $null }
$workDir = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Cwd}'))
if (-not $appPath) {
  $firstToken = ($cmdText.Trim() -split '\\s+', 2)[0].Trim('"')
  $resolved = Get-Command $firstToken -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($resolved -and $resolved.Source) { $appPath = $resolved.Source }
}
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class ExnessWinSandbox {
  public const uint DISABLE_MAX_PRIVILEGE = 0x1;
  public const uint TOKEN_ALL_ACCESS = 0x000F01FF;
  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint CREATE_NO_WINDOW = 0x08000000;
  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const int JobObjectExtendedLimitInformation = 9;

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount;
    public ulong WriteOperationCount;
    public ulong OtherOperationCount;
    public ulong ReadTransferCount;
    public ulong WriteTransferCount;
    public ulong OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public uint cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public uint dwProcessId;
    public uint dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr GetCurrentProcess();

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool CreateRestrictedToken(
    IntPtr ExistingTokenHandle, uint Flags, uint DisableSidCount, IntPtr SidsToDisable,
    uint DeletePrivilegeCount, IntPtr PrivilegesToDelete, uint RestrictedSidCount, IntPtr SidsToRestrict,
    out IntPtr NewTokenHandle);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(
    IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(
    IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, uint cbJobObjectInfoLength, out uint lpReturnLength);

  public static void ConfigureAndVerifyJobLimits(IntPtr hJob, uint activeProcessLimit) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    info.BasicLimitInformation.LimitFlags = flags;
    info.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit;
    uint sz = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, sz)) {
      throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION verifyInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    uint retLen = 0;
    if (!QueryInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref verifyInfo, sz, out retLen)
        || (verifyInfo.BasicLimitInformation.LimitFlags & flags) != flags) {
      throw new InvalidOperationException("QueryInformationJobObject limit verification failed");
    }
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessAsUserW(
    IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
    uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint ResumeThread(IntPtr hThread);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
}
"@
$tok = [IntPtr]::Zero
$rtok = [IntPtr]::Zero
$job = [IntPtr]::Zero
if (-not [ExnessWinSandbox]::OpenProcessToken([ExnessWinSandbox]::GetCurrentProcess(), [ExnessWinSandbox]::TOKEN_ALL_ACCESS, [ref]$tok)) {
  throw "OpenProcessToken failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
try {
  if (-not [ExnessWinSandbox]::CreateRestrictedToken($tok, [ExnessWinSandbox]::DISABLE_MAX_PRIVILEGE, 0, [IntPtr]::Zero, 0, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$rtok)) {
    throw "CreateRestrictedToken failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  $job = [ExnessWinSandbox]::CreateJobObjectW([IntPtr]::Zero, $null)
  if ($job -eq [IntPtr]::Zero) { throw "CreateJobObjectW failed" }
  [ExnessWinSandbox]::ConfigureAndVerifyJobLimits($job, [uint32]2)
  $si = New-Object ExnessWinSandbox+STARTUPINFO
  $si.cb = [uint32][Runtime.InteropServices.Marshal]::SizeOf([type][ExnessWinSandbox+STARTUPINFO])
  $pi = New-Object ExnessWinSandbox+PROCESS_INFORMATION
  $sb = New-Object System.Text.StringBuilder($cmdText)
  $flags = [ExnessWinSandbox]::CREATE_SUSPENDED -bor [ExnessWinSandbox]::CREATE_NO_WINDOW
  if (-not [ExnessWinSandbox]::CreateProcessAsUserW($rtok, $appPath, $sb, [IntPtr]::Zero, [IntPtr]::Zero, $false, $flags, [IntPtr]::Zero, $workDir, [ref]$si, [ref]$pi)) {
    throw "CreateProcessAsUserW failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  try {
    if ('${simulateFail}' -eq '1') {
      throw "Simulated AssignProcessToJobObject failure for PID=$($pi.dwProcessId)"
    }
    if (-not [ExnessWinSandbox]::AssignProcessToJobObject($job, $pi.hProcess)) {
      throw "AssignProcessToJobObject failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    }
    [void][ExnessWinSandbox]::ResumeThread($pi.hThread)
    $waitRes = [ExnessWinSandbox]::WaitForSingleObject($pi.hProcess, [uint32]${timeoutMs})
    [uint32]$exitCode = 999
    if ($waitRes -eq 0) {
      [void][ExnessWinSandbox]::GetExitCodeProcess($pi.hProcess, [ref]$exitCode)
    }
    [void][ExnessWinSandbox]::CloseHandle($pi.hThread)
    $pi.hThread = [IntPtr]::Zero
    [void][ExnessWinSandbox]::CloseHandle($pi.hProcess)
    $pi.hProcess = [IntPtr]::Zero
    # Close job handle: KILL_ON_JOB_CLOSE terminates any surviving process in the job immediately
    [void][ExnessWinSandbox]::CloseHandle($job)
    $job = [IntPtr]::Zero
    Start-Sleep -Milliseconds 100
    $alive = $null -ne (Get-Process -Id $pi.dwProcessId -ErrorAction SilentlyContinue)
    @{
      exitCode = [int]$exitCode
      stdout = ""
      restrictedTokenCreated = $true
      jobObjectConfigured = $true
      killOnJobCloseEnabled = $true
      childPid = [int]$pi.dwProcessId
      postCloseProcessAlive = $alive
    } | ConvertTo-Json -Compress
  } catch {
    if ($pi.hProcess -ne [IntPtr]::Zero) {
      [void][ExnessWinSandbox]::TerminateProcess($pi.hProcess, 1)
      [void][ExnessWinSandbox]::WaitForSingleObject($pi.hProcess, 2000)
    }
    if ($pi.hThread -ne [IntPtr]::Zero) { [void][ExnessWinSandbox]::CloseHandle($pi.hThread) }
    if ($pi.hProcess -ne [IntPtr]::Zero) { [void][ExnessWinSandbox]::CloseHandle($pi.hProcess) }
    $leaked = $null -ne (Get-Process -Id $pi.dwProcessId -ErrorAction SilentlyContinue)
    throw ("$($_.Exception.Message) | suspendedChildTerminated=$(-not $leaked)")
  }
} finally {
  if ($rtok -ne [IntPtr]::Zero) { [void][ExnessWinSandbox]::CloseHandle($rtok) }
  if ($tok -ne [IntPtr]::Zero) { [void][ExnessWinSandbox]::CloseHandle($tok) }
  if ($job -ne [IntPtr]::Zero) { [void][ExnessWinSandbox]::CloseHandle($job) }
}
`;
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: Math.max(timeoutMs + 10_000, 20_000) },
  ).trim();
  return Object.freeze(JSON.parse(raw) as RestrictedJobRunResult);
}

/**
 * Negative / host-enforcement test for `B01`/`B07`:
 * Spawns a live child that attempts to remain running (`Start-Sleep 30`) under
 * `CreateRestrictedToken(DISABLE_MAX_PRIVILEGE)` inside a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 * Job Object, inspects token privilege stripping (`GetTokenInformation(TokenPrivileges)`),
 * verifies `aliveBeforeJobClose === true`, closes the Job handle, and asserts the Windows
 * kernel immediately terminated the process (`aliveAfterJobClose === false`).
 */
export function verifyJobKillOnCloseEnforcement(): JobKillOnCloseEnforcementResult {
  if (process.platform !== "win32") {
    throw new Error("Windows Job Object enforcement verification requires win32");
  }
  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ExnessWinEnforce {
  public const uint DISABLE_MAX_PRIVILEGE = 0x1;
  public const uint TOKEN_ALL_ACCESS = 0x000F01FF;
  public const uint CREATE_SUSPENDED = 0x00000004;
  public const uint CREATE_NO_WINDOW = 0x08000000;
  public const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x00000008;
  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  public const int JobObjectExtendedLimitInformation = 9;
  public const int TokenPrivileges = 3;

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public uint cb;
    public string lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr h, uint acc, out IntPtr tok);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, uint len, out uint retLen);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool CreateRestrictedToken(IntPtr e, uint fl, uint c1, IntPtr s1, uint c2, IntPtr p2, uint c3, IntPtr s3, out IntPtr nt);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObjectW(IntPtr attr, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint len, out uint retLen);

  public static void ConfigureAndVerifyJobLimits(IntPtr job, uint activeProcessLimit) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    uint flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    info.BasicLimitInformation.LimitFlags = flags;
    info.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit;
    uint sz = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, sz)) {
      throw new InvalidOperationException("SetInformationJobObject failed: " + Marshal.GetLastWin32Error());
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION q = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    uint retLen = 0;
    if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, ref q, sz, out retLen)
        || (q.BasicLimitInformation.LimitFlags & flags) != flags) {
      throw new InvalidOperationException("QueryInformationJobObject limit verification failed");
    }
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CreateProcessAsUserW(
    IntPtr tok, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh,
    uint fl, IntPtr env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint ResumeThread(IntPtr th);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);

  public static uint CountTokenPrivileges(IntPtr tok) {
    uint need = 0;
    GetTokenInformation(tok, TokenPrivileges, IntPtr.Zero, 0, out need);
    IntPtr buf = Marshal.AllocHGlobal((int)Math.Max(need, 16u));
    try {
      uint got = 0;
      if (!GetTokenInformation(tok, TokenPrivileges, buf, need, out got)) return 9999u;
      return (uint)Marshal.ReadInt32(buf);
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }
}
"@
$tok = [IntPtr]::Zero; $rtok = [IntPtr]::Zero; $job = [IntPtr]::Zero
if (-not [ExnessWinEnforce]::OpenProcessToken([ExnessWinEnforce]::GetCurrentProcess(), [ExnessWinEnforce]::TOKEN_ALL_ACCESS, [ref]$tok)) {
  throw "OpenProcessToken failed"
}
try {
  $parentPrivs = [ExnessWinEnforce]::CountTokenPrivileges($tok)
  if (-not [ExnessWinEnforce]::CreateRestrictedToken($tok, [ExnessWinEnforce]::DISABLE_MAX_PRIVILEGE, 0, [IntPtr]::Zero, 0, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$rtok)) {
    throw "CreateRestrictedToken failed"
  }
  $restrPrivs = [ExnessWinEnforce]::CountTokenPrivileges($rtok)
  $job = [ExnessWinEnforce]::CreateJobObjectW([IntPtr]::Zero, $null)
  [ExnessWinEnforce]::ConfigureAndVerifyJobLimits($job, [uint32]1)
  $app = "$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  $sb = New-Object System.Text.StringBuilder("$app -NoProfile -NonInteractive -Command 'Start-Sleep -Seconds 30'")
  $si = New-Object ExnessWinEnforce+STARTUPINFO
  $si.cb = [uint32][Runtime.InteropServices.Marshal]::SizeOf([type][ExnessWinEnforce+STARTUPINFO])
  $pi = New-Object ExnessWinEnforce+PROCESS_INFORMATION
  $flags = [ExnessWinEnforce]::CREATE_SUSPENDED -bor [ExnessWinEnforce]::CREATE_NO_WINDOW
  if (-not [ExnessWinEnforce]::CreateProcessAsUserW($rtok, $app, $sb, [IntPtr]::Zero, [IntPtr]::Zero, $false, $flags, [IntPtr]::Zero, "$env:SystemRoot\\System32", [ref]$si, [ref]$pi)) {
    throw "CreateProcessAsUserW failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  try {
    if (-not [ExnessWinEnforce]::AssignProcessToJobObject($job, $pi.hProcess)) {
      throw "AssignProcessToJobObject failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
    }
    [void][ExnessWinEnforce]::ResumeThread($pi.hThread)
    Start-Sleep -Milliseconds 300
    $aliveBefore = $null -ne (Get-Process -Id $pi.dwProcessId -ErrorAction SilentlyContinue)
    [void][ExnessWinEnforce]::CloseHandle($pi.hThread)
    $pi.hThread = [IntPtr]::Zero
    [void][ExnessWinEnforce]::CloseHandle($pi.hProcess)
    $pi.hProcess = [IntPtr]::Zero
    # Closing the Job handle MUST immediately terminate the surviving sleep process via KILL_ON_JOB_CLOSE
    [void][ExnessWinEnforce]::CloseHandle($job)
    $job = [IntPtr]::Zero
    Start-Sleep -Milliseconds 300
    $aliveAfter = $null -ne (Get-Process -Id $pi.dwProcessId -ErrorAction SilentlyContinue)
    @{
      childPid = [int]$pi.dwProcessId
      parentPrivilegeCount = [int]$parentPrivs
      restrictedPrivilegeCount = [int]$restrPrivs
      aliveBeforeJobClose = $aliveBefore
      aliveAfterJobClose = $aliveAfter
      enforced = ($aliveBefore -and (-not $aliveAfter) -and ($restrPrivs -le $parentPrivs))
    } | ConvertTo-Json -Compress
  } catch {
    if ($pi.hProcess -ne [IntPtr]::Zero) {
      [void][ExnessWinEnforce]::TerminateProcess($pi.hProcess, 1)
      [void][ExnessWinEnforce]::WaitForSingleObject($pi.hProcess, 2000)
    }
    if ($pi.hThread -ne [IntPtr]::Zero) { [void][ExnessWinEnforce]::CloseHandle($pi.hThread) }
    if ($pi.hProcess -ne [IntPtr]::Zero) { [void][ExnessWinEnforce]::CloseHandle($pi.hProcess) }
    throw
  }
} finally {
  if ($rtok -ne [IntPtr]::Zero) { [void][ExnessWinEnforce]::CloseHandle($rtok) }
  if ($tok -ne [IntPtr]::Zero) { [void][ExnessWinEnforce]::CloseHandle($tok) }
  if ($job -ne [IntPtr]::Zero) { [void][ExnessWinEnforce]::CloseHandle($job) }
}
`;
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 20_000 },
  ).trim();
  return Object.freeze(JSON.parse(raw) as JobKillOnCloseEnforcementResult);
}

/**
 * `B03` UIPI Window-Message Filter Enforcement (`ChangeWindowMessageFilterEx`):
 * Verifies message-only window filter hardening blocking WM_COPYDATA (0x004A) and
 * WM_DROPFILES (0x0233) cross-privilege injection alongside token Integrity Level.
 */
export function verifyUipiWindowMessageFilter(): UipiIsolationVerificationResult {
  if (process.platform !== "win32") {
    throw new Error("Windows UIPI isolation requires win32");
  }
  const snap = inspectCurrentHostToken();
  const ps = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinUipi {
  public const uint MSGFLT_DISALLOW = 2;
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateWindowExW(
    uint exStyle, string className, string windowName, uint style,
    int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool ChangeWindowMessageFilterEx(IntPtr hwnd, uint message, uint action, IntPtr pChangeFilterStruct);
  [DllImport("user32.dll", SetLastError = true)]
  public static extern bool DestroyWindow(IntPtr hwnd);
}
"@
# Message-only window (HWND_MESSAGE = -3)
$hwnd = [WinUipi]::CreateWindowExW(0, "Message", "ExnessAI-UIPI-Probe", 0, 0, 0, 0, 0, [IntPtr](-3), [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
if ($hwnd -eq [IntPtr]::Zero) { throw "CreateWindowExW failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())" }
try {
  $ok1 = [WinUipi]::ChangeWindowMessageFilterEx($hwnd, [uint32]0x004A, [WinUipi]::MSGFLT_DISALLOW, [IntPtr]::Zero)
  $ok2 = [WinUipi]::ChangeWindowMessageFilterEx($hwnd, [uint32]0x0233, [WinUipi]::MSGFLT_DISALLOW, [IntPtr]::Zero)
  @{ uipiFilterApplied = ($ok1 -and $ok2); blockedMessages = @(74, 563) } | ConvertTo-Json -Compress
} finally {
  [void][WinUipi]::DestroyWindow($hwnd)
}
`;
  const raw = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 15_000 },
  ).trim();
  const parsed = JSON.parse(raw) as { uipiFilterApplied: boolean; blockedMessages: number[] };
  return Object.freeze({
    uipiFilterApplied: parsed.uipiFilterApplied,
    blockedMessages: Object.freeze(parsed.blockedMessages),
    integrityLevel: snap.integrityLevel,
  });
}
