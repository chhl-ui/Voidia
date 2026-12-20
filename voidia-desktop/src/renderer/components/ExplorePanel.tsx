import { useState, type JSX } from 'react'
import type { Mutate } from '../lib/workspace'
import { extractTombstoneLines } from '../lib/canvasLayout'
import { RelayProgress } from './RelayProgress'

const BRANCH_STATUS: Record<string, string> = {
  running: '运行中', completed: '已完成', pruned: '已剪枝', failed: '失败', blocked: '受阻', interrupted: '已中断', pending: '待运行', queued: '排队中',
}

function fmtUsd(v: unknown): string {
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  return '$' + (n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2))
}

function SectionTitle({ zh, count }: { zh: string; count: string }): JSX.Element {
  return <div className="section-head"><h2>{zh}</h2><span className="muted">{count}</span></div>
}

/** 探索面板（Stage 3 可直操）：探索运行（分支 Steer/Prune/Promote + ≤5 行墓碑 + 黑板）+ 专才编队 + 后台作业。 */
export function ExplorePanel({
  data,
  mutate,
  notify,
}: {
  data: Record<string, any>
  mutate?: Mutate
  notify?: (msg: string) => void
}): JSX.Element {
  const runsData = data.runs
  const teamsData = data.teams
  const bgData = data.background
  const runs: any[] = runsData && !runsData.__error && Array.isArray(runsData.runs) ? runsData.runs : []
  const teams: any[] = teamsData && !teamsData.__error && Array.isArray(teamsData.teams) ? teamsData.teams : []
  const jobs: any[] = bgData && !bgData.__error && Array.isArray(bgData.jobs)
    ? [...bgData.jobs].sort((a, b) => b.createdAtMs - a.createdAtMs) : []

  const [steerInputs, setSteerInputs] = useState<Record<string, string>>({})
  const [promoteDraft, setPromoteDraft] = useState<Record<string, { sourcePath: string; destRelPath: string }>>({})
  const [busyKey, setBusyKey] = useState('')

  const execOp = (key: string, op: 'run.steer' | 'run.prune' | 'run.promote', args: Record<string, unknown>, okMsg: string) => {
    if (!mutate || busyKey) return
    setBusyKey(key)
    mutate(op, args, (err) => {
      setBusyKey('')
      if (err) notify?.(err)
      else notify?.(okMsg)
    })
  }

  return (
    <div className="explore-sections">
      <section className="stack">
        <SectionTitle zh="探索运行" count={runsData?.__error ? '查询失败' : runsData ? `${runs.length} 个` : '…'} />
        {runsData === undefined ? (
          <div className="empty">正在读取探索运行…</div>
        ) : runsData.__error ? (
          <div className="empty">探索运行查询失败：{String(runsData.__error.message ?? runsData.__error)}</div>
        ) : runs.length === 0 ? (
          <div className="empty">当前没有探索运行。</div>
        ) : runs.map((item, i) => {
          const run = item?.run ?? {}
          const runId = String(run?.runId ?? '')
          const branches: any[] = Array.isArray(item?.branches) ? item.branches : []
          const tombstones: any[] = Array.isArray(item?.tombstones) ? item.tombstones : []
          const board: any[] = Array.isArray(item?.boardEntries) ? item.boardEntries : []
          const manifest: any[] = Array.isArray(item?.integration?.artifactManifest) ? item.integration.artifactManifest : []
          const maxCost = Number(run?.budget?.maxTotalCostUsd)
          return (
            <article key={runId || i} className="box">
              <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
                <span className="text-ink-3">{runId || '—'}</span>
                <span className="tag text-ink-2">{String(run?.phase ?? '—').toUpperCase()}</span>
                <span className="text-ink-3">任务 {String(run?.taskId ?? '—')}</span>
                <span className="ml-auto tabular-nums text-ink-2">已用 {fmtUsd(run?.spentUsd)}{Number.isFinite(maxCost) && maxCost > 0 ? ` / ${fmtUsd(maxCost)}` : ''}</span>
              </div>
              <h3 className="mt-1 text-[15px] font-bold text-ink">{String(run?.goal ?? '（未命名运行）')}</h3>
              <div className="mt-2.5 flex flex-col gap-2">
                {branches.map((b, j) => {
                  const bid = String(b?.branchId ?? '')
                  const key = `${runId}:${bid}`
                  const st = String(b?.status ?? '')
                  const activeBranch = st === 'queued' || st === 'running' || st === 'pending'
                  const candidateArtifacts = manifest.filter((a) => !a.branchId || a.branchId === bid)
                  const pDraft = promoteDraft[key] ?? {
                    sourcePath: String(candidateArtifacts[0]?.path ?? candidateArtifacts[0]?.sourcePath ?? ''),
                    destRelPath: String(candidateArtifacts[0]?.relPath ?? ''),
                  }
                  return (
                    <div key={bid || j} className="border-l-2 border-line-strong bg-surface-2 px-3 py-2">
                      <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.05em]">
                        <span className="text-ink-3">{bid || '—'}</span>
                        <span className="text-ink-2">{String(b?.role ?? '—')}</span>
                        <span className={`border px-1.5 ${st === 'running' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>
                          {BRANCH_STATUS[st] ?? (st || '—')}
                        </span>
                        {b?.errorCode ? <span className="text-ink-3">错误 {String(b.errorCode)}</span> : null}
                      </div>
                      <div className="mt-0.5 text-[14px] text-ink">
                        <b className="text-[13px] font-normal text-ink-2">{String(b?.angle ?? '—')}</b>
                        {b?.falsificationCriterion ? <span className="text-ink-3"> · 证伪：{String(b.falsificationCriterion)}</span> : null}
                      </div>
                      {b?.summary ? <div className="mt-0.5 text-[14px] text-ink-2">{String(b.summary)}</div> : null}

                      {mutate && activeBranch && runId && bid && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <input
                            value={steerInputs[key] ?? ''}
                            onChange={(e) => setSteerInputs((prev) => ({ ...prev, [key]: e.target.value }))}
                            placeholder="引导指令（Steer）…"
                            className="border border-line bg-surface px-2 py-0.5 text-[12px] flex-1 min-w-[160px]"
                          />
                          <button
                            type="button"
                            className="btn-sm"
                            disabled={!!busyKey || !(steerInputs[key] ?? '').trim()}
                            onClick={() => {
                              const instruction = (steerInputs[key] ?? '').trim()
                              if (!instruction) return
                              execOp(`steer:${key}`, 'run.steer', { runId, branchId: bid, instruction }, `已引导 ${bid}`)
                              setSteerInputs((prev) => ({ ...prev, [key]: '' }))
                            }}
                          >
                            引导 (Steer)
                          </button>
                          <button
                            type="button"
                            className="btn-sm"
                            disabled={!!busyKey}
                            onClick={() => execOp(`prune:${key}`, 'run.prune', { runId, branchId: bid, reason: 'owner pruned from ExplorePanel' }, `已剪枝 ${bid}`)}
                          >
                            剪枝 (Prune)
                          </button>
                        </div>
                      )}

                      {mutate && st === 'completed' && candidateArtifacts.length > 0 && runId && bid && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px]">
                          <input
                            value={pDraft.sourcePath}
                            onChange={(e) => setPromoteDraft((prev) => ({ ...prev, [key]: { ...pDraft, sourcePath: e.target.value } }))}
                            placeholder="候选产物 sourcePath"
                            className="border border-line bg-surface px-2 py-0.5 flex-1 min-w-[140px]"
                          />
                          <input
                            value={pDraft.destRelPath}
                            onChange={(e) => setPromoteDraft((prev) => ({ ...prev, [key]: { ...pDraft, destRelPath: e.target.value } }))}
                            placeholder="目标相对路径 destRelPath（可选）"
                            className="border border-line bg-surface px-2 py-0.5 min-w-[140px]"
                          />
                          <button
                            type="button"
                            className="btn-sm"
                            disabled={!!busyKey || !pDraft.sourcePath.trim()}
                            onClick={() => execOp(
                              `promote:${key}`,
                              'run.promote',
                              {
                                runId,
                                branchId: bid,
                                sourcePath: pDraft.sourcePath.trim(),
                                ...(pDraft.destRelPath.trim() ? { destRelPath: pDraft.destRelPath.trim() } : {}),
                              },
                              `已晋升 ${bid} 产物`,
                            )}
                          >
                            晋升产物 (Promote)
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {tombstones.length > 0 && (
                <div className="mt-3" data-testid="explore-tombstones">
                  <div className="text-[12px] text-ink-3">失败 / 证伪墓碑（保留作负结果对照）</div>
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {tombstones.map((tb, idx) => {
                      const lines = extractTombstoneLines(tb)
                      return (
                        <div key={String(tb?.tombstoneId ?? idx)} className="border-l-2 border-[#b3261e] bg-[#fdf5f4] px-3 py-1.5 text-[12px]">
                          <div className="flex flex-wrap items-center gap-2 text-ink-3">
                            <b className="text-[#8a1c17]">{String(tb?.branchId ?? '—')}</b>
                            <span>{String(tb?.outcome ?? 'failed')}</span>
                            {tb?.sourceTrust && <span>{String(tb.sourceTrust)}</span>}
                            {tb?.falsificationCriterion && <span>证伪：{String(tb.falsificationCriterion)}</span>}
                          </div>
                          {lines.map((line, li) => (
                            <div key={li} className="text-ink-2 leading-snug">{line}</div>
                          ))}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {board.length > 0 ? (
                <div className="mt-3">
                  <div className="text-[12px] text-ink-3">黑板</div>
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {board.map((e, k) => (
                      <div key={String(e?.entryId ?? k)} className="border border-line bg-surface px-3 py-1.5">
                        <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
                          <span>#{String(e?.seq ?? k + 1)}</span>
                          <span>{String(e?.kind ?? '—')}</span>
                          {e?.sourceTrust ? <span className={e.sourceTrust === 'external' ? 'text-accent' : ''}>{String(e.sourceTrust)}</span> : null}
                          {e?.branchId ? <span>{String(e.branchId)}</span> : null}
                        </div>
                        <div className="mt-0.5 text-[14px] font-bold text-ink">{String(e?.title ?? '—')}</div>
                        {e?.content ? <div className="mt-0.5 text-[14px] text-ink-2">{String(e.content)}</div> : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </article>
          )
        })}
      </section>

      <section className="stack">
        <SectionTitle zh="专才编队" count={teamsData?.__error ? '查询失败' : teamsData ? `${teams.length} 个` : '…'} />
        {teamsData === undefined ? (
          <div className="empty">正在读取专才编队…</div>
        ) : teamsData.__error ? (
          <div className="empty">编队查询失败：{String(teamsData.__error.message ?? teamsData.__error)}</div>
        ) : teams.length === 0 ? (
          <div className="empty">当前没有专才编队记录。</div>
        ) : (
          <div className="flex flex-col gap-2">
            {teams.map((tm, idx) => (
              <article key={String(tm?.teamId ?? idx)} className="box">
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-3">
                  <b className="text-ink">{String(tm?.teamId ?? '—')}</b>
                  <span className="tag">{String(tm?.status ?? '—').toUpperCase()}</span>
                  <span>成员 {Array.isArray(tm?.members) ? tm.members.length : 0}</span>
                  <span>黑板 {Number(tm?.boardCount ?? 0)} 条</span>
                </div>
                {Array.isArray(tm?.members) && tm.members.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5 text-[12px]">
                    {tm.members.map((m: any, mi: number) => (
                      <span key={String(m?.memberId ?? mi)} className="border border-line bg-surface-2 px-2 py-0.5">
                        {String(m?.role ?? m?.memberId ?? 'member')} · {String(m?.status ?? '—')}
                      </span>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="stack">
        <SectionTitle zh="后台作业" count={bgData?.__error ? '查询失败' : bgData ? `${jobs.length} 个` : '…'} />
        {bgData === undefined ? (
          <div className="empty">正在读取后台作业…</div>
        ) : bgData.__error ? (
          <div className="empty">后台作业查询失败：{String(bgData.__error.message ?? bgData.__error)}</div>
        ) : jobs.length === 0 ? (
          <div className="empty">当前没有后台作业。</div>
        ) : (
          <div className="flex flex-col gap-2">
            {jobs.map((j, i) => (
              j.relay ? <article key={j.jobId} className="box">
                <h3 className="mb-2">长程接力 <small>· {j.jobId}</small></h3>
                <RelayProgress job={j} />
              </article> :
                <article key={String(j?.jobId ?? i)} className="border border-line bg-surface px-4 py-2.5">
                  <div className="flex flex-wrap items-center gap-2 text-[12px] tracking-[0.06em]">
                    <span className="text-ink-3">{String(j?.jobId ?? '—')}</span>
                    <span className={`border px-1.5 ${j?.status === 'blocked' ? 'border-accent text-accent' : 'border-line-strong text-ink-2'}`}>{BRANCH_STATUS[String(j?.status ?? '')] ?? String(j?.status ?? '—')}</span>
                    <span className="text-ink-3">任务 {String(j?.taskId ?? '—')}</span>
                  </div>
                  <p className="mt-1 text-[14px] text-ink">{String(j?.prompt ?? '—')}</p>
                  {j?.actionCard ? (
                    <div className="mt-1 text-[13px] text-ink-2">
                      <span className="text-[12px] text-ink-3">{String(j.actionCard.tool ?? '—')} · </span>{String(j.actionCard.reason ?? '')}
                    </div>
                  ) : null}
                </article>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}
