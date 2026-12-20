/**
 * Opt-in Windows integration probe. No model, VOIDIA data stores, owner approvals or user windows.
 * Only the HWND written by the fresh test program is eligible for capture/input.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openWindowsCua } from '../src/runtime/execution/cua-windows.ts'
import { createNativeAttachmentsService } from '../src/runtime/native/native-attachments.ts'
import { createComputerUse } from '../src/runtime/tools/computer-use.ts'

const dataRoot = process.argv[2] ?? process.env.VOIDIA_DATA_ROOT
if (!dataRoot) throw Error('Usage: npm run verify:computer-use -- <dataRoot>')
const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'voidia-cua-test-'))
const title = 'VoidiaCua' + randomBytes(8).toString('hex')
const source = join(dir, 'fixture.cs')
const program = join(dir, title + '.exe')
const hwndFile = join(dir, 'hwnd')
let child
let marked = 0
const use = createComputerUse({
  open: () => openWindowsCua(dataRoot),
  markExternal: () => { marked++ },
  attachments: createNativeAttachmentsService(dir),
})
try {
  writeFileSync(source, `using System;
using System.Windows.Forms;
using System.Reflection;
[assembly:AssemblyTitle("${title}")]
[assembly:AssemblyProduct("${title}")]
class Probe : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  public Probe() {
    Text = "${title}"; Width=340; Height=180;
    var text = new TextBox { Left=20, Top=12, Width=260, Name="probeInput", AccessibleName="ProbeInput" };
    var button = new Button { Left=20, Top=62, Width=200, Height=40, Text="ProbeButton" };
    var result = new Label { Left=20, Top=110, Width=260, Text="Waiting" };
    button.Click += (sender,e)=>{ result.Text="Confirmed " + text.Text; };
    Controls.Add(text); Controls.Add(button); Controls.Add(result);
    Shown += (sender,e)=>System.IO.File.WriteAllText("hwnd",Handle.ToInt64().ToString());
    var t = new Timer { Interval = 30000 };
    t.Tick += (sender,e)=>Close(); t.Start();
  }
  [STAThread] static void Main() { Application.Run(new Probe()); }
}`)
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  execFileSync(compiler, ['/nologo', '/target:winexe', '/out:' + program, source], { cwd: dir, windowsHide: true })
  child = spawn(program, [], { cwd: dir, windowsHide: true, stdio: 'ignore' })
  await once(child, 'spawn')
  for (let i = 0; !existsSync(hwndFile) && i < 100; i++) await delay(50)
  const windowId = readFileSync(hwndFile, 'utf8')
  const run = async (method, fields = {}) => {
    assert.equal(child.exitCode, null)
    const args = { method, ...fields }
    use.describe('fixture', args, 'workspace-write')
    return use.execute('fixture', args)
  }
  const apps = JSON.parse(await run('listApps')).filter(a => a.name === title)
  assert.equal(apps.length, 1, 'Fixture app missing or ambiguous')
  const app = apps[0].app
  const windows = JSON.parse(await run('listWindows', { app }))
  const win = windows.find(w => w.title === title && w.windowId === windowId)
  assert.ok(win, 'Fixture HWND/title mismatch')
  const target = { app, windowId }
  const observe = async () => JSON.parse(await run('getState', target))
  const state = await observe()
  const elementId = state.tree.match(/\[([^\]]+)\] Edit .*"ProbeInput"/)?.[1]
  assert.ok(elementId)
  const value = 'voidia-' + randomBytes(4).toString('hex')
  await run('setValue', { ...target, snapshotId: state.snapshotId, elementId, text: value })
  const updated = await observe()
  assert.ok(updated.tree.includes(value))
  const bounds = updated.tree.match(/Button "ProbeButton".*?bounds=\[(-?\d+),(-?\d+),(\d+),(\d+)\]/)
  assert.ok(bounds)
  const [, left, top, width, height] = bounds.map(Number)
  const shot = await run('screenshot', target)
  assert.match(shot, /^\[voidia:image id=att-/)
  await run('click', { ...target, x: Math.floor(left + width / 2 - win.bounds.x), y: Math.floor(top + height / 2 - win.bounds.y) })
  await delay(300)
  assert.ok((await observe()).tree.includes('Confirmed ' + value), 'Button did not confirm the typed value')
  assert.equal(marked, 8)
  console.log('PASS Windows CUA rc.4: fixture HWND, UIA, setValue, PNG, click, confirmed readback, external taint callback')
} finally {
  await use.dispose()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exit = once(child, 'exit')
    child.kill()
    await exit
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
}
