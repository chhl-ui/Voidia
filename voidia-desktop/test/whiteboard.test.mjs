import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, copyFileSync, rmSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function load() {
  const dir = mkdtempSync(join(tmpdir(),'voidia-board-'))
  try {
    const path = join(dir,'board.mts')
    copyFileSync(new URL('../src/renderer/lib/whiteboard.ts', import.meta.url),path)
    return await import(pathToFileURL(path).href)
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
const m = await load()
const home = {x:0,y:0,zoom:1}
const a = m.noteAt({x:-150,y:0},'问题')
const b = m.noteAt({x:250,y:0},'解决方案')
const stroke = {id:'pen',color:1,points:[{x:0,y:-900},{x:2,y:50}]}
const base = {notes:[a,b],strokes:[stroke],links:[]}
const linked = m.connect(base,a.id,b.id)

test('放大、缩小与边界钳制始终保留光标下的世界坐标',()=>{
  const pointer = {x:271,y:-93}
  let view = {x:1700,y:-4,zoom:1.25}
  const before = m.world(view,pointer)
  for (const factor of [2,0.05,100,0.001]) {
    view = m.zoomAt(view,pointer,factor)
    const after = m.world(view,pointer)
    assert.ok(view.zoom>0 && view.zoom<=4)
    assert.ok(Math.hypot(before.x-after.x,before.y-after.y)<1e-8)
  }
})
test('适应视图包含远处笔迹与便签边角，空白时复位',()=>{
  const size = {width:385,height:450}
  const view = m.fit(base,size)
  for (const p of [...stroke.points,a,{x:b.x+m.WIDTH,y:b.y+b.h}]) {
    assert.ok(Math.abs((p.x-view.x)*view.zoom) <= size.width/2)
    assert.ok(Math.abs((p.y-view.y)*view.zoom) <= size.height/2)
  }
  assert.deepEqual(m.fit(m.newBoard().scene,size),home)
})
test('连接拒绝自环、重复和缺失端点，箭头随拖动更新',()=>{
  assert.equal(linked.links.length,1)
  for (const target of [a.id,b.id,'missing']) assert.equal(m.connect(linked,a.id,target),linked)
  const moved = m.move(linked,[b.id,stroke.id],{x:40,y:20})
  assert.notDeepEqual(m.curve(a,b),m.curve(a,moved.notes[1]))
  assert.equal(moved.notes[1].x,b.x+40)
  assert.equal(moved.strokes[0].points[0].y,-880)
  assert.equal(base.strokes[0].points[0].y,-900)
})
test('只删连线保留两端，删便签级联删除连线，撤销可恢复整组',()=>{
  const unlinked = m.remove(linked,[linked.links[0].id])
  assert.deepEqual(unlinked,base)
  const cleared = m.remove(linked,[a.id,stroke.id])
  assert.deepEqual(cleared,{notes:[b],strokes:[],links:[]})
  const history = m.historyFor(linked)
  const next = m.commit(history,cleared)
  assert.equal(m.undo(next).now,linked)
  assert.equal(m.redo(m.undo(next)).now,cleared)
  assert.equal(m.commit(m.undo(next),base).future.length,0)
})
test('连续添加分支不与已有便签重叠，每个分支连接父节点',()=>{
  let scene = linked
  for (let i=0;i<4;i++) {
    scene = m.branch(scene,a.id)
    const last = scene.notes.at(-1)
    for (const n of scene.notes.slice(0,-1))
      assert.ok(Math.abs(n.x-last.x)>=m.WIDTH || n.y+n.h<=last.y || last.y+last.h<=n.y)
    assert.ok(scene.links.some(l=>l.from===a.id && l.to===last.id))
  }
})
test('快速记录避开画面正中的便签，长便签也不被覆盖',()=>{
  const first = {...a,h:280}
  const second = m.placeBelow([first],a)
  assert.ok(second.y>=first.y+first.h)
  assert.equal(m.placeBelow([first],b).y,b.y)
  assert.equal(a.y,first.y)
})
test('即使两组便签隔了十万单位仍可同时找回',()=>{
  const distant = {...b,x:100000}
  const v = m.fit({...base,notes:[a,distant]},{width:440,height:500})
  assert.ok((distant.x+m.WIDTH-v.x)*v.zoom<=220)
  assert.deepEqual(m.readBoard({...m.newBoard(),view:v}).view,v)
})
test('白板可无损备份，拒绝非法坐标、坏引用、冲突 ID 和未知版本',()=>{
  const board = {...m.newBoard(),scene:linked}
  const copy = JSON.parse(JSON.stringify(board))
  assert.deepEqual(m.readBoard(copy),board)
  for (const bad of [
    {...board,version:999},{...board,view:{...home,zoom:0}},
    {...board,scene:{...linked,notes:[b]}},
    {...board,scene:{...linked,notes:[a,b,b]}},
    {...board,scene:{...linked,strokes:[{...stroke,points:[{x:0,y:Infinity}]}]}},
    {...board,scene:{...linked,notes:[a,{...b,text:3}]}},
  ]) assert.throws(()=>m.readBoard(bad))
})
