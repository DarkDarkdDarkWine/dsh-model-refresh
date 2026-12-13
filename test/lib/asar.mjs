// Minimal read-only reader for Electron asar archives.
// Copies one directory tree out of an archive without needing the asar CLI, so the test
// suite can run on any machine that has DSH Desktop installed.
import { closeSync, copyFileSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

function readHeader(fd) {
  // Layout: [uint32 payload size][uint32 header size] · [uint32 payload size][uint32 json length][json] · file data
  const sizeBuf = Buffer.alloc(8)
  readSync(fd, sizeBuf, 0, 8, 0)
  const headerSize = sizeBuf.readUInt32LE(4)
  const headerBuf = Buffer.alloc(headerSize)
  readSync(fd, headerBuf, 0, headerSize, 8)
  const jsonLength = headerBuf.readUInt32LE(4)
  const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLength).toString('utf8'))
  return { files: header.files, dataOffset: 8 + headerSize }
}

/**
 * Extract `dirPath` (slash-separated, relative to the archive root) into `outDir`.
 * Returns the number of files written.
 */
export function extractDir(asarPath, dirPath, outDir) {
  // Under Electron's node (ELECTRON_RUN_ASAR / asar-aware fs) a path ending in ".asar" is
  // transparently mounted; we need the raw archive bytes, so switch that off for a moment.
  const noAsar = process.noAsar
  process.noAsar = true
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const { files, dataOffset } = readHeader(fd)
    let node = { files }
    for (const part of dirPath.split('/')) node = node.files?.[part]
    if (!node?.files) throw new Error(`directory not found in archive: ${dirPath}`)

    let count = 0
    const walk = (entries, rel) => {
      for (const [name, entry] of Object.entries(entries)) {
        const relPath = rel === '' ? name : `${rel}/${name}`
        if (entry.files) {
          walk(entry.files, relPath)
          continue
        }
        const target = join(outDir, ...relPath.split('/'))
        mkdirSync(dirname(target), { recursive: true })
        if (entry.unpacked) {
          copyFileSync(`${asarPath}.unpacked/${dirPath}/${relPath}`, target)
        } else {
          const size = Number(entry.size)
          const buf = Buffer.alloc(size)
          readSync(fd, buf, 0, size, dataOffset + Number(entry.offset))
          writeFileSync(target, buf)
        }
        count += 1
      }
    }
    walk(node.files, '')
    return count
  } finally {
    closeSync(fd)
    process.noAsar = noAsar
  }
}
