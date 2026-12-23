import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readBackgroundSupervisorState } from '@src/core/server/backgroundRuntimeSupervisorState.js';
import { getPidFilePath, isProcessAlive, readPidFile } from '@src/core/server/pidFileManager.js';
import {
  acquireProcessIdentity,
  inspectProcessIdentity,
  type ProcessIdentity,
  processIdentitySchema,
  readProcessIdentity,
  type UnavailableIdentityEvidence,
  unavailableIdentityEvidenceSchema,
} from '@src/core/server/processIdentity.js';
import { acquireRuntimeFileLock, type RuntimeFileLock } from '@src/core/server/runtimeFileLock.js';
import logger from '@src/logger/logger.js';

import { z } from 'zod';

const OWNERSHIP_DIR_NAME = 'runtime.owner';
const STOP_LOCK_NAME = 'runtime.stop';
const OWNER_RECORD_NAME = 'owner.json';
const STOP_LOCK_RECORD_NAME = 'lock.json';
const CLAIM_ATTEMPTS = 8;

export type RuntimeScopeClaimantKind =
  'foreground-http' | 'foreground-stdio' | 'background-supervisor' | 'offline-admin-recovery';

export interface RuntimeScopeOwnershipRecord {
  version: 1;
  pid: number;
  claimId: string;
  kind: RuntimeScopeClaimantKind;
  claimedAt: string;
  processIdentity?: ProcessIdentity;
  /** Explicit degraded evidence; readers keep the record held while its PID lives. */
  identityEvidence?: UnavailableIdentityEvidence;
  coordination?: 'flock';
  cooperative?: true;
}

export interface RuntimeScopeOwnership {
  record: RuntimeScopeOwnershipRecord;
  release: () => void;
}

export interface RuntimeScopeStopLock {
  release: () => void;
}

export interface RuntimeScopeClaimant {
  kind: RuntimeScopeClaimantKind;
  pid?: number;
  /** Never inspect or reclaim existing ownership on cooperative launch. */
  cooperative?: true;
}

export type RuntimeScopeOwnershipFailureReason = 'owned' | 'ambiguous';

type RuntimeScopeOwnershipIdentity = Pick<RuntimeScopeOwnershipRecord, 'claimId' | 'pid'>;

export class RuntimeScopeOwnedError extends Error {
  constructor(
    public readonly ownerPath: string,
    public readonly reason: RuntimeScopeOwnershipFailureReason,
    public readonly owner: RuntimeScopeOwnershipRecord | null,
    detail?: string,
    /** Basenames only; safe to show to the local operator. */
    public readonly unknownEntries?: string[],
  ) {
    const ownerDescription = owner ? ` by ${owner.kind} (PID: ${owner.pid})` : '';
    super(`Runtime Scope is already owned${ownerDescription}${detail ? `: ${detail}` : ''}`);
    this.name = 'RuntimeScopeOwnedError';
  }
}

const runtimeScopeOwnershipRecordSchema = z.object({
  version: z.literal(1),
  pid: z.number().int().positive(),
  claimId: z.string().min(1),
  kind: z.enum(['foreground-http', 'foreground-stdio', 'background-supervisor', 'offline-admin-recovery']),
  claimedAt: z.string().datetime(),
  processIdentity: processIdentitySchema.optional(),
  identityEvidence: unavailableIdentityEvidenceSchema.optional(),
  coordination: z.literal('flock').optional(),
  cooperative: z.literal(true).optional(),
}) satisfies z.ZodType<RuntimeScopeOwnershipRecord>;

const runtimeScopeStopLockSchema = z.object({
  version: z.literal(1),
  operationId: z.string().min(1),
  ownerClaimId: z.string().min(1),
  pid: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  processIdentity: processIdentitySchema.optional(),
  coordination: z.literal('flock').optional(),
});

interface OwnershipDependencies {
  processAlive?: (pid: number) => boolean;
  createClaimId?: () => string;
  now?: () => Date;
  acquireIdentity?: typeof acquireProcessIdentity;
}

interface ObservedOwnership {
  record: RuntimeScopeOwnershipRecord;
  recordPath: string;
  interruptedReclaim: boolean;
}

type RuntimeScopeStopLockRecord = z.infer<typeof runtimeScopeStopLockSchema>;

interface ObservedStopLock {
  record: RuntimeScopeStopLockRecord;
  recordPath: string;
  interruptedRelease: boolean;
}

export function getRuntimeScopeOwnershipPath(configDir: string): string {
  return path.join(configDir, OWNERSHIP_DIR_NAME);
}

export function getRuntimeScopeStopLockPath(configDir: string): string {
  return path.join(configDir, STOP_LOCK_NAME);
}

/**
 * Atomically claims one Runtime Scope before runtime setup or transport binding.
 * The complete candidate directory is renamed into the absent canonical path;
 * a creator crash cannot expose partial canonical metadata.
 */
export function claimRuntimeScope(
  configDir: string,
  claimant: RuntimeScopeClaimant,
  dependencies: OwnershipDependencies = {},
): RuntimeScopeOwnership {
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  const processAlive = dependencies.processAlive ?? isProcessAlive;
  const createClaimId = dependencies.createClaimId ?? randomUUID;
  const now = dependencies.now ?? currentDate;
  const pid = claimant.pid ?? process.pid;
  const claimedAt = now().toISOString();
  const acquisition = claimant.cooperative ? undefined : (dependencies.acquireIdentity ?? acquireProcessIdentity)(pid);
  const record: RuntimeScopeOwnershipRecord = {
    version: 1,
    pid,
    claimId: createClaimId(),
    kind: claimant.kind,
    claimedAt,
    ...(claimant.cooperative
      ? { cooperative: true as const }
      : acquisition?.identity
        ? { processIdentity: acquisition.identity }
        : acquisition?.failure
          ? {
              identityEvidence: {
                status: 'unavailable' as const,
                code: acquisition.failure.code,
                elapsedMs: acquisition.failure.elapsedMs,
                at: claimedAt,
              },
            }
          : {}),
  };

  fs.mkdirSync(configDir, { recursive: true });
  const candidateDir = `${ownerDir}.${record.claimId}.candidate`;
  const fileLock = acquireScopeFileLock(configDir, 'owner');
  if (fileLock) record.coordination = 'flock';
  let retained = false;
  try {
    writeCandidate(candidateDir, OWNER_RECORD_NAME, record);
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      if (claimant.cooperative) {
        if (fs.existsSync(getRuntimeScopeStopLockPath(configDir))) {
          throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'stop metadata requires explicit recovery');
        }
      } else {
        assertNoActiveStopLock(configDir, processAlive);
      }
      try {
        fs.renameSync(candidateDir, ownerDir);
      } catch (error) {
        if (!isOwnershipExistsError(error)) {
          throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, errorMessage(error));
        }

        const existing = inspectRuntimeScopeOwnership(configDir);
        if (!existing) {
          // An empty canonical directory cannot be a legitimate claim state:
          // claims publish atomically via candidate+rename.
          removeEmptyOwnershipDirectory(configDir);
          continue;
        }
        if (claimant.cooperative || !ownerIsDead(existing.record, processAlive, fileLock !== null)) {
          throw new RuntimeScopeOwnedError(ownerDir, 'owned', existing.record);
        }
        reclaimObservedOwnership(configDir, existing, processAlive, fileLock !== null);
        continue;
      }

      try {
        if (claimant.cooperative) {
          if (fs.existsSync(getRuntimeScopeStopLockPath(configDir))) {
            throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'stop metadata requires explicit recovery');
          }
        } else {
          assertNoActiveStopLock(configDir, processAlive);
        }
      } catch (error) {
        releaseRuntimeScopeOwnershipBestEffort(configDir, record, 'ownership');
        throw error;
      }

      let released = false;
      retained = true;
      return {
        record,
        release: () => {
          if (released) {
            return;
          }
          try {
            // Mark only after a completed (or no-longer-ours) cleanup, so a
            // transient failure can be retried by a later call.
            const outcome = releaseRuntimeScopeOwnershipBestEffort(configDir, record, 'ownership');
            if (outcome !== 'failed') released = true;
          } catch (error) {
            logCleanupFailure('ownership', error);
          } finally {
            releaseFileLockBestEffort(fileLock);
          }
        },
      };
    }

    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'ownership changed during claim');
  } finally {
    removeCandidateDirectoryIfPresent(candidateDir);
    if (!retained) releaseFileLockBestEffort(fileLock);
  }
}

/** Serializes stop metadata cleanup against ordinary claims and workers. */
export function acquireRuntimeScopeStopLock(
  configDir: string,
  expectedOwner: Pick<RuntimeScopeOwnershipRecord, 'claimId' | 'pid'>,
  dependencies: OwnershipDependencies & { cooperative?: true } = {},
): RuntimeScopeStopLock {
  const processAlive = dependencies.processAlive ?? isProcessAlive;
  const createOperationId = dependencies.createClaimId ?? randomUUID;
  const now = dependencies.now ?? currentDate;
  const stopLockPath = getRuntimeScopeStopLockPath(configDir);
  const lockRecord = {
    version: 1 as const,
    operationId: createOperationId(),
    ownerClaimId: expectedOwner.claimId,
    pid: process.pid,
    acquiredAt: now().toISOString(),
    processIdentity: dependencies.cooperative ? undefined : readProcessIdentity(process.pid),
    coordination: undefined as 'flock' | undefined,
  };

  fs.mkdirSync(configDir, { recursive: true });
  const candidateDir = `${stopLockPath}.${lockRecord.operationId}.candidate`;
  const fileLock = acquireScopeFileLock(configDir, 'stop');
  if (fileLock) lockRecord.coordination = 'flock';
  let retained = false;
  try {
    writeCandidate(candidateDir, STOP_LOCK_RECORD_NAME, lockRecord);
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      assertNoActiveStopLock(configDir, processAlive, fileLock !== null);
      try {
        fs.renameSync(candidateDir, stopLockPath);
      } catch (error) {
        if (isOwnershipExistsError(error)) continue;
        throw new RuntimeScopeOwnedError(stopLockPath, 'ambiguous', null, errorMessage(error));
      }

      let observed: ObservedOwnership;
      try {
        const current = inspectRuntimeScopeOwnership(configDir);
        if (!current || !ownershipMatches(current.record, expectedOwner)) {
          throw new RuntimeScopeOwnedError(
            stopLockPath,
            'ambiguous',
            current?.record ?? null,
            'ownership changed while acquiring stop lock',
          );
        }
        observed = current;
      } catch (error) {
        rollbackPublishedStopLock(configDir, lockRecord.operationId, error);
      }

      retained = true;
      let released = false;
      return {
        release: () => {
          if (released) return;
          released = true;
          try {
            if (!removeStopLockIfMatches(configDir, lockRecord.operationId)) {
              throw new RuntimeScopeOwnedError(
                stopLockPath,
                'ambiguous',
                observed.record,
                'stop lock changed before release',
              );
            }
          } finally {
            releaseFileLockBestEffort(fileLock);
          }
        },
      };
    }
    throw new RuntimeScopeOwnedError(stopLockPath, 'ambiguous', null, 'stop lock changed during acquisition');
  } finally {
    removeCandidateDirectoryIfPresent(candidateDir);
    if (!retained) releaseFileLockBestEffort(fileLock);
  }
}

/**
 * Guarded stale cleanup for discovery/status paths. It applies the same
 * supervisor orphan checks as startup and removes only the observed generation.
 */
export function reclaimStaleRuntimeScopeOwnership(
  configDir: string,
  expected: RuntimeScopeOwnershipIdentity,
  processAlive: (pid: number) => boolean = isProcessAlive,
): boolean {
  const fileLock = acquireScopeFileLock(configDir, 'owner');
  try {
    const observed = inspectRuntimeScopeOwnership(configDir);
    if (
      !observed ||
      !ownershipMatches(observed.record, expected) ||
      !ownerIsDead(observed.record, processAlive, fileLock !== null)
    ) {
      return false;
    }
    return reclaimObservedOwnership(configDir, observed, processAlive, fileLock !== null);
  } finally {
    releaseFileLockBestEffort(fileLock);
  }
}

function ownerIsDead(
  record: RuntimeScopeOwnershipRecord,
  processAlive: (pid: number) => boolean,
  heldFileLock: boolean,
): boolean {
  if (record.cooperative) return false;
  return (
    (heldFileLock && record.coordination === 'flock') ||
    inspectProcessIdentity(record.pid, record.processIdentity, { processAlive }) === 'dead'
  );
}

function reclaimObservedOwnership(
  configDir: string,
  observed: ObservedOwnership,
  processAlive: (pid: number) => boolean,
  heldFileLock: boolean,
): boolean {
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  const stopLock = acquireRuntimeScopeStopLock(configDir, observed.record, { processAlive });
  try {
    const current = inspectRuntimeScopeOwnership(configDir);
    if (
      !current ||
      !ownershipMatches(current.record, observed.record) ||
      !ownerIsDead(current.record, processAlive, heldFileLock)
    ) {
      return false;
    }
    assertDeadSupervisorIsReclaimable(configDir, ownerDir, current.record, processAlive);
    return removeObservedOwnership(configDir, current);
  } finally {
    releaseStopLockBestEffort(stopLock);
  }
}

function assertDeadSupervisorIsReclaimable(
  configDir: string,
  ownerPath: string,
  owner: RuntimeScopeOwnershipRecord,
  processAlive: (pid: number) => boolean,
): void {
  if (owner.kind !== 'background-supervisor') {
    return;
  }

  let state;
  try {
    state = readBackgroundSupervisorState(configDir);
  } catch (error) {
    throw new RuntimeScopeOwnedError(
      ownerPath,
      'ambiguous',
      owner,
      `background supervisor state cannot be verified: ${errorMessage(error)}`,
    );
  }
  if (state) {
    if (state.supervisorPid !== owner.pid) {
      throw new RuntimeScopeOwnedError(ownerPath, 'ambiguous', owner, 'ownership and supervisor state disagree');
    }
    if (
      state.runtimePid !== null &&
      inspectProcessIdentity(state.runtimePid, state.runtimeIdentity, { processAlive }) !== 'dead'
    ) {
      throw new RuntimeScopeOwnedError(
        ownerPath,
        'owned',
        owner,
        `orphaned runtime PID ${state.runtimePid} is still alive`,
      );
    }
    if (
      state.runtimePid === null &&
      state.status !== 'restarting' &&
      state.status !== 'crash-loop' &&
      state.status !== 'stopping'
    ) {
      throw new RuntimeScopeOwnedError(
        ownerPath,
        'ambiguous',
        owner,
        `supervisor state ${state.status} may be between worker spawn and state publication`,
      );
    }
  }

  const pidFilePath = getPidFilePath(configDir);
  let runtimeInfo;
  try {
    runtimeInfo = readPidFile(configDir);
  } catch (error) {
    throw new RuntimeScopeOwnedError(
      ownerPath,
      'ambiguous',
      owner,
      `runtime PID metadata is unreadable: ${errorMessage(error)}`,
    );
  }
  if (!runtimeInfo && fs.existsSync(pidFilePath)) {
    throw new RuntimeScopeOwnedError(ownerPath, 'ambiguous', owner, 'runtime PID metadata is malformed');
  }
  if (
    runtimeInfo &&
    inspectProcessIdentity(runtimeInfo.pid, runtimeInfo.processIdentity, { processAlive }) !== 'dead'
  ) {
    throw new RuntimeScopeOwnedError(
      ownerPath,
      'owned',
      owner,
      `orphaned runtime PID ${runtimeInfo.pid} is still alive`,
    );
  }
}

/**
 * Verifies that a supervised worker was authorized by the live owner of the
 * selected Runtime Scope. This does not transfer or release ownership.
 */
export function verifyRuntimeScopeOwnership(
  configDir: string,
  claimId: string,
  expectedKind: RuntimeScopeClaimantKind,
  processAlive: (pid: number) => boolean = isProcessAlive,
): RuntimeScopeOwnershipRecord {
  assertNoActiveStopLock(configDir, processAlive);
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  const observed = inspectRuntimeScopeOwnership(configDir);
  if (!observed) {
    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'ownership metadata is missing');
  }
  const owner = observed.record;
  if (observed.interruptedReclaim) {
    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', owner, 'ownership release is incomplete');
  }
  if (
    owner.claimId !== claimId ||
    owner.kind !== expectedKind ||
    inspectProcessIdentity(owner.pid, owner.processIdentity, { processAlive }) !== 'alive'
  ) {
    throw new RuntimeScopeOwnedError(ownerDir, 'owned', owner, 'supervised worker authorization failed');
  }
  assertNoActiveStopLock(configDir, processAlive);
  return owner;
}

function acquireScopeFileLock(configDir: string, kind: 'owner' | 'stop'): RuntimeFileLock | null {
  try {
    return acquireRuntimeFileLock(path.join(configDir, `runtime.${kind}.flock`));
  } catch (error) {
    throw new RuntimeScopeOwnedError(path.join(configDir, `runtime.${kind}`), 'ambiguous', null, errorMessage(error));
  }
}

function assertNoActiveStopLock(configDir: string, processAlive: (pid: number) => boolean, heldFileLock = false): void {
  const fileLock = heldFileLock ? null : acquireScopeFileLock(configDir, 'stop');
  try {
    const stopLockPath = getRuntimeScopeStopLockPath(configDir);
    const observed = inspectRuntimeScopeStopLock(configDir);
    if (!observed) return;
    const abandoned =
      ((heldFileLock || fileLock !== null) && observed.record.coordination === 'flock') ||
      inspectProcessIdentity(observed.record.pid, observed.record.processIdentity, { processAlive }) === 'dead';
    if (!abandoned) {
      throw new RuntimeScopeOwnedError(
        stopLockPath,
        'ambiguous',
        null,
        `lifecycle stop is active or cannot be verified (PID: ${observed.record.pid})`,
      );
    }
    if (!removeObservedStopLock(configDir, observed)) {
      throw new RuntimeScopeOwnedError(stopLockPath, 'ambiguous', null, 'stop lock changed during stale cleanup');
    }
  } finally {
    releaseFileLockBestEffort(fileLock);
  }
}

function inspectRuntimeScopeStopLock(configDir: string): ObservedStopLock | null {
  const stopLockDir = getRuntimeScopeStopLockPath(configDir);
  const lockRecordPath = path.join(stopLockDir, STOP_LOCK_RECORD_NAME);
  try {
    return {
      record: readStopLockRecord(lockRecordPath, stopLockDir),
      recordPath: lockRecordPath,
      interruptedRelease: false,
    };
  } catch (error) {
    if (!(error instanceof StopLockRecordMissingError)) throw error;
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(stopLockDir);
  } catch (error) {
    if (isCode(error, 'ENOENT')) return null;
    throw new RuntimeScopeOwnedError(
      stopLockDir,
      'ambiguous',
      null,
      `stop lock directory is unreadable: ${errorMessage(error)}`,
    );
  }

  const tombstones = entries.filter((entry) => /^lock\.[a-f0-9]{64}\.releasing\.json$/.test(entry));
  if (entries.length !== 1 || tombstones.length !== 1) {
    throw new RuntimeScopeOwnedError(
      stopLockDir,
      'ambiguous',
      null,
      'stop lock directory is incomplete or contains unknown files',
    );
  }
  const tombstonePath = path.join(stopLockDir, tombstones[0]);
  const record = readStopLockRecord(tombstonePath, stopLockDir);
  if (tombstones[0] !== stopLockTombstoneName(record.operationId)) {
    throw new RuntimeScopeOwnedError(stopLockDir, 'ambiguous', null, 'stop lock tombstone generation does not match');
  }
  return { record, recordPath: tombstonePath, interruptedRelease: true };
}

function readStopLockRecord(recordPath: string, stopLockDir: string): RuntimeScopeStopLockRecord {
  let content: string;
  try {
    content = fs.readFileSync(recordPath, 'utf8');
  } catch (error) {
    if (isCode(error, 'ENOENT')) throw new StopLockRecordMissingError();
    throw new RuntimeScopeOwnedError(stopLockDir, 'ambiguous', null, `stop lock is unreadable: ${errorMessage(error)}`);
  }
  try {
    return runtimeScopeStopLockSchema.parse(JSON.parse(content));
  } catch (error) {
    throw new RuntimeScopeOwnedError(stopLockDir, 'ambiguous', null, `stop lock is invalid: ${errorMessage(error)}`);
  }
}

function removeStopLockIfMatches(configDir: string, expectedOperationId: string): boolean {
  const observed = inspectRuntimeScopeStopLock(configDir);
  if (!observed) return true;
  if (observed.record.operationId !== expectedOperationId) return false;
  return removeObservedStopLock(configDir, observed);
}

function removeObservedStopLock(configDir: string, observed: ObservedStopLock): boolean {
  const stopLockDir = getRuntimeScopeStopLockPath(configDir);
  const tombstonePath = path.join(stopLockDir, stopLockTombstoneName(observed.record.operationId));

  if (!observed.interruptedRelease) {
    try {
      fs.renameSync(observed.recordPath, tombstonePath);
    } catch (error) {
      if (isCode(error, 'ENOENT') || isCode(error, 'EEXIST')) return false;
      throw new RuntimeScopeOwnedError(
        stopLockDir,
        'ambiguous',
        null,
        `stop lock removal failed: ${errorMessage(error)}`,
      );
    }
  }

  try {
    fs.unlinkSync(tombstonePath);
  } catch (error) {
    if (!isCode(error, 'ENOENT')) {
      throw new RuntimeScopeOwnedError(
        stopLockDir,
        'ambiguous',
        null,
        `stop lock tombstone cleanup failed: ${errorMessage(error)}`,
      );
    }
  }

  try {
    fs.rmdirSync(stopLockDir);
    return true;
  } catch (error) {
    if (isCode(error, 'ENOENT')) return true;
    if (isCode(error, 'ENOTEMPTY') || isCode(error, 'EEXIST')) {
      const replacement = inspectRuntimeScopeStopLock(configDir);
      if (replacement && !replacement.interruptedRelease) return true;
      throw new RuntimeScopeOwnedError(stopLockDir, 'ambiguous', null, 'stop lock directory changed during cleanup');
    }
    throw new RuntimeScopeOwnedError(
      stopLockDir,
      'ambiguous',
      null,
      `stop lock directory cleanup failed: ${errorMessage(error)}`,
    );
  }
}

function rollbackPublishedStopLock(configDir: string, operationId: string, originalError: unknown): never {
  try {
    if (!removeStopLockIfMatches(configDir, operationId)) {
      throw new Error('published stop lock generation changed');
    }
  } catch (rollbackError) {
    throw new RuntimeScopeOwnedError(
      getRuntimeScopeStopLockPath(configDir),
      'ambiguous',
      null,
      `${errorMessage(originalError)}; stop lock rollback failed: ${errorMessage(rollbackError)}`,
    );
  }
  throw originalError;
}

function stopLockTombstoneName(operationId: string): string {
  const generation = createHash('sha256').update(operationId).digest('hex');
  return `lock.${generation}.releasing.json`;
}

/** Strictly reads the canonical owner record for lifecycle recovery commands. */
export function readRuntimeScopeOwnership(configDir: string): RuntimeScopeOwnershipRecord | null {
  return inspectRuntimeScopeOwnership(configDir)?.record ?? null;
}

/**
 * Atomically upgrades one observed ownership generation from unavailable
 * evidence to kernel evidence. Never creates, replaces, or crosses generations.
 */
export function updateRuntimeScopeOwnershipIdentity(
  configDir: string,
  expected: RuntimeScopeOwnershipIdentity,
  identity: ProcessIdentity,
): boolean {
  const observed = inspectRuntimeScopeOwnership(configDir);
  if (!observed || observed.interruptedReclaim || !ownershipMatches(observed.record, expected)) {
    return false;
  }
  const next: RuntimeScopeOwnershipRecord = {
    ...observed.record,
    processIdentity: identity,
    identityEvidence: undefined,
  };
  // Keep the temp file outside the canonical ownership directory so a leftover
  // is never an unknown ownership entry; configDir keeps it on the same
  // filesystem, which is required for an atomic rename.
  const tempPath = path.join(configDir, `${OWNERSHIP_DIR_NAME}.${expected.claimId}.identity.tmp`);
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(next)}\n`, { encoding: 'utf8', mode: 0o600 });
    // Re-observe immediately before publication. The claim's owner lock is held
    // for the runtime lifetime, so this is the strongest available generation
    // guard on platforms without flock; a forced replacement of a live owner
    // remains the only residual window.
    const current = inspectRuntimeScopeOwnership(configDir);
    if (!current || current.interruptedReclaim || !ownershipMatches(current.record, expected)) {
      fs.unlinkSync(tempPath);
      return false;
    }
    fs.renameSync(tempPath, current.recordPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup; the original error is more useful.
    }
    throw error;
  }
  return true;
}

/**
 * Releases only the owner observed by a lifecycle recovery command. Both PID
 * and claim ID must still match so a replacement owner is never removed.
 */
export function releaseRuntimeScopeOwnership(configDir: string, expected: RuntimeScopeOwnershipIdentity): boolean {
  const observed = inspectRuntimeScopeOwnership(configDir);
  if (!observed || !ownershipMatches(observed.record, expected)) {
    return false;
  }
  return removeObservedOwnership(configDir, observed);
}

export type OwnershipReleaseOutcome = 'released' | 'ownership-changed' | 'failed';

/**
 * Process-lifetime cleanup contract: never throws, logs a secondary failure,
 * and never masks the primary error of the path that invoked it.
 */
export function releaseRuntimeScopeOwnershipBestEffort(
  configDir: string,
  expected: RuntimeScopeOwnershipIdentity,
  stage: ReleaseStage = 'ownership',
): OwnershipReleaseOutcome {
  try {
    return releaseRuntimeScopeOwnership(configDir, expected) ? 'released' : 'ownership-changed';
  } catch (error) {
    logCleanupFailure(stage, error);
    return 'failed';
  }
}

type ReleaseStage = 'ownership' | 'stop-lock' | 'file-lock';

function logCleanupFailure(stage: ReleaseStage, error: unknown): void {
  try {
    logger.warn('runtimeScopeOwnership.release.failed', { error: error, stage });
  } catch {
    // Diagnostics must never replace the primary cleanup control flow.
  }
}

function releaseFileLockBestEffort(fileLock: RuntimeFileLock | null): void {
  if (!fileLock) return;
  try {
    fileLock.release();
  } catch (error) {
    logCleanupFailure('file-lock', error);
  }
}

function releaseStopLockBestEffort(stopLock: RuntimeScopeStopLock): void {
  try {
    stopLock.release();
  } catch (error) {
    logCleanupFailure('stop-lock', error);
  }
}

function inspectRuntimeScopeOwnership(configDir: string): ObservedOwnership | null {
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  const ownerRecordPath = path.join(ownerDir, OWNER_RECORD_NAME);
  try {
    return {
      record: readOwnershipRecord(ownerRecordPath, ownerDir),
      recordPath: ownerRecordPath,
      interruptedReclaim: false,
    };
  } catch (error) {
    if (!(error instanceof OwnershipRecordMissingError)) {
      throw error;
    }
  }

  let entries: string[];
  try {
    entries = fs.readdirSync(ownerDir);
  } catch (error) {
    if (isCode(error, 'ENOENT')) {
      return null;
    }
    throw new RuntimeScopeOwnedError(
      ownerDir,
      'ambiguous',
      null,
      `ownership directory is unreadable: ${errorMessage(error)}`,
    );
  }

  if (entries.length === 0) {
    // Structurally impossible during a live claim; treat as absent so the
    // caller can remove the leftover directory and retry.
    return null;
  }
  const tombstones = entries.filter((entry) => /^owner\.[a-f0-9]{64}\.reclaiming\.json$/.test(entry));
  if (entries.length !== 1 || tombstones.length !== 1) {
    throw new RuntimeScopeOwnedError(
      ownerDir,
      'ambiguous',
      null,
      'ownership directory is incomplete or contains unknown files',
      entries.slice(0, 8),
    );
  }
  const tombstonePath = path.join(ownerDir, tombstones[0]);
  const record = readOwnershipRecord(tombstonePath, ownerDir);
  if (tombstones[0] !== reclaimTombstoneName(record.claimId)) {
    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', record, 'ownership tombstone generation does not match');
  }
  return {
    record,
    recordPath: tombstonePath,
    interruptedReclaim: true,
  };
}

function readOwnershipRecord(recordPath: string, ownerDir: string): RuntimeScopeOwnershipRecord {
  let content: string;
  try {
    content = fs.readFileSync(recordPath, 'utf8');
  } catch (error) {
    if (isCode(error, 'ENOENT')) {
      throw new OwnershipRecordMissingError();
    }
    throw new RuntimeScopeOwnedError(
      ownerDir,
      'ambiguous',
      null,
      `ownership metadata is unreadable: ${errorMessage(error)}`,
    );
  }

  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'ownership metadata is malformed');
  }
  const parsed = runtimeScopeOwnershipRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw new RuntimeScopeOwnedError(ownerDir, 'ambiguous', null, 'ownership metadata is invalid');
  }
  return parsed.data;
}

function removeObservedOwnership(configDir: string, observed: ObservedOwnership): boolean {
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  const tombstonePath = path.join(ownerDir, reclaimTombstoneName(observed.record.claimId));

  if (!observed.interruptedReclaim) {
    try {
      fs.renameSync(observed.recordPath, tombstonePath);
    } catch (error) {
      if (isCode(error, 'ENOENT') || isCode(error, 'EEXIST')) {
        return false;
      }
      throw new RuntimeScopeOwnedError(
        ownerDir,
        'ambiguous',
        observed.record,
        `ownership removal failed: ${errorMessage(error)}`,
      );
    }
  }

  try {
    fs.unlinkSync(tombstonePath);
  } catch (error) {
    if (!isCode(error, 'ENOENT')) {
      throw new RuntimeScopeOwnedError(
        ownerDir,
        'ambiguous',
        observed.record,
        `ownership tombstone cleanup failed: ${errorMessage(error)}`,
      );
    }
  }

  try {
    fs.rmdirSync(ownerDir);
    return true;
  } catch (error) {
    if (isCode(error, 'ENOENT')) {
      return true;
    }
    if (isCode(error, 'ENOTEMPTY') || isCode(error, 'EEXIST')) {
      const replacement = inspectRuntimeScopeOwnership(configDir);
      if (replacement && !replacement.interruptedReclaim) {
        // A replacement generation published after the tombstone was removed.
        return true;
      }
      throw new RuntimeScopeOwnedError(
        ownerDir,
        'ambiguous',
        observed.record,
        'ownership directory changed during cleanup',
      );
    }
    throw new RuntimeScopeOwnedError(
      ownerDir,
      'ambiguous',
      observed.record,
      `ownership directory cleanup failed: ${errorMessage(error)}`,
    );
  }
}

function reclaimTombstoneName(claimId: string): string {
  const generation = createHash('sha256').update(claimId).digest('hex');
  return `owner.${generation}.reclaiming.json`;
}

function writeCandidate(candidateDir: string, recordName: string, record: object): void {
  try {
    fs.mkdirSync(candidateDir, { mode: 0o700 });
    fs.writeFileSync(path.join(candidateDir, recordName), `${JSON.stringify(record)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    removeCandidateDirectoryIfPresent(candidateDir);
    throw error;
  }
}

function ownershipMatches(record: RuntimeScopeOwnershipIdentity, expected: RuntimeScopeOwnershipIdentity): boolean {
  return record.claimId === expected.claimId && record.pid === expected.pid;
}

function currentDate(): Date {
  return new Date();
}

function removeEmptyOwnershipDirectory(configDir: string): boolean {
  const ownerDir = getRuntimeScopeOwnershipPath(configDir);
  try {
    if (fs.readdirSync(ownerDir).length !== 0) return false;
    fs.rmdirSync(ownerDir);
    return true;
  } catch (error) {
    if (isCode(error, 'ENOENT')) return true;
    logger.warn('runtimeScopeOwnership.empty.ownership.directory.reclaim.failed', { error: error });
    return false;
  }
}

function removeCandidateDirectoryIfPresent(candidateDir: string): void {
  try {
    fs.rmSync(candidateDir, { recursive: true });
  } catch (error) {
    if (!isCode(error, 'ENOENT')) {
      logger.warn('runtimeScopeOwnership.runtime.ownership.candidate.cleanup.failed.f3f3f24d', { error: error });
    }
  }
}

function isOwnershipExistsError(error: unknown): boolean {
  return isCode(error, 'EEXIST') || isCode(error, 'ENOTEMPTY') || isCode(error, 'EPERM');
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

class OwnershipRecordMissingError extends Error {}
class StopLockRecordMissingError extends Error {}
