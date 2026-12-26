// Keep the original workspace-scoped keys so existing assignments and shelves survive the upgrade.
const key = (root,id) => JSON.stringify(['prts.projects.v1',root,id])
function readProject(storage,root,id) {
  return storage.getItem(key(root,id)) || ''
}
function saveProject(storage,root,id,name) {
  storage.setItem(key(root,id),name)
}
function groupSessions(names,sessions,lookup) {
  const groups = new Map([...names,''].map(name=>[name,{name,sessions:[]}]))
  for (const s of sessions) (groups.get(lookup(s.sessionId)) || groups.get('')).sessions.push(s)
  return [...groups.values()]
}
const shelfKey = (root,id) => JSON.stringify(['prts.sessionShelf.v1',root,id])
function sessionShelf(storage,root,id) {
  const value = storage.getItem(shelfKey(root,id))
  return value === 'archive' || value === 'trash' ? value : 'active'
}
function moveSession(storage,root,id,value) {
  if (!['active','archive','trash'].includes(value)) throw Error('未知会话状态')
  storage.setItem(shelfKey(root,id),value)
}
const projectKey = (root,name) => JSON.stringify(['voidia.projectShelf.v1',root,name])
function moveProject(storage,root,name,target) {
  if (!root || !name || !['active','archive','trash'].includes(target)) throw Error('无效的项目操作')
  storage.setItem(projectKey(root,name),target)
}
function projectShelves(storage,root,names,sessions) {
  const shelves = {active:[], archive:[], trash:[]}
  for (const {name,sessions:items} of groupSessions(names,sessions,id=>root ? readProject(storage,root,id) : '')) {
    const value = name && storage.getItem(projectKey(root,name))
    const state = value === 'archive' || value === 'trash' ? value : 'active'
    const rows = {active:[], archive:[], trash:[]}
    // Only ordinary sessions follow the project. Keep individual decisions intact.
    for (const item of items) {
      const own = root ? sessionShelf(storage,root,item.sessionId) : 'active'
      rows[own === 'active' ? state : own].push(item)
    }
    for (const id of Object.keys(rows)) {
      if (state === id || rows[id].length) shelves[id].push({name,state,sessions:rows[id]})
    }
  }
  return shelves
}
export interface SessionRow {
  sessionId:string
  title?:string
  preview?:string
  turnCount?:number
  lastModifiedMs?:number
  live?:boolean
  resumable?:boolean
}

// Keep the server's recency order across projects. Archived projects can hide live sessions too.
export function activeWorkspace(storage:Storage, root:string, names:string[], sessions:SessionRow[]) {
  const groups = projectShelves(storage,root,names,sessions).active
  const projectById = new Map<string,string>()
  for (const group of groups) {
    for (const row of group.sessions) projectById.set(row.sessionId,group.name)
  }
  const projectNames:string[]=groups.map(g=>g.name).filter(Boolean)
  return {
    projectCount:projectNames.length,projectNames,
    sessions:sessions.filter(s=>projectById.has(s.sessionId)),
    projectById,
  }
}

function trashItems(storage,root) {
  const names = new Set<string>(), ids = new Set<string>(), links = []
  for (let i=0;i<storage.length;i++) {
    const k = storage.key(i)
    let parts
    try { parts = JSON.parse(k) } catch { continue }
    if (!Array.isArray(parts) || parts.length !== 3 || parts[1] !== root) continue
    const [kind,,id] = parts
    const value = storage.getItem(k)
    if (kind === 'voidia.projectShelf.v1' && value === 'trash') names.add(id)
    if (kind === 'prts.sessionShelf.v1' && value === 'trash') ids.add(id)
    if (kind === 'prts.projects.v1') links.push([id,value])
  }
  for (const [id,name] of links) if (names.has(name)) ids.add(id)
  return {names:[...names].sort(),ids:[...ids].sort()}
}
function clearTrashKeys(storage,root,{names,ids}) {
  for (const name of names) storage.removeItem(projectKey(root,name))
  for (const id of ids) {
    storage.removeItem(key(root,id))
    storage.removeItem(shelfKey(root,id))
  }
}

export {readProject,saveProject,sessionShelf,moveSession,moveProject,projectShelves,trashItems,clearTrashKeys}
