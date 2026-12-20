/**
 * preload：contextBridge 暴露给渲染进程的全部 API。
 * 渲染进程拿不到 Node，只能走这几个入口。
 */
'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('voidia', {
  /** 发一句话（可选附件数组；/命令也走这里，服务端解析）。 */
  send(text, attachments) { ipcRenderer.send('voidia:send', text, attachments) },
  /** 审批应答：callId 必须与 approval.request 的逐字一致。 */
  answer(callId, allow) { ipcRenderer.send('voidia:answer', callId, allow) },
  /** 只读结构化查询（草案协议）：结果以 type:'query.result' 推送回来，按 id 对应。 */
  query(id, what, args) { ipcRenderer.send('voidia:query', { id, what, args }) },
  /** 玻璃盒直操（owner/mutate）：结果以 type:'owner/mutate.result' 推送回来，按 id 对应；另有 state/patch 广播。 */
  mutate(id, op, args) { ipcRenderer.send('voidia:mutate', { id, op, args }) },
  /** 中止当前回合（协议 abort，不是 /cancel）。 */
  abort() { ipcRenderer.send('voidia:abort') },
  /** 标题栏系统按钮配色（随人格视图切换）：{ color, symbolColor }。 */
  chrome(c) { ipcRenderer.send('voidia:chrome', c) },
  /** 重启 chat:serve（模型后端切换后生效）。主进程负责杀旧进程 + 用完整 env 拉新的。 */
  restartServe() { return ipcRenderer.invoke('voidia:serve-restart') },
  /** Electron 45 拖拽文件真实磁盘路径读取（替代已移除的 File.path）。 */
  getPathForFile(file) {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') return webUtils.getPathForFile(file) || ''
    } catch { /* 非 File 对象或无磁盘路径 */ }
    return typeof file?.path === 'string' ? file.path : ''
  },
  /** 打开系统文件选择器并导入至工作区（工作区内原路径引用，外部落盘 .voidia-inbox）。 */
  pickFiles(opts) { return ipcRenderer.invoke('voidia:pick-files', opts) },
  /** 打开系统文件/目录选择器用于一键导入外部文献库（mode: 'file' | 'directory'）。 */
  pickKbTarget(mode) { return ipcRenderer.invoke('voidia:pick-kb-target', mode) },
  /** 将一组本地文件路径暂存到工作区（供拖拽文件使用）。 */
  stageFiles(paths, opts) { return ipcRenderer.invoke('voidia:stage-files', { paths, ...(opts ?? {}) }) },
  /** 将剪贴板粘贴的图片（base64）安全落盘到 .voidia-inbox 并返回元数据与缩略图。 */
  saveClipboardImage(payload) { return ipcRenderer.invoke('voidia:save-clipboard-image', payload) },
  /** 列举工作区目录或按关键字检索。 */
  previewTrash(items) { return ipcRenderer.invoke('voidia:trash-preview',items) },
  commitTrash(token) { return ipcRenderer.invoke('voidia:trash-commit',token) },
  projects() { return ipcRenderer.invoke('voidia:projects') },
  initProjectGit(name) { return ipcRenderer.invoke('voidia:project-init', name) },
  projectGit(name) { return ipcRenderer.invoke('voidia:project-git', name) },
  projectNew() { return ipcRenderer.invoke('voidia:project-new') },
  listWorkspace(relPath, opts) { return ipcRenderer.invoke('voidia:workspace-list', { relPath, ...(opts ?? {}) }) },
  /** 只读预览工作区文件（MD / CSV / JSON / 代码 / 图片 / PDF·DOCX·XLSX 结构）。 */
  previewWorkspaceFile(relPath) { return ipcRenderer.invoke('voidia:workspace-preview', relPath) },
  /** 在系统默认程序打开或在资源管理器定位工作区内路径（mode: 'open' | 'reveal'）。 */
  openWorkspacePath(relPath, mode) { return ipcRenderer.invoke('voidia:workspace-open', { relPath, mode }) },
  /** 通知主进程：onPush 已订阅，可以补发缓冲的推送。 */
  ready() { ipcRenderer.send('voidia:ready') },
  /** 订阅服务端推送（event / approval.request / status / error / desktop-action）。返回退订函数。 */
  onPush(cb) {
    const handler = (_e, push) => cb(push)
    ipcRenderer.on('voidia:push', handler)
    return () => ipcRenderer.removeListener('voidia:push', handler)
  },
})
