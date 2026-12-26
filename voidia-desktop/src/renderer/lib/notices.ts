export type NoticeTone = 'info' | 'success' | 'warn' | 'error'

export interface NoticeAction {
  key: string
  label: string
}

export interface NoticeItem {
  id: string
  text: string
  tone: NoticeTone
  at: number
  action?: NoticeAction
}

export const MAX_NOTICES = 3

const ERROR_PATTERN = /(失败|错误|无法|不可用|断开|拒绝|不能|无效|未找到|超限|已移动|已取消|已变化|未应用|未定位|未打开)/
const WARN_PATTERN = /(请先|请等待|请确认|请核对|尚未|提醒|需关注|请稍候|请稍后|服务忙)/
const SUCCESS_PATTERN = /(^已(保存|恢复|加入|复制|创建|钉上|切到|更新|完成|移除|撤销|收起|归档|添加)|已恢复|已保存|已加入|已复制)/

export function inferNoticeTone(text: string): NoticeTone {
  const s = text.trim()
  if (!s) return 'info'
  if (ERROR_PATTERN.test(s)) return 'error'
  if (SUCCESS_PATTERN.test(s)) return 'success'
  if (WARN_PATTERN.test(s)) return 'warn'
  return 'info'
}

export function noticeDurationMs(tone: NoticeTone, hasAction = false): number {
  const base = tone === 'error' ? 8000 : tone === 'warn' ? 6500 : 5000
  return hasAction ? Math.max(base, 7500) : base
}

let seq = 0

export function pushNotice(
  queue: readonly NoticeItem[],
  rawText: string,
  tone?: NoticeTone,
  now = Date.now(),
  action?: NoticeAction,
): NoticeItem[] {
  const text = rawText.trim()
  if (!text) return [...queue]
  const resolvedTone = tone ?? inferNoticeTone(text)
  const existing = queue.find((item) => item.text === text)
  const rest = queue.filter((item) => item.text !== text)
  const next: NoticeItem = {
    id: existing?.id ?? `notice-${now}-${++seq}`,
    text,
    tone: resolvedTone,
    at: now,
    ...(action ? { action } : {}),
  }
  return [next, ...rest].slice(0, MAX_NOTICES)
}

export function dismissNotice(queue: readonly NoticeItem[], id: string): NoticeItem[] {
  return queue.filter((item) => item.id !== id)
}

export function pruneExpiredNotices(queue: readonly NoticeItem[], now = Date.now()): NoticeItem[] {
  return queue.filter((item) => item.at + noticeDurationMs(item.tone, !!item.action) > now)
}
