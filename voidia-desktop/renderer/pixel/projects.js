'use strict'
;(() => {
  const key = (root,id) => JSON.stringify(['voidia.projects.v1',root,id])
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
  const shelfKey = (root,id) => JSON.stringify(['voidia.sessionShelf.v1',root,id])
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
  function trashItems(storage,root) {
    const names = new Set(), ids = new Set(), links = []
    for (let i=0;i<storage.length;i++) {
      const k = storage.key(i)
      let parts
      try { parts = JSON.parse(k) } catch { continue }
      if (!Array.isArray(parts) || parts.length !== 3 || parts[1] !== root) continue
      const [kind,,id] = parts
      const value = storage.getItem(k)
      if (kind === 'voidia.projectShelf.v1' && value === 'trash') names.add(id)
      if (kind === 'voidia.sessionShelf.v1' && value === 'trash') ids.add(id)
      if (kind === 'voidia.projects.v1') links.push([id,value])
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
  const api = {trashItems,clearTrashKeys,projectShelves,moveProject,readProject,saveProject,groupSessions,sessionShelf,moveSession}
  if (typeof module !== 'undefined') module.exports = api
  else window.VOIDIAProjects = api
})()
