/** The picker grants access to selected files only. Never open paths named by a JSON package. */
export const maxPackageBytes = 256 * 1024
const read = async (file: File) => {
  if (file.size > maxPackageBytes) throw Error('单个组合插件最多 256 KiB')
  return await file.text()
}

export function skillPackage(markdown: string) {
  const header = markdown.replace(/\r\n/g,'\n').match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1]
  const name = header?.match(/^name:\s*["']?([a-zA-Z0-9_-]{1,64})["']?\s*$/m)?.[1] ?? 'my-skill'
  const slug = name.toLowerCase().replaceAll('_','-').replace(/^-+/,'').slice(0,30)
  const id = slug.length < 3 ? 'my-skill' : slug
  return {format:'voidia-package/1', id, name, version:'1.0.0', skills:[{name,triggers:[],markdown}]}
}

export async function readPackageSelection(files: File[], directory: boolean) {
  if (!files.length) throw Error('请选择插件文件')
  if (!directory) {
    const file = files[0]
    const text = await read(file)
    return file.name.toLowerCase() === 'skill.md' ? skillPackage(text) : JSON.parse(text)
  }
  const byName = new Map(files.map(f => [f.webkitRelativePath.split('/').slice(1).join('/'), f]))
  let bytes = 0
  async function selected(name: unknown) {
    if (typeof name !== 'string' || name.includes('\\') || name.split('/').some(p=>!p || p==='.' || p==='..')) throw Error('需要插件文件夹内的相对路径')
    const file = byName.get(name)
    if (!file) throw Error('未找到 '+name)
    bytes += file.size
    if (bytes > maxPackageBytes) throw Error('组合插件总大小超过 256 KiB')
    return read(file)
  }
  if (!byName.has('manifest.json') && byName.has('SKILL.md')) return skillPackage(await selected('SKILL.md'))
  const manifest = JSON.parse(await selected('manifest.json'))
  if (Array.isArray(manifest.files)) {
    const content: Record<string,string> = Object.create(null)
    for (const path of manifest.files) content[path] = await selected(path)
    manifest.files = content
  }
  if (Array.isArray(manifest.skills)) {
    for (const skill of manifest.skills) if (skill.path !== undefined) {
      skill.markdown = await selected(skill.path)
      delete skill.path
    }
  }
  return manifest
}
