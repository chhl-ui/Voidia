/**
 * preload：contextBridge 暴露给渲染进程的全部 API。
 * 渲染进程拿不到 Node，只能走这几个入口。
 */

import { contextBridge, ipcRenderer, webUtils } from 'electron'

// An about:blank reference window never receives the desktop bridge.
if (location.protocol==='file:') contextBridge.exposeInMainWorld('voidia', {
  boardScope: process.argv.find(arg=>arg.startsWith('--voidia-board-scope='))?.split('=')[1],
  canvasBenchMode: process.argv.includes('--voidia-canvas-bench'),
  quickState(value){ipcRenderer.send('companion:state',value)},
  quickHotkey(){return ipcRenderer.invoke('companion:hotkey')},
  showQuick(){ipcRenderer.send('companion:toggle')},
  alertDue(n){ipcRenderer.send('companion:alert',n)},
  onQuick(cb){
    const handler=async (_event,id,req)=>{
      try{ipcRenderer.send('companion:result',id,await cb(req))}
      catch(e){ipcRenderer.send('companion:result',id,{ok:false,message:e.message||'操作失败'})}
    }
    ipcRenderer.on('companion:request',handler)
    return ()=>ipcRenderer.removeListener('companion:request',handler)
  },
  /** 发一句话（可选附件数组；/命令也走这里，服务端解析）。 */
  send(text, attachments) { ipcRenderer.send('voidia:send', text, attachments) },
  /** 等待服务端接收消息或完成命令，失败时返回原因。 */
  submit(text, attachments, opts) { return ipcRenderer.invoke('voidia:submit', text, attachments, opts) },
  /** 运行中插话纠偏（v2.2 turn.steer）。 */
  steer(text) { return ipcRenderer.invoke('voidia:steer', text) },
  /** 从已 completed 节点创建分支（v2.2 session.fork）。 */
  forkSession(req) { return ipcRenderer.invoke('voidia:session-fork', req) },
  /** 读取会话 DAG 拓扑与短预览（v2.2 session.graph）。 */
  sessionGraph(req) { return ipcRenderer.invoke('voidia:session-graph', req) },
  /** 按字节预算分页读取节点正文与工具载荷（v2.2 session.bodies）。 */
  sessionBodies(req) { return ipcRenderer.invoke('voidia:session-bodies', req) },
  /** 将支线结论（<=500 字）回流到目标分支（v2.2 branch.synthesize）。 */
  synthesizeBranch(req) { return ipcRenderer.invoke('voidia:branch-synthesize', req) },
  /** 读取当前 Owner v2 服务端协商能力码。 */
  serverCapabilities() { return ipcRenderer.invoke('voidia:server-capabilities') },
  /** 读取空间画布布局与连线（v2.2 canvas.layout.get）。 */
  canvasLayoutGet(req) { return ipcRenderer.invoke('voidia:canvas-layout-get', req) },
  /** 批量增量更新空间画布布局与连线（v2.2 canvas.layout.patch）。 */
  canvasLayoutPatch(req) { return ipcRenderer.invoke('voidia:canvas-layout-patch', req) },
  /** 重置空间画布位置/视角/全部（v2.2 canvas.layout.reset）。 */
  canvasLayoutReset(req) { return ipcRenderer.invoke('voidia:canvas-layout-reset', req) },
  /** 磁盘漂移三选一裁定与只读分叉升级（v2.2 branch.drift.resolve）。 */
  resolveBranchDrift(req) { return ipcRenderer.invoke('voidia:branch-drift-resolve', req) },
  /** 回收写分叉独立 Git Worktree 并返回 diff 摘要（v2.2 branch.worktree.cleanup）。 */
  cleanupBranchWorktree(req) { return ipcRenderer.invoke('voidia:branch-worktree-cleanup', req) },
  /** 查询 M5-3 血缘与画布钉住节点的实效/失效状态（v2.2 lineage.impact）。 */
  lineageImpact(req) { return ipcRenderer.invoke('voidia:lineage-impact', req) },
  /** 在 .voidia-lineage/ 隔离副本执行所有者显式命令并对比数值 Diff（v2.2 lineage.recompute）。 */
  lineageRecompute(req) { return ipcRenderer.invoke('voidia:lineage-recompute', req) },
  /** 在只读守卫下起草 2–4 张虚线方案草案卡（v2.2 draft.propose）。 */
  draftPropose(req) { return ipcRenderer.invoke('voidia:draft-propose', req) },
  /** 确认并展开指定草案卡到执行分支（v2.2 draft.confirm）。 */
  draftConfirm(req) { return ipcRenderer.invoke('voidia:draft-confirm', req) },
  /** 驳回指定待确认草案卡（零副作用，v2.2 draft.dismiss）。 */
  draftDismiss(req) { return ipcRenderer.invoke('voidia:draft-dismiss', req) },
  /** 审批应答：callId 必须与 approval.request 的逐字一致；decision 支持 4 选 1 或旧布尔值。 */
  answer(callId, decision, options) { ipcRenderer.send('voidia:answer', callId, decision, options) },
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
  createProject(name) { return ipcRenderer.invoke('voidia:project-create', name) },
  initProjectGit(name) { return ipcRenderer.invoke('voidia:project-init', name) },
  projectGit(name) { return ipcRenderer.invoke('voidia:project-git', name) },
  projectNew() { return ipcRenderer.invoke('voidia:project-new') },
  listWorkspace(relPath, opts) { return ipcRenderer.invoke('voidia:workspace-list', { relPath, ...(opts ?? {}) }) },
  projectFile(req) { return ipcRenderer.invoke('voidia:project-file',req) },
  changeWorkspace(req) { return ipcRenderer.invoke('voidia:workspace-change', req) },
  previewWorkspaceFile(relPath, evidence=false) { return ipcRenderer.invoke('voidia:workspace-preview', relPath, evidence) },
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
