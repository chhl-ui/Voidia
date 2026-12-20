/**
 * 专才编队持久层（`team_runs` / `team_members` / `team_board_entries`）。
 *
 * 由 `ExplorationStore` 复用同一个 `exploration.sqlite` 连接与 WAL；表只存编排
 * 状态与共享黑板，不替代 K1 任务账本。`team_board_entries` 只追加，`source_trust`
 * 与探索黑板同源；`request_id` 用于重试幂等（同一 run 内唯一）。
 */
import type { DatabaseSync } from 'node:sqlite'
import type {
  BoardEntry,
  BoardEntryKind,
  SourceTrust,
} from './types.ts'
import type {
  TeamMember,
  TeamMemberStatus,
  TeamMode,
  TeamRun,
  TeamRunStatus,
} from './team-types.ts'

interface TeamRunRow {
  team_id: string
  task_id: string | null
  parent_session_id: string
  mode: TeamMode
  goal: string
  status: TeamRunStatus
  created_at_ms: number
  updated_at_ms: number
  finished_at_ms: number | null
}

interface TeamMemberRow {
  team_id: string
  member_id: string
  session_id: string
  profile: TeamMember['profile']
  objective: string
  depends_on_json: string
  status: TeamMemberStatus
  work_dir: string
  route_target: 'local' | 'cloud' | null
  model: string | null
  summary: string | null
  error: string | null
  artifacts_json: string | null
  duration_ms: number | null
  created_at_ms: number
  started_at_ms: number | null
  finished_at_ms: number | null
  updated_at_ms: number
}

interface TeamBoardRow {
  seq: number
  entry_id: string
  team_id: string
  member_id: string
  kind: BoardEntryKind
  title: string
  content: string
  evidence_refs_json: string
  source_trust: SourceTrust
  request_id: string | null
  created_at_ms: number
}

const TEAM_SCHEMA = `
CREATE TABLE IF NOT EXISTS team_runs (
  team_id           TEXT PRIMARY KEY,
  task_id           TEXT,
  parent_session_id TEXT NOT NULL,
  mode              TEXT NOT NULL,
  goal              TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL,
  created_at_ms     INTEGER NOT NULL,
  updated_at_ms     INTEGER NOT NULL,
  finished_at_ms    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_team_runs_parent ON team_runs(parent_session_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_team_runs_status ON team_runs(status);

CREATE TABLE IF NOT EXISTS team_members (
  team_id          TEXT NOT NULL REFERENCES team_runs(team_id) ON DELETE CASCADE,
  member_id        TEXT NOT NULL,
  session_id       TEXT NOT NULL UNIQUE,
  profile          TEXT NOT NULL,
  objective        TEXT NOT NULL,
  depends_on_json  TEXT NOT NULL DEFAULT '[]',
  status           TEXT NOT NULL,
  work_dir         TEXT NOT NULL,
  route_target     TEXT,
  model            TEXT,
  summary          TEXT,
  error            TEXT,
  artifacts_json   TEXT,
  duration_ms      INTEGER,
  created_at_ms    INTEGER NOT NULL,
  started_at_ms    INTEGER,
  finished_at_ms   INTEGER,
  updated_at_ms    INTEGER NOT NULL,
  PRIMARY KEY (team_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id, created_at_ms);

CREATE TABLE IF NOT EXISTS team_board_entries (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id           TEXT NOT NULL UNIQUE,
  team_id            TEXT NOT NULL REFERENCES team_runs(team_id) ON DELETE CASCADE,
  member_id          TEXT NOT NULL,
  kind               TEXT NOT NULL,
  title              TEXT NOT NULL,
  content            TEXT NOT NULL,
  evidence_refs_json TEXT NOT NULL,
  source_trust       TEXT NOT NULL,
  request_id         TEXT,
  created_at_ms      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_board_team ON team_board_entries(team_id, seq);
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_board_request
  ON team_board_entries(team_id, request_id) WHERE request_id IS NOT NULL;
`

function toRun(row: TeamRunRow): TeamRun {
  return {
    teamId: row.team_id,
    ...(row.task_id === null ? {} : { taskId: row.task_id as TeamRun['taskId'] }),
    parentSessionId: row.parent_session_id,
    mode: row.mode,
    goal: row.goal,
    status: row.status,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    ...(row.finished_at_ms === null ? {} : { finishedAtMs: row.finished_at_ms }),
  }
}

function toMember(row: TeamMemberRow): TeamMember {
  return {
    teamId: row.team_id,
    memberId: row.member_id,
    sessionId: row.session_id,
    profile: row.profile,
    objective: row.objective,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    status: row.status,
    workDir: row.work_dir,
    ...(row.route_target === null ? {} : { routeTarget: row.route_target }),
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.error === null ? {} : { error: row.error }),
    ...(row.artifacts_json === null ? {} : { artifacts: JSON.parse(row.artifacts_json) as string[] }),
    ...(row.duration_ms === null ? {} : { durationMs: row.duration_ms }),
    createdAtMs: row.created_at_ms,
    ...(row.started_at_ms === null ? {} : { startedAtMs: row.started_at_ms }),
    ...(row.finished_at_ms === null ? {} : { finishedAtMs: row.finished_at_ms }),
    updatedAtMs: row.updated_at_ms,
  }
}

function toBoardEntry(row: TeamBoardRow): BoardEntry {
  return {
    seq: row.seq,
    entryId: row.entry_id,
    runId: row.team_id,
    branchId: row.member_id,
    kind: row.kind,
    title: row.title,
    content: row.content,
    evidenceRefs: JSON.parse(row.evidence_refs_json) as string[],
    sourceTrust: row.source_trust,
    ...(row.request_id === null ? {} : { requestId: row.request_id }),
    createdAtMs: row.created_at_ms,
  }
}

export class TeamStore {
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec(TEAM_SCHEMA)
  }

  upsertRun(run: TeamRun): void {
    this.db.prepare(
      `INSERT INTO team_runs (
        team_id, task_id, parent_session_id, mode, goal, status,
        created_at_ms, updated_at_ms, finished_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(team_id) DO UPDATE SET
        task_id = excluded.task_id,
        parent_session_id = excluded.parent_session_id,
        mode = excluded.mode,
        goal = excluded.goal,
        status = excluded.status,
        updated_at_ms = excluded.updated_at_ms,
        finished_at_ms = excluded.finished_at_ms`,
    ).run(
      run.teamId,
      run.taskId ?? null,
      run.parentSessionId,
      run.mode,
      run.goal,
      run.status,
      run.createdAtMs,
      run.updatedAtMs,
      run.finishedAtMs ?? null,
    )
  }

  getRun(teamId: string): TeamRun | undefined {
    const row = this.db.prepare('SELECT * FROM team_runs WHERE team_id = ?').get(teamId) as TeamRunRow | undefined
    return row === undefined ? undefined : toRun(row)
  }

  listRuns(limit = 50): TeamRun[] {
    const n = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50
    const rows = this.db.prepare(
      'SELECT * FROM team_runs ORDER BY created_at_ms DESC, team_id DESC LIMIT ?',
    ).all(n) as unknown as TeamRunRow[]
    return rows.map(toRun)
  }

  hasRunForSession(parentSessionId: string): boolean {
    return this.db.prepare('SELECT 1 FROM team_runs WHERE parent_session_id = ? LIMIT 1')
      .get(parentSessionId) !== undefined
  }

  upsertMember(member: TeamMember): void {
    this.db.prepare(
      `INSERT INTO team_members (
        team_id, member_id, session_id, profile, objective, depends_on_json, status,
        work_dir, route_target, model, summary, error, artifacts_json, duration_ms,
        created_at_ms, started_at_ms, finished_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(team_id, member_id) DO UPDATE SET
        session_id = excluded.session_id,
        profile = excluded.profile,
        objective = excluded.objective,
        depends_on_json = excluded.depends_on_json,
        status = excluded.status,
        work_dir = excluded.work_dir,
        route_target = excluded.route_target,
        model = excluded.model,
        summary = excluded.summary,
        error = excluded.error,
        artifacts_json = excluded.artifacts_json,
        duration_ms = excluded.duration_ms,
        started_at_ms = excluded.started_at_ms,
        finished_at_ms = excluded.finished_at_ms,
        updated_at_ms = excluded.updated_at_ms`,
    ).run(
      member.teamId,
      member.memberId,
      member.sessionId,
      member.profile,
      member.objective,
      JSON.stringify(member.dependsOn),
      member.status,
      member.workDir,
      member.routeTarget ?? null,
      member.model ?? null,
      member.summary ?? null,
      member.error ?? null,
      member.artifacts === undefined ? null : JSON.stringify(member.artifacts),
      member.durationMs ?? null,
      member.createdAtMs,
      member.startedAtMs ?? null,
      member.finishedAtMs ?? null,
      member.updatedAtMs,
    )
  }

  getMemberBySession(sessionId: string): TeamMember | undefined {
    const row = this.db.prepare('SELECT * FROM team_members WHERE session_id = ?')
      .get(sessionId) as TeamMemberRow | undefined
    return row === undefined ? undefined : toMember(row)
  }

  listMembers(teamId: string): TeamMember[] {
    const rows = this.db.prepare(
      'SELECT * FROM team_members WHERE team_id = ? ORDER BY created_at_ms ASC, member_id ASC',
    ).all(teamId) as unknown as TeamMemberRow[]
    return rows.map(toMember)
  }

  appendBoardEntry(entry: Omit<BoardEntry, 'seq'>): BoardEntry {
    const res = this.db.prepare(
      `INSERT INTO team_board_entries (
        entry_id, team_id, member_id, kind, title, content,
        evidence_refs_json, source_trust, request_id, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.entryId,
      entry.runId,
      entry.branchId,
      entry.kind,
      entry.title,
      entry.content,
      JSON.stringify(entry.evidenceRefs),
      entry.sourceTrust,
      entry.requestId ?? null,
      entry.createdAtMs,
    )
    return { seq: Number(res.lastInsertRowid), ...entry, evidenceRefs: [...entry.evidenceRefs] }
  }

  getBoardEntryByRequestId(teamId: string, requestId: string): BoardEntry | undefined {
    const row = this.db.prepare(
      'SELECT * FROM team_board_entries WHERE team_id = ? AND request_id = ? LIMIT 1',
    ).get(teamId, requestId) as TeamBoardRow | undefined
    return row === undefined ? undefined : toBoardEntry(row)
  }

  listBoardEntries(
    teamId: string,
    opts?: { afterSeq?: number; kind?: BoardEntryKind; limit?: number; tail?: boolean },
  ): BoardEntry[] {
    const clauses: string[] = ['team_id = ?']
    const params: Array<string | number> = [teamId]
    if (opts?.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      clauses.push('seq > ?')
      params.push(Math.floor(opts.afterSeq))
    }
    if (opts?.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(opts.kind)
    }
    const limit = opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(200, Math.floor(opts.limit))
      : 50
    params.push(limit)
    const tail = opts?.tail === true
    const rows = this.db.prepare(
      `SELECT * FROM team_board_entries WHERE ${clauses.join(' AND ')} ORDER BY seq ${tail ? 'DESC' : 'ASC'} LIMIT ?`,
    ).all(...params) as unknown as TeamBoardRow[]
    const entries = rows.map(toBoardEntry)
    return tail ? entries.reverse() : entries
  }

  countBoardEntries(teamId: string): number {
    const row = this.db.prepare('SELECT COUNT(*) c FROM team_board_entries WHERE team_id = ?')
      .get(teamId) as { c: number }
    return row.c
  }

  recoverInterruptedOnStartup(nowMs: number): void {
    this.db.prepare(
      `UPDATE team_runs
       SET status = 'interrupted',
           finished_at_ms = COALESCE(finished_at_ms, ?),
           updated_at_ms = ?
       WHERE status = 'running'`,
    ).run(nowMs, nowMs)
    this.db.prepare(
      `UPDATE team_members
       SET status = 'interrupted',
           finished_at_ms = COALESCE(finished_at_ms, ?),
           updated_at_ms = ?
       WHERE status IN ('queued', 'running')`,
    ).run(nowMs, nowMs)
  }
}
