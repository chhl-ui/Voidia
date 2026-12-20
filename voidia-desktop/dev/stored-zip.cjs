const zlib = require('node:zlib')

function makeStoredZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    const loc = Buffer.alloc(30)
    loc.writeUInt32LE(0x04034b50, 0)
    loc.writeUInt16LE(20, 4)
    loc.writeUInt16LE(0, 8) // method=0
    loc.writeUInt32LE(zlib.crc32(dataBuf), 14)
    loc.writeUInt32LE(dataBuf.length, 18)
    loc.writeUInt32LE(dataBuf.length, 22)
    loc.writeUInt16LE(nameBuf.length, 26)
    locals.push(loc, nameBuf, dataBuf)

    const cen = Buffer.alloc(46)
    cen.writeUInt32LE(0x02014b50, 0)
    cen.writeUInt16LE(20, 4)
    cen.writeUInt16LE(20, 6)
    cen.writeUInt16LE(0, 10)
    cen.writeUInt32LE(zlib.crc32(dataBuf), 16)
    cen.writeUInt32LE(dataBuf.length, 20)
    cen.writeUInt32LE(dataBuf.length, 24)
    cen.writeUInt16LE(nameBuf.length, 28)
    cen.writeUInt32LE(offset, 42)
    centrals.push(cen, nameBuf)
    offset += loc.length + nameBuf.length + dataBuf.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(entries).length, 8)
  eocd.writeUInt16LE(Object.keys(entries).length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

module.exports = makeStoredZip
