export interface TailWireMessage {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool' | 'developer'
  content: unknown
  source?: unknown
  reasoningContent?: string
  toolCalls?: Array<{ callId: string; name: string; arguments: Record<string, unknown> }>
  toolCallId?: string
  toolName?: string
}

const KNOWN_TAIL_SECTION_HEADERS = [
  '[当前任务工作台]',
  '[运行仪表盘]',
  '[防空转提示]',
  '[探索黑板]',
  '[探索状态]',
  '[任务提醒]',
  '[voidia-intent]',
  '[方法论参考]',
  '[技能]',
  '[可以提起的旧事]',
  '[表达基调]',
] as const

const WORKBENCH_DYNAMIC_PREFIXES = [
  '返工指令:',
  '进度提醒:',
  '收尾提醒:',
  '下一收尾动作:',
  '待声明完成:',
  '待提交验收:',
  '收尾纪律:',
  '诚实停工收口:',
  '探索建议(',
] as const

function extractTailText(msg: unknown): string {
  const content = (msg as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (
      part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''
    ))
    .join('\n')
    .trim()
}

function detectTailSectionKey(block: string): string {
  const firstLine = block.split(/\r?\n/, 1)[0]?.trim() ?? ''
  if (firstLine.startsWith('[系统态势]')) return '__coalesce_header__'
  for (const header of KNOWN_TAIL_SECTION_HEADERS) {
    if (firstLine.startsWith(header)) return header
  }
  const tag = firstLine.match(/^(\[[^\]\r\n]{1,32}\])/)?.[1]
  return tag ?? '__other__'
}

function splitTailSections(tailMessages: readonly unknown[]): Array<{ key: string; text: string }> {
  const sections: Array<{ key: string; text: string }> = []
  for (const msg of tailMessages) {
    const raw = extractTailText(msg)
    if (raw === '') continue
    const blocks = raw.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)
    let current: { key: string; text: string } | undefined
    for (const block of blocks) {
      const key = detectTailSectionKey(block)
      if (key === '__coalesce_header__') continue
      if (key !== '__other__') {
        if (current !== undefined) sections.push(current)
        current = { key, text: block }
      } else if (current !== undefined) {
        current.text = `${current.text}\n\n${block}`
      } else {
        sections.push({ key: '__other__', text: block })
      }
    }
    if (current !== undefined) sections.push(current)
  }
  return sections
}

interface WorkbenchSnapshot {
  taskPhaseLine: string
  evidencePart: string
  outputsLine: string
  resumeNextLine: string
  openItemsLine: string
  blockedLine: string
  rejectionLine: string
  reviewLine: string
  dynamicNotices: Set<string>
}

function parseWorkbenchSection(text: string): {
  snap: WorkbenchSnapshot
  rawDynamicNotices: Array<{ norm: string; line: string }>
} {
  let taskPhaseLine = ''
  let evidencePart = ''
  let outputsLine = ''
  let resumeNextLine = ''
  let openItemsLine = ''
  let blockedLine = ''
  let rejectionLine = ''
  let reviewLine = ''
  const dynamicNotices = new Set<string>()
  const rawDynamicNotices: Array<{ norm: string; line: string }> = []

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('[当前任务工作台]')) continue
    if (line.startsWith('任务:')) taskPhaseLine = line
    else if (line.startsWith('账本进度:')) {
      const pipeIdx = line.indexOf('|')
      evidencePart = pipeIdx >= 0 ? line.slice(pipeIdx + 1).trim() : line
    } else if (line.startsWith('工作区已有产物:')) outputsLine = line
    else if (line.startsWith('续做起点:')) resumeNextLine = line
    else if (line.startsWith('未关闭项:')) openItemsLine = line
    else if (line.startsWith('当前阻塞:')) blockedLine = line
    else if (line.startsWith('上次驳回:')) rejectionLine = line
    else if (line.startsWith('已登记 30 秒审查面:')) reviewLine = line
    else if (WORKBENCH_DYNAMIC_PREFIXES.some((p) => line.startsWith(p))) {
      const norm = line.replace(/已执行\s*\d+\s*步/g, '已执行 N 步').trim()
      dynamicNotices.add(norm)
      rawDynamicNotices.push({ norm, line })
    }
  }
  return {
    snap: {
      taskPhaseLine, evidencePart, outputsLine, resumeNextLine,
      openItemsLine, blockedLine, rejectionLine, reviewLine, dynamicNotices,
    },
    rawDynamicNotices,
  }
}

/**
 * Pure append-only Turn tail delta compiler (Zone 3):
 * - Step 1 emits the initial coalesced tail verbatim and captures the baseline.
 * - Step 2..N emits only substantive state transitions (phase change, new evidence/outputs,
 *   blocking/rejection, anti-loop notice, silent-progress reminder, or changed reference
 *   sections) while suppressing repeated static discipline and pure step-counter churn.
 * - Emits `[]` (0 bytes appended) when nothing substantive changed.
 */
export class TurnTailDeltaTracker {
  #initialized = false
  #workbench?: WorkbenchSnapshot
  #seenSections = new Map<string, string>()
  #deltaCounter = 0

  reset(): void {
    this.#initialized = false
    this.#workbench = undefined
    this.#seenSections.clear()
    this.#deltaCounter = 0
  }

  extract(tailMessages: readonly unknown[]): TailWireMessage[] {
    if (tailMessages.length === 0) return []
    const sections = splitTailSections(tailMessages)

    if (!this.#initialized) {
      this.#initialized = true
      for (const sec of sections) {
        if (sec.key === '[当前任务工作台]') {
          this.#workbench = parseWorkbenchSection(sec.text).snap
        } else if (sec.key !== '[防空转提示]' && sec.key !== '[运行仪表盘]') {
          this.#seenSections.set(sec.key, sec.text)
        }
      }
      return tailMessages as TailWireMessage[]
    }

    const deltas: string[] = []
    for (const sec of sections) {
      if (sec.key === '[当前任务工作台]') {
        const { snap, rawDynamicNotices } = parseWorkbenchSection(sec.text)
        const prev = this.#workbench
        if (prev === undefined) {
          this.#workbench = snap
          deltas.push(sec.text)
          continue
        }
        const changedLines: string[] = []
        if (snap.taskPhaseLine !== '' && snap.taskPhaseLine !== prev.taskPhaseLine) changedLines.push(snap.taskPhaseLine)
        if (snap.evidencePart !== '' && snap.evidencePart !== prev.evidencePart) changedLines.push(`证据进度: ${snap.evidencePart}`)
        if (snap.outputsLine !== '' && snap.outputsLine !== prev.outputsLine) changedLines.push(snap.outputsLine)
        if (snap.resumeNextLine !== '' && snap.resumeNextLine !== prev.resumeNextLine) changedLines.push(snap.resumeNextLine)
        if (snap.openItemsLine !== '' && snap.openItemsLine !== prev.openItemsLine) changedLines.push(snap.openItemsLine)
        if (snap.blockedLine !== '' && snap.blockedLine !== prev.blockedLine) changedLines.push(snap.blockedLine)
        if (snap.rejectionLine !== '' && snap.rejectionLine !== prev.rejectionLine) changedLines.push(snap.rejectionLine)
        if (snap.reviewLine !== '' && snap.reviewLine !== prev.reviewLine) changedLines.push(snap.reviewLine)
        const mergedNotices = new Set(prev.dynamicNotices)
        for (const item of rawDynamicNotices) {
          if (!prev.dynamicNotices.has(item.norm)) {
            changedLines.push(item.line)
            mergedNotices.add(item.norm)
          }
        }
        this.#workbench = { ...snap, dynamicNotices: mergedNotices }
        if (changedLines.length > 0) {
          deltas.push(['[当前任务工作台更新]', ...changedLines].join('\n'))
        }
        continue
      }

      if (sec.key === '[防空转提示]') {
        deltas.push(sec.text)
        continue
      }

      if (sec.key === '[运行仪表盘]') {
        if (sec.text.includes('进度提示:')) {
          const prevMeter = this.#seenSections.get(sec.key)
          const reminderLine = sec.text
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.includes('进度提示:'))
          if (reminderLine && reminderLine !== prevMeter) {
            this.#seenSections.set(sec.key, reminderLine)
            deltas.push(reminderLine)
          }
        }
        continue
      }

      const prevText = this.#seenSections.get(sec.key)
      if (prevText !== sec.text) {
        this.#seenSections.set(sec.key, sec.text)
        deltas.push(sec.text)
      }
    }

    if (deltas.length === 0) return []
    this.#deltaCounter += 1
    return [{
      id: `ephemeral-delta-${this.#deltaCounter}`,
      role: 'user',
      content: [{
        type: 'text',
        text: `[系统态势更新]（宿主实时增量，非用户发言）\n\n${deltas.join('\n\n')}`,
      }],
      source: { kind: 'user' },
    }]
  }
}
