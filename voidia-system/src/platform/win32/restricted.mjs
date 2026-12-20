// MIT (c) 2026 DeepSeek. Adapted from @deepseek-ai/dsh-{win32-process,sandbox-windows-acl} 0.2.2-rc.1. See LICENSE.DeepSeek.
import ffi from 'koffi'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 8192;
var Win32Error = class extends Error {
  /** Win32 function whose checked result failed. */
  api;
  /** Exact GetLastError value or direct Win32 API error code. */
  win32Code;
  constructor(api, win32Code, detail) {
    super(`${api} failed (Win32 ${win32Code})${detail === void 0 ? "" : `: ${detail}`}`);
    this.name = "Win32Error";
    this.api = api;
    this.win32Code = win32Code;
  }
};
function isNullPtr(value) {
  return value === null || value === void 0 || value === 0n;
}
function allocPtrSlot() {
  const { PVOID } = ffiTypes();
  return ffi.alloc(PVOID, 1);
}
function allocUint32() {
  return ffi.alloc("uint32", 1);
}
function decodePtr(slot) {
  const value = ffi.decode(slot, ffiTypes().PVOID);
  return isNullPtr(value) ? null : value;
}
function decodeUint32(slot) {
  return ffi.decode(slot, "uint32");
}
let cachedContext;
function bindingContext() {
  if (cachedContext !== void 0) return cachedContext;
  const koffi = ffi;
  const kernel32 = koffi.load("kernel32.dll");
  const advapi32 = koffi.load("advapi32.dll");
  const bind = (lib, name, result, args) => lib.func("__stdcall", name, result, args);
  cachedContext = {
    kernel32,
    advapi32,
    bind
  };
  return cachedContext;
}
function errorText(api, win32Code) {
  const buffer = Buffer.alloc(1024);
  const length = api.formatMessageW(4608, null, win32Code, 0, buffer, buffer.length / 2, null);
  return length === 0 ? "" : buffer.subarray(0, length * 2).toString("utf16le").trim();
}
function throwLastError(api, name, detail) {
  const win32Code = api.getLastError();
  throw new Win32Error(name, win32Code, detail ?? errorText(api, win32Code));
}
function throwWin32(api, name, win32Code, detail) {
  throw new Win32Error(name, win32Code, detail ?? errorText(api, win32Code));
}
function quoteArg(argument) {
  if (argument === "") return "\"\"";
  if (!/[\s"]/u.test(argument)) return argument;
  let quoted = "\"";
  for (let index = 0; index < argument.length; index++) {
    let backslashes = 0;
    while (index < argument.length && argument.charAt(index) === "\\") {
      backslashes += 1;
      index += 1;
    }
    if (index === argument.length) quoted += "\\".repeat(backslashes * 2);
    else if (argument.charAt(index) === "\"") quoted += "\\".repeat(backslashes * 2 + 1) + "\"";
    else quoted += "\\".repeat(backslashes) + argument.charAt(index);
  }
  return quoted + "\"";
}
function buildCommandLine(program, args) {
  return [program, ...args].map(quoteArg).join(" ");
}
function compareWindowsEnvironmentKeys([left], [right]) {
  const foldedLeft = left.toUpperCase();
  const foldedRight = right.toUpperCase();
  return foldedLeft < foldedRight ? -1 : foldedLeft > foldedRight ? 1 : 0;
}
function encodeWindowsEnvironment(env) {
  const strings = Object.entries(env).sort(compareWindowsEnvironmentKeys).map(([key, value]) => `${key}=${value}`);
  return Buffer.from(`${strings.join("\0")}\0\0`, "utf16le");
}
function createKillOnCloseJob(api) {
  const job = api.createJobObjectW(null, null);
  if (isNullPtr(job)) throwLastError(api, "CreateJobObjectW");
  const information = Buffer.alloc(144);
  information.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
  if (api.setInformationJobObject(job, 9, information, information.length) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(job);
    throwWin32(api, "SetInformationJobObject", win32Code);
  }
  return job;
}
function isJobEmpty(api, job) {
  const information = Buffer.alloc(48);
  if (api.queryInformationJobObject(job, 1, information, information.length, null) === 0) throwLastError(api, "QueryInformationJobObject", "active process count");
  return information.readUInt32LE(40) === 0;
}
function terminateJob(api, job, exitCode) {
  if (api.terminateJobObject(job, exitCode) === 0) throwLastError(api, "TerminateJobObject");
}
const PROCESS_QUERY_INFORMATION = 1024;
const SE_GROUP_LOGON_ID = 3221225472;
const GRANT_MASK = 1114454;
const FILE_ALL_ACCESS = 2032127;
let cachedTypes;
function ffiTypes() {
  if (cachedTypes !== void 0) return cachedTypes;
  const koffi = ffi;
  const PVOID = koffi.pointer("void");
  return cachedTypes = {
    PVOID,
    PPVOID: koffi.pointer(PVOID)
  };
}
function isInvalidHandle(handle) {
  if (isNullPtr(handle)) return true;
  return handle === 18446744073709551615n || handle === -1n;
}
function encodeUint32(slot, value) {
  ffi.encode(slot, "uint32", value);
}
function ptrAddress(ptr) {
  return ffi.address(ptr);
}
function allocBytes(length) {
  return ffi.alloc("uint8", length);
}
function allocOverlapped() {
  return allocBytes(32);
}
function decodePtrAt(buffer, offset) {
  const value = ffi.decode(buffer, offset, ffiTypes().PVOID);
  return isNullPtr(value) ? null : value;
}
function decodeUint8At(ptr, offset) {
  return ffi.decode(ptr, offset, "uint8");
}
function decodeUint16At(ptr, offset) {
  return ffi.decode(ptr, offset, "uint16");
}
function decodeUint32At(ptr, offset) {
  return ffi.decode(ptr, offset, "uint32");
}
function sameSidAt(left, leftOffset, right, rightOffset) {
  if (decodeUint8At(left, leftOffset) !== decodeUint8At(right, rightOffset)) return false;
  const leftCount = decodeUint8At(left, leftOffset + 1);
  if (leftCount !== decodeUint8At(right, rightOffset + 1) || leftCount > 15) return false;
  for (let index = 0; index < 6; index += 1) if (decodeUint8At(left, leftOffset + 2 + index) !== decodeUint8At(right, rightOffset + 2 + index)) return false;
  for (let index = 0; index < leftCount; index += 1) if (decodeUint32At(left, leftOffset + 8 + index * 4) !== decodeUint32At(right, rightOffset + 8 + index * 4)) return false;
  return true;
}
let cached;
function bindings() {
  if (cached !== void 0) return cached;
  const koffi = ffi;
  const { PVOID, PPVOID } = ffiTypes();
  cached = extendWin32ProcessBindings(({ kernel32, advapi32, bind }) => ({
    openProcess: bind(kernel32, "OpenProcess", PVOID, [
      "uint32",
      "int",
      "uint32"
    ]),
    openProcessToken: bind(advapi32, "OpenProcessToken", "int", [
      PVOID,
      "uint32",
      PPVOID
    ]),
    localAlloc: bind(kernel32, "LocalAlloc", PVOID, ["uint32", "size_t"]),
    localFree: bind(kernel32, "LocalFree", PVOID, [PVOID]),
    convertStringSidToSidW: bind(advapi32, "ConvertStringSidToSidW", "int", ["str16", PPVOID]),
    createWellKnownSid: bind(advapi32, "CreateWellKnownSid", "int", [
      "int",
      PVOID,
      PVOID,
      koffi.pointer("uint32")
    ]),
    isValidSid: bind(advapi32, "IsValidSid", "int", [PVOID]),
    getLengthSid: bind(advapi32, "GetLengthSid", "uint32", [PVOID]),
    copySid: bind(advapi32, "CopySid", "int", [
      "uint32",
      PVOID,
      PVOID
    ]),
    getTokenInformation: bind(advapi32, "GetTokenInformation", "int", [
      PVOID,
      "int",
      PVOID,
      "uint32",
      koffi.pointer("uint32")
    ]),
    setTokenInformation: bind(advapi32, "SetTokenInformation", "int", [
      PVOID,
      "int",
      PVOID,
      "uint32"
    ]),
    createRestrictedToken: bind(advapi32, "CreateRestrictedToken", "int", [
      PVOID,
      "uint32",
      "uint32",
      PVOID,
      "uint32",
      PVOID,
      "uint32",
      PVOID,
      PPVOID
    ]),
    setEntriesInAclW: bind(advapi32, "SetEntriesInAclW", "uint32", [
      "uint32",
      PVOID,
      PVOID,
      PPVOID
    ]),
    initializeAcl: bind(advapi32, "InitializeAcl", "int", [
      PVOID,
      "uint32",
      "uint32"
    ]),
    addMandatoryAce: bind(advapi32, "AddMandatoryAce", "int", [
      PVOID,
      "uint32",
      "uint32",
      "uint32",
      PVOID
    ]),
    setNamedSecurityInfoW: bind(advapi32, "SetNamedSecurityInfoW", "uint32", [
      "str16",
      "int",
      "uint32",
      PVOID,
      PVOID,
      PVOID,
      PVOID
    ]),
    getNamedSecurityInfoW: bind(advapi32, "GetNamedSecurityInfoW", "uint32", [
      "str16",
      "int",
      "uint32",
      PPVOID,
      PPVOID,
      PPVOID,
      PPVOID,
      PPVOID
    ]),
    createFileW: bind(kernel32, "CreateFileW", PVOID, [
      "str16",
      "uint32",
      "uint32",
      PVOID,
      "uint32",
      "uint32",
      PVOID
    ]),
    lockFileEx: bind(kernel32, "LockFileEx", "int", [
      PVOID,
      "uint32",
      "uint32",
      "uint32",
      "uint32",
      PVOID
    ]),
    unlockFileEx: bind(kernel32, "UnlockFileEx", "int", [
      PVOID,
      "uint32",
      "uint32",
      "uint32",
      PVOID
    ])
  }));
  return cached;
}

function buildExplicitAccess(sidPtr, mode, permissions, inheritance = 3) {
  const entry = Buffer.alloc(48);
  entry.writeUInt32LE(permissions, 0);
  entry.writeUInt32LE(mode, 4);
  entry.writeUInt32LE(inheritance, 8);
  entry.writeUInt32LE(0, 24);
  entry.writeUInt32LE(0, 28);
  entry.writeUInt32LE(0, 32);
  entry.writeBigUInt64LE(ptrAddress(sidPtr), 40);
  return entry;
}
function lockFilePath(path) {
  const digest = createHash("sha256").update(path.toLowerCase()).digest("hex").slice(0, 16);
  return join(tmpdir(), "voidia-acl-locks", `${digest}.lock`);
}
function withPathLock(api, path, action) {
  const lockPath = lockFilePath(path);
  mkdirSync(dirname(lockPath), { recursive: true });
  const handle = api.createFileW(lockPath, -1073741824, 3, null, 4, 0, null);
  if (isInvalidHandle(handle)) throwLastError(api, "CreateFileW", lockPath);
  const overlapped = allocOverlapped();
  if (api.lockFileEx(handle, 2, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(handle);
    throwWin32(api, "LockFileEx", win32Code, lockPath);
  }
  let result;
  try {
    result = action();
  } catch (error) {
    api.unlockFileEx(handle, 0, 1, 0, overlapped);
    api.closeHandle(handle);
    throw error;
  }
  if (api.unlockFileEx(handle, 0, 1, 0, overlapped) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(handle);
    throwWin32(api, "UnlockFileEx", win32Code, lockPath);
  }
  if (api.closeHandle(handle) === 0) throwLastError(api, "CloseHandle", `lock file ${lockPath}`);
  return result;
}
function readCurrentSecurity(api, path) {
  const ownerSlot = allocPtrSlot();
  const groupSlot = allocPtrSlot();
  const daclSlot = allocPtrSlot();
  const saclSlot = allocPtrSlot();
  const descriptorSlot = allocPtrSlot();
  const readResult = api.getNamedSecurityInfoW(path, 1, 20, ownerSlot, groupSlot, daclSlot, saclSlot, descriptorSlot);
  if (readResult !== 0) throwWin32(api, "GetNamedSecurityInfoW", readResult, path);
  return {
    oldAcl: decodePtr(daclSlot),
    labelAcl: decodePtr(saclSlot),
    descriptor: decodePtr(descriptorSlot)
  };
}
function buildLowLabelAcl(api, lowLabelSidPtr) {
  const sidLength = api.getLengthSid(lowLabelSidPtr);
  if (sidLength === 0) throwLastError(api, "GetLengthSid", "Low mandatory label SID");
  const aclLength = 16 + sidLength;
  const acl = api.localAlloc(64, aclLength);
  if (isNullPtr(acl)) throwLastError(api, "LocalAlloc", "Low mandatory label ACL");
  if (api.initializeAcl(acl, aclLength, 2) === 0) {
    const win32Code = api.getLastError();
    api.localFree(acl);
    throwWin32(api, "InitializeAcl", win32Code, "Low mandatory label ACL");
  }
  if (api.addMandatoryAce(acl, 2, 3, 1, lowLabelSidPtr) === 0) {
    const win32Code = api.getLastError();
    api.localFree(acl);
    throwWin32(api, "AddMandatoryAce", win32Code, "Low mandatory label ACL");
  }
  return acl;
}
function hasExactLabel(labelAcl, lowLabelSidPtr) {
  return hasExactEntry(labelAcl, 17, 3, 1, lowLabelSidPtr);
}
function mergeAndApply(api, path, entries, oldAcl, labelEdit, descriptor, label) {
  const newAclSlot = allocPtrSlot();
  const mergeResult = api.setEntriesInAclW(entries.length / 48, entries, oldAcl, newAclSlot);
  if (mergeResult !== 0) {
    if (descriptor !== null) api.localFree(descriptor);
    if (labelEdit.kind === "apply") api.localFree(labelEdit.acl);
    throwWin32(api, "SetEntriesInAclW", mergeResult, `${label}(${path})`);
  }
  const newAcl = decodePtr(newAclSlot);
  if (newAcl === null) {
    if (descriptor !== null) api.localFree(descriptor);
    if (labelEdit.kind === "apply") api.localFree(labelEdit.acl);
    throwWin32(api, "SetEntriesInAclW", api.getLastError(), `${label}(${path}): null new ACL`);
  }
  const freedDescriptor = descriptor !== null ? api.localFree(descriptor) : null;
  const applyResult = api.setNamedSecurityInfoW(path, 1, labelEdit.kind === "protect" ? 0x80000004 : labelEdit.kind === "keep" ? 4 : 20, null, null, newAcl, labelEdit.kind === "apply" ? labelEdit.acl : null);
  const freedNew = api.localFree(newAcl);
  const freedLabel = labelEdit.kind === "apply" ? api.localFree(labelEdit.acl) : null;
  if (applyResult !== 0) throwWin32(api, "SetNamedSecurityInfoW", applyResult, `${label}(${path})`);
  if (freedDescriptor !== null && !isNullPtr(freedDescriptor)) throwLastError(api, "LocalFree", `${label}(${path}) descriptor`);
  if (!isNullPtr(freedNew)) throwLastError(api, "LocalFree", `${label}(${path}) new ACL`);
  if (freedLabel !== null && !isNullPtr(freedLabel)) throwLastError(api, "LocalFree", `${label}(${path}) label ACL`);
}
function hasExactEntry(acl, aceType, inheritance, mask, sidPtr) {
  const aclSize = decodeUint16At(acl, 2);
  const aceCount = decodeUint16At(acl, 4);
  if (aclSize < 8 || aclSize > 1048576) return false;
  let offset = 8;
  for (let index = 0; index < aceCount; index++) {
    const aceSize = decodeUint16At(acl, offset + 2);
    if (aceSize < 8 || offset + aceSize > aclSize) return false;
    if (decodeUint8At(acl, offset) === aceType && decodeUint8At(acl, offset + 1) === inheritance && decodeUint32At(acl, offset + 4) === mask && sameSidAt(acl, offset + 8, sidPtr, 0)) return true;
    offset += aceSize;
  }
  return false;
}
function hasExactGrant(oldAcl, sidPtr) {
  return hasExactEntry(oldAcl, 0, 3, GRANT_MASK, sidPtr);
}
function hasExactDeny(oldAcl, worldSidPtr) {
  return hasExactEntry(oldAcl, 1, 2, 64, worldSidPtr);
}
function grantWrite(api, path, sidPtr, lowLabelSidPtr, worldSidPtr) {
  withPathLock(api, path, () => {
    const { oldAcl, labelAcl, descriptor } = readCurrentSecurity(api, path);
    if (oldAcl !== null && labelAcl !== null && hasExactGrant(oldAcl, sidPtr) && hasExactDeny(oldAcl, worldSidPtr) && hasExactLabel(labelAcl, lowLabelSidPtr)) {
      if (descriptor !== null) {
        if (!isNullPtr(api.localFree(descriptor))) throwLastError(api, "LocalFree", `grantWrite(${path}) descriptor`);
      }
      return;
    }
    let label;
    try {
      label = buildLowLabelAcl(api, lowLabelSidPtr);
    } catch (error) {
      if (descriptor !== null) api.localFree(descriptor);
      throw error;
    }
    mergeAndApply(api, path, Buffer.concat([buildExplicitAccess(worldSidPtr, 3, 64, 2), buildExplicitAccess(sidPtr, 1, GRANT_MASK)]), oldAcl, {
      kind: "apply",
      acl: label
    }, descriptor, "grantWrite");
  });
}
function openCurrentProcessToken(api) {
  const processHandle = api.openProcess(PROCESS_QUERY_INFORMATION, 0, process.pid);
  if (isNullPtr(processHandle)) throwLastError(api, "OpenProcess", `pid ${process.pid}`);
  const tokenSlot = allocPtrSlot();
  if (api.openProcessToken(processHandle, 139, tokenSlot) === 0) {
    const win32Code = api.getLastError();
    api.closeHandle(processHandle);
    throwWin32(api, "OpenProcessToken", win32Code, `pid ${process.pid}`);
  }
  if (api.closeHandle(processHandle) === 0) throwLastError(api, "CloseHandle", "OpenProcess process handle");
  const token = decodePtr(tokenSlot);
  if (token === null) throwWin32(api, "OpenProcessToken", api.getLastError(), "null token handle");
  return token;
}
function findLogonSid(api, token) {
  const neededSlot = allocUint32();
  api.getTokenInformation(token, 2, null, 0, neededSlot);
  const needed = decodeUint32(neededSlot);
  if (needed === 0) throwLastError(api, "GetTokenInformation", "TokenGroups size query");
  if (needed < 8) throwWin32(api, "GetTokenInformation", api.getLastError(), `implausible TokenGroups size ${needed}`);
  const groups = Buffer.alloc(needed);
  if (api.getTokenInformation(token, 2, groups, groups.length, neededSlot) === 0) throwLastError(api, "GetTokenInformation", "TokenGroups");
  const groupCount = groups.readUInt32LE(0);
  for (let index = 0; index < groupCount; index++) {
    const sidPtr = decodePtrAt(groups, 8 + index * 16);
    const isLogonId = (groups.readUInt32LE(8 + index * 16 + 8) & SE_GROUP_LOGON_ID) >>> 0 === SE_GROUP_LOGON_ID >>> 0;
    if (sidPtr === null || !isLogonId) continue;
    const sidLength = api.getLengthSid(sidPtr);
    if (sidLength === 0) throwLastError(api, "GetLengthSid", `logon SID group ${index}`);
    const copy = allocBytes(sidLength);
    if (api.copySid(sidLength, copy, sidPtr) === 0) throwLastError(api, "CopySid", `logon SID group ${index}`);
    return copy;
  }
  throw new Error(`CreateRestrictedToken prerequisite failed: no logon SID found among ${groupCount} token groups`);
}
function makeWellKnownSid(api, type) {
  const sid = allocBytes(68);
  const sizeSlot = allocUint32();
  encodeUint32(sizeSlot, 68);
  if (api.createWellKnownSid(type, null, sid, sizeSlot) === 0) throwLastError(api, "CreateWellKnownSid", `type ${type}`);
  if (api.isValidSid(sid) === 0) throwLastError(api, "IsValidSid", `CreateWellKnownSid type ${type}`);
  return sid;
}
function setTokenDefaultDaclGrant(api, token, sidPtr) {
  const neededSlot = allocUint32();
  api.getTokenInformation(token, 6, null, 0, neededSlot);
  const needed = decodeUint32(neededSlot);
  if (needed === 0) throwLastError(api, "GetTokenInformation", "TokenDefaultDacl size query");
  const buffer = Buffer.alloc(needed);
  if (api.getTokenInformation(token, 6, buffer, buffer.length, neededSlot) === 0) throwLastError(api, "GetTokenInformation", "TokenDefaultDacl");
  const currentDacl = decodePtrAt(buffer, 0);
  if (currentDacl === null) throw new Error("setTokenDefaultDaclGrant: the token carries no default DACL to extend");
  const newDaclSlot = allocPtrSlot();
  const result = api.setEntriesInAclW(1, buildExplicitAccess(sidPtr, 1, FILE_ALL_ACCESS), currentDacl, newDaclSlot);
  if (result !== 0) throwWin32(api, "SetEntriesInAclW", result, "default DACL merge");
  const newDacl = decodePtr(newDaclSlot);
  if (newDacl === null) throwWin32(api, "SetEntriesInAclW", result, "null merged default DACL");
  const info = Buffer.alloc(8);
  info.writeBigUInt64LE(newDacl, 0);
  if (api.setTokenInformation(token, 6, info, info.length) === 0) {
    const win32Code = api.getLastError();
    api.localFree(newDacl);
    throwWin32(api, "SetTokenInformation", win32Code, "TokenDefaultDacl");
  }
  api.localFree(newDacl);
}
function restrictTokenIntegrity(api, token, lowLabelSidPtr) {
  const sidLength = api.getLengthSid(lowLabelSidPtr);
  if (sidLength === 0) throwLastError(api, "GetLengthSid", "Low integrity label SID");
  const info = Buffer.alloc(16 + sidLength);
  info.writeBigUInt64LE(ptrAddress(lowLabelSidPtr), 0);
  info.writeUInt32LE(32, 8);
  if (api.setTokenInformation(token, 25, info, info.length) === 0) throwLastError(api, "SetTokenInformation", "TokenIntegrityLevel (Low)");
}
function buildRestrictingSids(sids) {
  const buffer = Buffer.alloc(16 * sids.length);
  sids.forEach((sid, index) => {
    buffer.writeBigUInt64LE(ptrAddress(sid), 16 * index);
  });
  return buffer;
}
function createRestrictedToken(api, currentToken, logonSid, writeSids, known, mode) {
  const restrictingSids = buildRestrictingSids(mode === "read-only" ? [logonSid, known.world] : writeSids.length === 0 ? (() => {
    throw new Error("createRestrictedToken: workspace-write restricting list requires at least one write SID");
  })() : [
    logonSid,
    known.world,
    ...writeSids
  ]);
  const tokenSlot = allocPtrSlot();
  if (api.createRestrictedToken(currentToken, 9, 0, null, 0, null, restrictingSids.length / 16, restrictingSids, tokenSlot) === 0) throwLastError(api, "CreateRestrictedToken", `restricting SIDs: ${restrictingSids.length / 16}`);
  const token = decodePtr(tokenSlot);
  if (token === null) throwWin32(api, "CreateRestrictedToken", api.getLastError(), "null token handle");
  return token;
}
function workspaceWriteSid(workspaceRoot) {
  const digest = createHash("sha256").update(workspaceRoot, "utf8").digest();
  return `S-1-4-${digest.readUInt32LE(0) % (2 ** 30 - 1) + 1}-${digest.readUInt32LE(4) % (2 ** 30 - 1) + 1}`;
}
function extendWin32ProcessBindings(create) {
  const ctx = bindingContext()
  const k = ctx.kernel32
  return {
    ...create(ctx),
    closeHandle: k.func('int CloseHandle(void *)'),
    getLastError: k.func('uint32_t GetLastError()'),
    formatMessageW: k.func('uint32_t FormatMessageW(uint32_t, void *, uint32_t, uint32_t, void *, uint32_t, void *)'),
    createJobObjectW: k.func('void *CreateJobObjectW(void *, void *)'),
    setInformationJobObject: k.func('int SetInformationJobObject(void *, int, void *, uint32_t)'),
    queryInformationJobObject: k.func('int QueryInformationJobObject(void *, int, void *, uint32_t, void *)'),
    terminateJobObject: k.func('int TerminateJobObject(void *, uint32_t)'),
  }
}
export function createJob() { return createKillOnCloseJob(bindings()) }
export function empty(job) { return isJobEmpty(bindings(), job) }
export function terminate(job) { terminateJob(bindings(), job, 130) }
export { buildCommandLine, encodeWindowsEnvironment, workspaceWriteSid }

export function createStandingWriteGrant(writeSid) {
  const api = bindings()
  const out = allocPtrSlot()
  if (!api.convertStringSidToSidW(writeSid, out)) throwLastError(api, 'ConvertStringSidToSidW', writeSid)
  const sid = decodePtr(out)
  if (!sid) throw new Error(`ConvertStringSidToSidW returned null for ${writeSid}`)
  const low = makeWellKnownSid(api, 66)
  const world = makeWellKnownSid(api, 1)
  let disposed = false
  return {
    add(path, _standing = true) {
      if (disposed) throw new Error('standing write grant already disposed')
      grantWrite(api, path, sid, low, world)
    },
    dispose() {
      if (disposed) return
      disposed = true
      api.localFree(sid)
    },
  }
}

// Native trial additions. Only disposable workspace roots may receive standing ACEs.
function verifyEntry(path, sid, type, mask, flags) {
  const api = bindings()
  const { oldAcl, descriptor } = readCurrentSecurity(api, path)
  try {
    if (!oldAcl || !hasExactEntry(oldAcl, type, flags, mask, sid)) throw Error('ACL readback failed: ' + path)
  } finally { api.localFree(descriptor) }
}
function apply(path, sid, deny, mask, flags, protect = false) {
  const api = bindings()
  withPathLock(api, path, () => {
    const { oldAcl, descriptor } = readCurrentSecurity(api, path)
    mergeAndApply(api, path, buildExplicitAccess(sid, deny ? 3 : 1, mask, flags), oldAcl,
      { kind: protect ? 'protect' : 'keep' }, descriptor, 'trial')
    verifyEntry(path, sid, deny ? 1 : 0, mask, flags)
  })
}
export function containerAccess(ws, git, sid, write, readOnlyFiles) {
  // Fresh package SID. Protect .git before propagating any write grant.
  const applied = []
  // Keep ownership precise: this SID is freshly generated for THIS process.
  // Revoking it (via SetEntriesInAcl REVOKE_ACCESS) removes only ACEs for this
  // SID and leaves every pre-existing/concurrent grant untouched. Returns a
  // rollback closure; the caller invokes it before freeing the SID/profile.
  const rollback = () => {
    const failures = []
    for (const path of [...applied].reverse()) {
      try {
        const api = bindings()
        withPathLock(api, path, () => {
          const { oldAcl, descriptor } = readCurrentSecurity(api, path)
          if (oldAcl === null) {
            if (descriptor !== null) api.localFree(descriptor)
            return
          }
          mergeAndApply(api, path, buildExplicitAccess(sid, 4, 0, 0), oldAcl, { kind: "keep" }, descriptor, "removePackageAccess")
        })
      } catch (error) {
        failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (failures.length > 0) throw Error("revoke package ACE failed: " + failures.join("; "))
  }
  try {
    if (git) { apply(git.path, sid, false, 0x1200a9, git.flags, true); applied.push(git.path) }
    apply(ws, sid, false, write ? 0x1201bf : 0x1200a9, 3)
    applied.push(ws)
    if (Array.isArray(readOnlyFiles)) {
      for (const file of readOnlyFiles) {
        apply(file, sid, false, 0x1200a9, 0)
        applied.push(file)
      }
    }
  } catch (err) {
    try { rollback() } catch { /* preserve original error */ }
    throw err
  }
  return rollback
}
export function localToken(ws, git, write) {
  const api = bindings()
  const current = openCurrentProcessToken(api)
  let sid, token
  try {
    const low = makeWellKnownSid(api, 66)
    const world = makeWellKnownSid(api, 1)
    if (write) {
      const out = allocPtrSlot()
      if (!api.convertStringSidToSidW(workspaceWriteSid(ws), out)) throwLastError(api, 'workspace SID')
      sid = decodePtr(out)
      if (!sid) throw Error('missing workspace SID')
      if (git) apply(git.path, sid, true, 0xd0156, git.flags)
      grantWrite(api, ws, sid, low, world)
      verifyEntry(ws, sid, 0, GRANT_MASK, 3)
    }
    token = createRestrictedToken(api, current, findLogonSid(api, current), write ? [sid] : [], { world },
      write ? 'workspace-write' : 'read-only')
    restrictTokenIntegrity(api, token, low)
    setTokenDefaultDaclGrant(api, token, sid ?? world)
    return token
  } catch (e) {
    if (token) api.closeHandle(token)
    throw e
  } finally {
    if (sid) api.localFree(sid)
    api.closeHandle(current)
  }
}
