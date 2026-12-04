/**
 * B03, B04 & B08 (FEAS-01 Phase 1) Hardened Windows Named Pipe IPC Transport.
 *
 * Implements:
 *  - Windows Named Pipe server (`\\.\pipe\<name>`) using `node:net`.
 *  - Explicit Windows DACL enforcement restricting access strictly to the owner
 *    user SID, `NT AUTHORITY\SYSTEM`, and `BUILTIN\Administrators` (zero access
 *    for `Everyone`, `Users`, or sandbox groups), via Win32 `SetNamedSecurityInfo`.
 *  - Ed25519 signed `CommandEnvelope` verification + `guardCommand` epoch/lease/
 *    sequence replay fencing over framed NDJSON lines (`<= 64 KB`).
 *  - Bridge proxy posture: bridge contains ZERO trading strategy or risk logic;
 *    it executes only coordinator-authenticated, fenced operations.
 */

import net from "node:net";
import { execFileSync } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { fault } from "./errors.js";
import { parseCommandEnvelope } from "./envelope.js";
import { guardCommand, type GuardedCommand } from "./fence/guard.js";
import type { FenceStore } from "./fence/store.js";
import { DEFAULT_MAX_FRAME_BYTES, parseFrameChunk } from "./ipc-framing.js";
import type { CommandEnvelope, RuntimeTolerances } from "./protocol.js";

const MAX_PIPE_FRAME_BYTES = DEFAULT_MAX_FRAME_BYTES;
const PIPE_NAME_RE = /^ExnessAI-[A-Za-z0-9._-]{3,64}$/;
const CONNECTION_IDLE_TIMEOUT_MS = 30_000;
const MAX_FRAMES_PER_CONNECTION = 1_024;
const PIPE_CLIENT_TIMEOUT_MS = 15_000;

export interface PipeAclVerification {
  readonly pipePath: string;
  readonly sddlApplied: string;
  readonly sddlObserved: string;
  readonly ownerSid: string;
  readonly daclVerified: boolean;
  readonly ownerAccessGranted: boolean;
  readonly unprivilegedAccessDenied: boolean;
  readonly unprivilegedErrorCode: number;
}

export interface PipeBridgeDispatchResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly msgId?: string;
  readonly guarded?: {
    readonly serviceId: string;
    readonly operation: string;
    readonly commandSeq: number;
  };
}

/**
 * Resolve current Windows user SID + apply explicit least-privilege DACL on a live
 * Named Pipe handle using `SetSecurityInfo` / `SetNamedSecurityInfoW` over
 * `\\\\.\\pipe\\<name>` (grants `GA` to SY/BA and `GRGW` strictly to the current user SID).
 */
export function enforceAndVerifyWindowsPipeDacl(pipeName: string): PipeAclVerification {
  if (!PIPE_NAME_RE.test(pipeName)) {
    throw fault("IDENTITY_INVALID", `invalid named pipe identifier: ${pipeName}`);
  }
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  if (process.platform !== "win32") {
    throw fault("IDENTITY_INVALID", "Windows Named Pipe DACLs require win32 host");
  }

  const psScript = `
$ErrorActionPreference = 'Stop'
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$sddl = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;$userSid)"
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class Win32PipeSec {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
    string StringSecurityDescriptor, uint StringSDRevision, out IntPtr SecurityDescriptor, out uint SecurityDescriptorSize);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool GetSecurityDescriptorDacl(
    IntPtr pSecurityDescriptor, out bool lpbDaclPresent, out IntPtr pDacl, out bool lpbDaclDefaulted);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern uint SetSecurityInfo(
    IntPtr handle, int ObjectType, uint SecurityInfo,
    IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern uint GetSecurityInfo(
    IntPtr handle, int ObjectType, uint SecurityInfo,
    out IntPtr psidOwner, out IntPtr psidGroup, out IntPtr pDacl, out IntPtr pSacl, out IntPtr ppSecurityDescriptor);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(
    IntPtr SecurityDescriptor, uint RequestedStringSDRevision, uint SecurityInformation,
    out IntPtr StringSecurityDescriptor, out uint StringSecurityDescriptorLen);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool DuplicateToken(IntPtr ExistingTokenHandle, int ImpersonationLevel, out IntPtr DuplicateTokenHandle);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool CreateRestrictedToken(
    IntPtr ExistingTokenHandle, uint Flags, uint DisableSidCount, IntPtr SidsToDisable,
    uint DeletePrivilegeCount, IntPtr PrivilegesToDelete, uint RestrictedSidCount, IntPtr SidsToRestrict,
    out IntPtr NewTokenHandle);
  [StructLayout(LayoutKind.Sequential)]
  public struct SID_AND_ATTRIBUTES {
    public IntPtr Sid;
    public uint Attributes;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct GENERIC_MAPPING {
    public uint GenericRead;
    public uint GenericWrite;
    public uint GenericExecute;
    public uint GenericAll;
  }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool AccessCheck(
    IntPtr pSecurityDescriptor, IntPtr ClientToken, uint DesiredAccess, ref GENERIC_MAPPING GenericMapping,
    IntPtr PrivilegeSet, ref uint PrivilegeSetLength, out uint GrantedAccess, out bool AccessStatus);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr LocalFree(IntPtr hMem);
}
"@
# WRITE_DAC (0x00040000) | READ_CONTROL (0x00020000) = 0x00060000
$hPipe = [Win32PipeSec]::CreateFileW("${pipePath}", [uint32]0x00060000, [uint32]3, [IntPtr]::Zero, [uint32]3, [uint32]0, [IntPtr]::Zero)
if ($hPipe -eq [IntPtr](-1)) {
  throw "CreateFileW pipe security handle failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
}
$sdPtr = [IntPtr]::Zero
[uint32]$sdSize = 0
$outSd = [IntPtr]::Zero
$strPtr = [IntPtr]::Zero
$hProcTok = [IntPtr]::Zero
$hImpOwner = [IntPtr]::Zero
$hRestricted = [IntPtr]::Zero
$hImpRestricted = [IntPtr]::Zero
$ownerSidPtr = [IntPtr]::Zero
$worldSidPtr = [IntPtr]::Zero
$disableArr = [IntPtr]::Zero
$restrictArr = [IntPtr]::Zero
$privBuf = [IntPtr]::Zero
try {
  if (-not [Win32PipeSec]::ConvertStringSecurityDescriptorToSecurityDescriptorW($sddl, 1, [ref]$sdPtr, [ref]$sdSize)) {
    throw "ConvertSD failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  $present = $false; $defaulted = $false; $daclPtr = [IntPtr]::Zero
  if (-not [Win32PipeSec]::GetSecurityDescriptorDacl($sdPtr, [ref]$present, [ref]$daclPtr, [ref]$defaulted) -or -not $present) {
    throw "GetSecurityDescriptorDacl failed"
  }
  # SE_KERNEL_OBJECT = 6, DACL_SECURITY_INFORMATION (4) | PROTECTED_DACL_SECURITY_INFORMATION (0x80000000)
  $rc = [Win32PipeSec]::SetSecurityInfo($hPipe, 6, [uint32]2147483652, [IntPtr]::Zero, [IntPtr]::Zero, $daclPtr, [IntPtr]::Zero)
  if ($rc -ne 0) { throw "SetSecurityInfo failed: $rc" }

  # OWNER_SECURITY_INFORMATION (1) | GROUP_SECURITY_INFORMATION (2) | DACL_SECURITY_INFORMATION (4) = 7
  $o = [IntPtr]::Zero; $g = [IntPtr]::Zero; $d2 = [IntPtr]::Zero; $s = [IntPtr]::Zero
  $rc2 = [Win32PipeSec]::GetSecurityInfo($hPipe, 6, [uint32]7, [ref]$o, [ref]$g, [ref]$d2, [ref]$s, [ref]$outSd)
  if ($rc2 -ne 0) { throw "GetSecurityInfo failed: $rc2" }
  [uint32]$strLen = 0
  if (-not [Win32PipeSec]::ConvertSecurityDescriptorToStringSecurityDescriptorW($outSd, 1, [uint32]4, [ref]$strPtr, [ref]$strLen)) {
    throw "ConvertSDToString failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  $actualSddl = [Runtime.InteropServices.Marshal]::PtrToStringUni($strPtr)

  # Positive + negative AccessCheck verification against actual kernel SecurityDescriptor ($outSd)
  if (-not [Win32PipeSec]::OpenProcessToken([Win32PipeSec]::GetCurrentProcess(), [uint32]0x000F01FF, [ref]$hProcTok)) {
    throw "OpenProcessToken failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [Win32PipeSec]::DuplicateToken($hProcTok, 2, [ref]$hImpOwner)) {
    throw "DuplicateToken owner failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [Win32PipeSec]::ConvertStringSidToSidW($userSid, [ref]$ownerSidPtr)) {
    throw "ConvertStringSidToSidW owner failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [Win32PipeSec]::ConvertStringSidToSidW("S-1-1-0", [ref]$worldSidPtr)) {
    throw "ConvertStringSidToSidW Everyone failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  $saSz = [Runtime.InteropServices.Marshal]::SizeOf([type][Win32PipeSec+SID_AND_ATTRIBUTES])
  $disableArr = [Runtime.InteropServices.Marshal]::AllocHGlobal($saSz)
  $saDisable = New-Object Win32PipeSec+SID_AND_ATTRIBUTES
  $saDisable.Sid = $ownerSidPtr; $saDisable.Attributes = 0
  [Runtime.InteropServices.Marshal]::StructureToPtr($saDisable, $disableArr, $false)

  $restrictArr = [Runtime.InteropServices.Marshal]::AllocHGlobal($saSz)
  $saRestrict = New-Object Win32PipeSec+SID_AND_ATTRIBUTES
  $saRestrict.Sid = $worldSidPtr; $saRestrict.Attributes = 0
  [Runtime.InteropServices.Marshal]::StructureToPtr($saRestrict, $restrictArr, $false)

  if (-not [Win32PipeSec]::CreateRestrictedToken($hProcTok, [uint32]1, [uint32]1, $disableArr, [uint32]0, [IntPtr]::Zero, [uint32]1, $restrictArr, [ref]$hRestricted)) {
    throw "CreateRestrictedToken Everyone failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [Win32PipeSec]::DuplicateToken($hRestricted, 2, [ref]$hImpRestricted)) {
    throw "DuplicateToken restricted failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }

  $gm = New-Object Win32PipeSec+GENERIC_MAPPING
  $gm.GenericRead = [uint32]0x00120089; $gm.GenericWrite = [uint32]0x00120116
  $gm.GenericExecute = [uint32]0x001200A0; $gm.GenericAll = [uint32]0x001F01FF
  $privBuf = [Runtime.InteropServices.Marshal]::AllocHGlobal(256)
  [uint32]$privLen1 = 256; [uint32]$granted1 = 0; $allow1 = $false
  $ok1 = [Win32PipeSec]::AccessCheck($outSd, $hImpOwner, [uint32]0x0012019F, [ref]$gm, $privBuf, [ref]$privLen1, [ref]$granted1, [ref]$allow1)
  $ownerOk = ($ok1 -and $allow1)

  [uint32]$privLen2 = 256; [uint32]$granted2 = 0; $allow2 = $false
  $ok2 = [Win32PipeSec]::AccessCheck($outSd, $hImpRestricted, [uint32]0x0012019F, [ref]$gm, $privBuf, [ref]$privLen2, [ref]$granted2, [ref]$allow2)
  $err2 = if (-not $ok2 -or -not $allow2) { [Runtime.InteropServices.Marshal]::GetLastWin32Error() } else { 0 }
  $unprivDenied = (-not $allow2)

  @{
    pipePath = "${pipePath}"
    sddlApplied = $sddl
    sddlObserved = $actualSddl
    ownerSid = $userSid
    daclVerified = ($actualSddl.StartsWith("D:P") -and $actualSddl.Contains($userSid) -and $ownerOk -and $unprivDenied)
    ownerAccessGranted = $ownerOk
    unprivilegedAccessDenied = $unprivDenied
    unprivilegedErrorCode = [int]$err2
  } | ConvertTo-Json -Compress
} finally {
  if ($privBuf -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($privBuf) }
  if ($restrictArr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($restrictArr) }
  if ($disableArr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($disableArr) }
  if ($worldSidPtr -ne [IntPtr]::Zero) { [void][Win32PipeSec]::LocalFree($worldSidPtr) }
  if ($ownerSidPtr -ne [IntPtr]::Zero) { [void][Win32PipeSec]::LocalFree($ownerSidPtr) }
  if ($hImpRestricted -ne [IntPtr]::Zero) { [void][Win32PipeSec]::CloseHandle($hImpRestricted) }
  if ($hRestricted -ne [IntPtr]::Zero) { [void][Win32PipeSec]::CloseHandle($hRestricted) }
  if ($hImpOwner -ne [IntPtr]::Zero) { [void][Win32PipeSec]::CloseHandle($hImpOwner) }
  if ($hProcTok -ne [IntPtr]::Zero) { [void][Win32PipeSec]::CloseHandle($hProcTok) }
  if ($strPtr -ne [IntPtr]::Zero) { [void][Win32PipeSec]::LocalFree($strPtr) }
  if ($outSd -ne [IntPtr]::Zero) { [void][Win32PipeSec]::LocalFree($outSd) }
  if ($sdPtr -ne [IntPtr]::Zero) { [void][Win32PipeSec]::LocalFree($sdPtr) }
  if ($hPipe -ne [IntPtr](-1)) { [void][Win32PipeSec]::CloseHandle($hPipe) }
}
`;

  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 15_000 },
  ).trim();
  const parsed = JSON.parse(out) as PipeAclVerification;
  if (
    !parsed.daclVerified ||
    !parsed.ownerAccessGranted ||
    !parsed.unprivilegedAccessDenied ||
    !parsed.sddlObserved.startsWith("D:P") ||
    !parsed.sddlObserved.includes(parsed.ownerSid)
  ) {
    throw fault("IDENTITY_MISMATCH", "Named Pipe DACL verification failed");
  }
  return Object.freeze(parsed);
}

export interface RestrictedPipeConnectionProbe {
  readonly pipePath: string;
  readonly attempted: boolean;
  readonly restrictedConnectDenied: boolean;
  readonly restrictedConnectError: number;
}

/**
 * Performs an actual live Win32 `CreateFileW` connection attempt against `\\\\.\\pipe\\<name>`
 * while impersonating a restricted `Everyone` token (`ImpersonateLoggedOnUser` with owner SID
 * disabled and only `S-1-1-0` restricted), proving real kernel `npfs.sys` connection denial
 * (`ERROR_ACCESS_DENIED = 5`) separately from static SDDL inspection and `AccessCheck()`.
 */
export function attemptRestrictedPipeConnection(pipeName: string): RestrictedPipeConnectionProbe {
  if (!PIPE_NAME_RE.test(pipeName)) {
    throw fault("IDENTITY_INVALID", `invalid named pipe identifier: ${pipeName}`);
  }
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  if (process.platform !== "win32") {
    throw fault("IDENTITY_INVALID", "Windows Named Pipe probe requires win32 host");
  }
  const psScript = `
$ErrorActionPreference = 'Stop'
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinPipeConnProbe {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFileW(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr p, uint acc, out IntPtr t);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool DuplicateToken(IntPtr t, int lvl, out IntPtr dt);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool ConvertStringSidToSidW(string s, out IntPtr sid);
  [StructLayout(LayoutKind.Sequential)] public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool CreateRestrictedToken(
    IntPtr e, uint fl, uint c1, IntPtr s1, uint c2, IntPtr p2, uint c3, IntPtr s3, out IntPtr nt);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool ImpersonateLoggedOnUser(IntPtr tok);
  [DllImport("advapi32.dll", SetLastError = true)] public static extern bool RevertToSelf();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr LocalFree(IntPtr h);
}
"@
$hProc = [IntPtr]::Zero; $hRestricted = [IntPtr]::Zero; $hImp = [IntPtr]::Zero
$uSid = [IntPtr]::Zero; $wSid = [IntPtr]::Zero; $da = [IntPtr]::Zero; $ra = [IntPtr]::Zero
$hConn = [IntPtr](-1)
try {
  if (-not [WinPipeConnProbe]::OpenProcessToken([WinPipeConnProbe]::GetCurrentProcess(), [uint32]0x000F01FF, [ref]$hProc)) {
    throw "OpenProcessToken failed"
  }
  if (-not [WinPipeConnProbe]::ConvertStringSidToSidW($userSid, [ref]$uSid)) { throw "owner SID failed" }
  if (-not [WinPipeConnProbe]::ConvertStringSidToSidW("S-1-1-0", [ref]$wSid)) { throw "world SID failed" }
  $saSz = [Runtime.InteropServices.Marshal]::SizeOf([type][WinPipeConnProbe+SID_AND_ATTRIBUTES])
  $da = [Runtime.InteropServices.Marshal]::AllocHGlobal($saSz)
  $ra = [Runtime.InteropServices.Marshal]::AllocHGlobal($saSz)
  $s1 = New-Object WinPipeConnProbe+SID_AND_ATTRIBUTES; $s1.Sid = $uSid; $s1.Attributes = 0
  [Runtime.InteropServices.Marshal]::StructureToPtr($s1, $da, $false)
  $s2 = New-Object WinPipeConnProbe+SID_AND_ATTRIBUTES; $s2.Sid = $wSid; $s2.Attributes = 0
  [Runtime.InteropServices.Marshal]::StructureToPtr($s2, $ra, $false)
  if (-not [WinPipeConnProbe]::CreateRestrictedToken($hProc, [uint32]1, [uint32]1, $da, [uint32]0, [IntPtr]::Zero, [uint32]1, $ra, [ref]$hRestricted)) {
    throw "CreateRestrictedToken failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [WinPipeConnProbe]::DuplicateToken($hRestricted, 2, [ref]$hImp)) {
    throw "DuplicateToken failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  if (-not [WinPipeConnProbe]::ImpersonateLoggedOnUser($hImp)) {
    throw "ImpersonateLoggedOnUser failed: $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  }
  try {
    # GENERIC_READ | GENERIC_WRITE = 3221225472 (0xC0000000)
    $hConn = [WinPipeConnProbe]::CreateFileW("${pipePath}", [uint32]3221225472, [uint32]0, [IntPtr]::Zero, [uint32]3, [uint32]0, [IntPtr]::Zero)
    $connErr = if ($hConn -eq [IntPtr](-1)) { [Runtime.InteropServices.Marshal]::GetLastWin32Error() } else { 0 }
  } finally {
    [void][WinPipeConnProbe]::RevertToSelf()
  }
  $denied = ($hConn -eq [IntPtr](-1) -and $connErr -eq 5)
  @{
    pipePath = "${pipePath}"
    attempted = $true
    restrictedConnectDenied = $denied
    restrictedConnectError = [int]$connErr
  } | ConvertTo-Json -Compress
} finally {
  if ($hConn -ne [IntPtr](-1)) { [void][WinPipeConnProbe]::CloseHandle($hConn) }
  if ($da -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($da) }
  if ($ra -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::FreeHGlobal($ra) }
  if ($wSid -ne [IntPtr]::Zero) { [void][WinPipeConnProbe]::LocalFree($wSid) }
  if ($uSid -ne [IntPtr]::Zero) { [void][WinPipeConnProbe]::LocalFree($uSid) }
  if ($hImp -ne [IntPtr]::Zero) { [void][WinPipeConnProbe]::CloseHandle($hImp) }
  if ($hRestricted -ne [IntPtr]::Zero) { [void][WinPipeConnProbe]::CloseHandle($hRestricted) }
  if ($hProc -ne [IntPtr]::Zero) { [void][WinPipeConnProbe]::CloseHandle($hProc) }
}
`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
    { encoding: "utf8", timeout: 15_000 },
  ).trim();
  return Object.freeze(JSON.parse(out) as RestrictedPipeConnectionProbe);
}

export interface HardenedPipeServerOptions {
  readonly pipeName: string;
  readonly store: FenceStore;
  readonly publicKey: KeyObject;
  readonly tolerances: RuntimeTolerances;
  readonly nowUtcProvider: () => number;
  readonly onGuardedCommand: (guarded: GuardedCommand, envelope: CommandEnvelope) => Promise<void> | void;
}

interface PipeConnectionState {
  pending: Buffer;
  frameCount: number;
  failed: boolean;
}

export class HardenedNamedPipeBridgeServer {
  private server: net.Server | null = null;
  private acl: PipeAclVerification | null = null;
  private readonly connections = new Set<net.Socket>();
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(private readonly options: HardenedPipeServerOptions) {
    if (!PIPE_NAME_RE.test(options.pipeName)) {
      throw fault("IDENTITY_INVALID", `invalid named pipe name: ${options.pipeName}`);
    }
  }

  get pipePath(): string {
    return `\\\\.\\pipe\\${this.options.pipeName}`;
  }

  get aclVerification(): PipeAclVerification | null {
    return this.acl;
  }

  async start(): Promise<PipeAclVerification> {
    if (this.stopPromise !== null) await this.stopPromise;
    if (this.server !== null) {
      if (this.acl !== null) return this.acl;
      throw fault("IDENTITY_INVALID", "named pipe server is already starting");
    }

    this.stopping = false;
    const server = net.createServer((socket) => {
      this.acceptConnection(socket);
    });
    this.server = server;
    // A later listener error must not become an unhandled 'error' event. Tear
    // down active peers and let the explicit start/stop path own the state.
    server.on("error", () => {
      for (const socket of this.connections) {
        this.destroySocket(socket);
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        function onListening(): void {
          server.off("error", onError);
          resolve();
        }
        function onError(error: Error): void {
          server.off("listening", onListening);
          reject(error);
        }
        server.once("listening", onListening);
        server.once("error", onError);
        server.listen(this.pipePath);
      });

      this.acl = enforceAndVerifyWindowsPipeDacl(this.options.pipeName);
      return this.acl;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /**
   * Bound one connection's lifetime and decode every complete frame exactly
   * once. Frames from one connection are processed strictly in wire order.
   */
  private acceptConnection(socket: net.Socket): void {
    if (this.stopping) {
      socket.destroy();
      return;
    }

    this.connections.add(socket);
    const state: PipeConnectionState = {
      pending: Buffer.alloc(0),
      frameCount: 0,
      failed: false,
    };
    let chain: Promise<void> = Promise.resolve();

    socket.setTimeout(CONNECTION_IDLE_TIMEOUT_MS);
    socket.on("timeout", () => {
      socket.destroy();
    });
    socket.on("error", () => {
      socket.destroy();
    });
    socket.on("close", () => {
      this.connections.delete(socket);
    });
    socket.on("data", (chunk: Buffer) => {
      chain = chain
        .then(() => this.consumeChunk(socket, chunk, state))
        .catch(() => {
          this.destroySocket(socket);
        });
    });
  }

  private async consumeChunk(
    socket: net.Socket,
    chunk: Buffer,
    state: PipeConnectionState,
  ): Promise<void> {
    if (this.stopping || state.failed || socket.destroyed) return;

    const outcome = parseFrameChunk(state.pending, chunk);
    state.pending = outcome.remainder;

    for (const frame of outcome.frames) {
      if (this.stopping || state.failed || socket.destroyed) return;
      state.frameCount += 1;
      if (state.frameCount > MAX_FRAMES_PER_CONNECTION) {
        state.failed = true;
        this.replyAndEnd(socket, { ok: false, code: "FRAME_LIMIT_EXCEEDED" });
        return;
      }
      await this.processFrame(socket, frame);
    }

    if (!outcome.ok) {
      state.failed = true;
      this.replyAndEnd(socket, { ok: false, code: outcome.code });
    }
  }

  private async processFrame(socket: net.Socket, frame: unknown): Promise<void> {
    if (this.stopping || socket.destroyed) return;

    let reply: PipeBridgeDispatchResult;
    try {
      const envelope = parseCommandEnvelope(frame);
      const guarded = guardCommand(this.options.store, {
        envelope,
        publicKey: this.options.publicKey,
        nowUtc: this.options.nowUtcProvider(),
        tolerances: this.options.tolerances,
      });
      await this.options.onGuardedCommand(guarded, envelope);
      reply = {
        ok: true,
        msgId: envelope.msgId,
        guarded: {
          serviceId: guarded.lease.serviceId,
          operation: envelope.operation,
          commandSeq: envelope.commandSeq,
        },
      };
    } catch (err) {
      const code = (err as { code?: string })?.code ?? "ENVELOPE_SHAPE_INVALID";
      reply = { ok: false, code };
    }

    if (this.stopping || socket.destroyed) return;
    this.writeReply(socket, reply);
  }

  private writeReply(socket: net.Socket, reply: PipeBridgeDispatchResult): void {
    try {
      if (!socket.destroyed && socket.writable) {
        socket.write(JSON.stringify(reply) + "\n");
      }
    } catch {
      socket.destroy();
    }
  }

  /**
   * Best effort final reply, then bounded teardown. A peer that never drains the
   * response socket cannot keep the connection alive indefinitely.
   */
  private replyAndEnd(socket: net.Socket, reply: PipeBridgeDispatchResult): void {
    try {
      if (!socket.destroyed && socket.writable) {
        socket.end(JSON.stringify(reply) + "\n");
      }
    } catch {
      // Fall through to the bounded destroy below.
    }
    const timer = setTimeout(() => {
      socket.destroy();
    }, 250);
    timer.unref?.();
    socket.once("close", () => clearTimeout(timer));
  }

  private destroySocket(socket: net.Socket): void {
    try {
      socket.destroy();
    } catch {
      // Already torn down.
    }
  }

  /** Close the listener and destroy active sockets. Safe to call repeatedly. */
  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise;

    this.stopping = true;
    for (const socket of this.connections) {
      this.destroySocket(socket);
    }
    this.connections.clear();

    const server = this.server;
    this.server = null;
    if (server === null) {
      this.acl = null;
      return;
    }

    let resolveStop: (() => void) | null = null;
    const stopPromise = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });
    this.stopPromise = stopPromise;

    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      if (timer !== null) clearTimeout(timer);
      this.acl = null;
      this.stopPromise = null;
      resolveStop?.();
    };
    timer = setTimeout(finish, 5_000);
    timer.unref?.();
    try {
      server.close(() => finish());
    } catch {
      finish();
    }
    return stopPromise;
  }
}

export async function sendPipeEnvelope(
  pipeName: string,
  payload: unknown,
): Promise<PipeBridgeDispatchResult> {
  if (!PIPE_NAME_RE.test(pipeName)) {
    throw fault("IDENTITY_INVALID", `invalid named pipe name: ${pipeName}`);
  }
  const pipePath = `\\\\.\\pipe\\${pipeName}`;
  const wire = JSON.stringify(payload) + "\n";
  if (Buffer.byteLength(wire, "utf8") > MAX_PIPE_FRAME_BYTES) {
    throw fault("ENVELOPE_SHAPE_INVALID", "payload exceeds pipe frame ceiling");
  }
  return new Promise<PipeBridgeDispatchResult>((resolve, reject) => {
    let settled = false;
    let acc = Buffer.alloc(0);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const client = net.createConnection(pipePath, () => {
      client.write(wire);
    });

    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      client.destroy();
      action();
    };

    timer = setTimeout(() => {
      finish(() => reject(fault("EXPIRED", "named pipe response timed out")));
    }, PIPE_CLIENT_TIMEOUT_MS);
    timer.unref?.();

    client.on("data", (chunk: Buffer) => {
      acc = Buffer.concat([acc, chunk]);
      if (acc.byteLength > MAX_PIPE_FRAME_BYTES) {
        finish(() => reject(fault("ENVELOPE_SHAPE_INVALID", "pipe response exceeds frame ceiling")));
        return;
      }
      const newline = acc.indexOf(0x0a);
      if (newline === -1) return;
      const line = acc.subarray(0, newline);
      finish(() => {
        try {
          resolve(JSON.parse(line.toString("utf8")) as PipeBridgeDispatchResult);
        } catch (err) {
          reject(err);
        }
      });
    });
    client.on("error", (err) => {
      finish(() => reject(err));
    });
    client.on("close", () => {
      if (!settled) {
        finish(() => reject(fault("EXPIRED", "named pipe closed before a response was received")));
      }
    });
  });
}
