/** Offline trial. Only paired in-process transports, no URLs or executable tools from the peer. */
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ListResourcesRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const clients = new WeakSet<object>()
export type Resource = Awaited<ReturnType<typeof offlineResource>>
export function isOffline(client: Resource) { return clients.has(client) }

export async function offlineResource(name: string, text: string) {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(name) || Buffer.byteLength(text) > 65536) throw Error('name or size')
  const uri = 'trial://local/' + name
  const client = new Client({ name: 'voidia-trial', version: '1' })
  const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { resources: {} } })
  const [a, b] = InMemoryTransport.createLinkedPair()
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [{ name, uri }] }))
  server.setRequestHandler(ReadResourceRequestSchema, async req => {
    if (req.params.uri !== uri) throw Error('resource scope')
    return { contents: [{ uri, text }] }
  })
  async function close() { await Promise.all([client.close(), server.close()]) }
  async function catalog(signal: AbortSignal) {
    const { resources, nextCursor } = await client.listResources({}, { signal })
    if (nextCursor || resources.length !== 1 || resources[0].uri !== uri || resources[0].name !== name) throw Error('catalog')
    return createHash('sha256').update(JSON.stringify(resources)).digest('hex')
  }
  try {
    await server.connect(b)
    await client.connect(a)
    const digest = await catalog(AbortSignal.timeout(3000))
    const port = Object.freeze({
      digest, close,
      async read(expected: string, signal: AbortSignal) {
        signal.throwIfAborted()
        if (await catalog(signal) !== expected) throw Error('catalog changed')
        signal.throwIfAborted()
        const { contents } = await client.readResource({ uri }, { signal })
        if (contents.length !== 1 || contents[0].uri !== uri || !('text' in contents[0]) || typeof contents[0].text !== 'string' ||
            Buffer.byteLength(contents[0].text) > 65536) throw Error('invalid resource')
        return contents[0].text
      },
    })
    clients.add(port)
    return port
  } catch (err) { await close(); throw err }
}
