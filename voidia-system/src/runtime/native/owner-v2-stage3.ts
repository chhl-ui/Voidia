/**
 * Owner Protocol v2.2 Stage 3 pure re-export facade.
 * Splits drift/worktree/pinning from lineage impact/recompute.
 */
export {
  DEFAULT_MAX_WRITE_WORKTREES,
  NON_PATH_REF_PREFIX,
  buildDriftDetails,
  cleanupBranchWorktreeAction,
  createWorkspaceDriftStateTracker,
  detectGitHead,
  enrichArtifactPinNode,
  evaluateSharedBranchDrift,
  isWriteWorktreeDisabled,
  maxWriteWorktreesFromEnv,
  normalizePosixRel,
  resolveBranchDriftAction,
  safeWorktreeSlug,
  validateWorkspacePathBounds,
  type DriftCheckDetails,
  type EvaluateDriftInput,
  type WorkspaceDriftStateTracker,
} from './owner-v2-stage3-drift.ts'
export {
  computeLineageCanvasImpact,
  runOwnerLineageRecompute,
} from './owner-v2-stage3-lineage.ts'
