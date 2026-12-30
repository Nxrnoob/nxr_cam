export interface ExifMeta {
  stock?: string
  lutId?: string | null
  ev?: number
  stamp?: string
  width?: number
  height?: number
  capturedAt?: Date | number | string
  camera?: string
  software?: string
  orientation?: number
}

const TIFF_TYPE_ASCII = 2
const TIFF_TYPE_SHORT = 3
const TIFF_TYPE_LONG = 4
const TIFF_TYPE_UNDEFINED = 7
const TIFF_TYPE_SRATIONAL = 10

const EXIF_HEADER = new Uint8Array([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]) // "Exif\0\0"
const ASCII_COMMENT_PREFIX = new Uint8Array([0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00]) // "ASCII\0\0\0"
const MAX_APP1_PAYLOAD = 0xffff - 2 - EXIF_HEADER.length

interface IfdEntry {
  tag: number
  type: number
  count: number
  bytes: Uint8Array
}

function encodeAscii(str: string, nullTerminate: boolean): Uint8Array {
  const len = str.length + (nullTerminate ? 1 : 0)
  const out = new Uint8Array(len)
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    // EXIF ASCII tags require 7-bit printable ASCII.
    out[i] = code >= 0x20 && code <= 0x7e ? code : 0x3f // '?'
  }
  if (nullTerminate) out[str.length] = 0
  return out
}

function shortBytesLE(value: number): Uint8Array {
  const b = new Uint8Array(2)
  const dv = new DataView(b.buffer)
  dv.setUint16(0, value & 0xffff, true)
  return b
}

function longBytesLE(value: number): Uint8Array {
  const b = new Uint8Array(4)
  const dv = new DataView(b.buffer)
  dv.setUint32(0, value >>> 0, true)
  return b
}

function srationalBytesLE(num: number, den: number): Uint8Array {
  const b = new Uint8Array(8)
  const dv = new DataView(b.buffer)
  dv.setInt32(0, num | 0, true)
  dv.setInt32(4, den | 0, true)
  return b
}

function normalizeDate(input?: Date | number | string): Date {
  if (input instanceof Date && Number.isFinite(input.getTime())) return input
  if (typeof input === 'number' || typeof input === 'string') {
    const d = new Date(input)
    if (Number.isFinite(d.getTime())) return d
  }
  return new Date()
}

function formatExifDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function buildCommentPayload(meta: ExifMeta): Uint8Array {
  const compact: Record<string, string | number | null> = {
    stock: (meta.stock ?? 'Raw').slice(0, 256),
    lutId: meta.lutId == null ? null : meta.lutId.slice(0, 256),
    ev: Number.isFinite(meta.ev) ? Math.round((meta.ev as number) * 100) / 100 : 0,
    stamp: meta.stamp ?? 'off',
    w: Number.isFinite(meta.width) ? Math.round(meta.width as number) : 0,
    h: Number.isFinite(meta.height) ? Math.round(meta.height as number) : 0,
  }
  let json = JSON.stringify(compact)
  const encoder = new TextEncoder()
  while (encoder.encode(json).length > 4096) {
    const stock = String(compact.stock)
    const lutId = typeof compact.lutId === 'string' ? compact.lutId : ''
    if (stock.length >= lutId.length && stock.length) compact.stock = stock.slice(0, Math.max(0, stock.length - 32))
    else if (lutId.length) compact.lutId = lutId.slice(0, Math.max(0, lutId.length - 32))
    else break
    json = JSON.stringify(compact)
  }
  const text = encodeAscii(json, false)
  const out = new Uint8Array(ASCII_COMMENT_PREFIX.length + text.length)
  out.set(ASCII_COMMENT_PREFIX, 0)
  out.set(text, ASCII_COMMENT_PREFIX.length)
  return out
}

function buildIfdBlockSize(entries: IfdEntry[]): { dirSize: number; extraSize: number } {
  const dirSize = 2 + entries.length * 12 + 4
  let extraSize = 0
  for (const e of entries) {
    if (e.bytes.length > 4) {
      extraSize += e.bytes.length
      if (extraSize % 2 !== 0) extraSize += 1
    }
  }
  return { dirSize, extraSize }
}

function writeIfdBlock(
  out: Uint8Array,
  dv: DataView,
  dirOffset: number,
  extraStartOffset: number,
  entries: IfdEntry[]
): void {
  const sorted = [...entries].sort((a, b) => a.tag - b.tag)
  dv.setUint16(dirOffset, sorted.length, true)

  let cursor = dirOffset + 2
  let dataCursor = extraStartOffset

  for (const e of sorted) {
    dv.setUint16(cursor, e.tag, true)
    dv.setUint16(cursor + 2, e.type, true)
    dv.setUint32(cursor + 4, e.count, true)

    if (e.bytes.length <= 4) {
      out.set(e.bytes, cursor + 8)
    } else {
      dv.setUint32(cursor + 8, dataCursor, true)
      out.set(e.bytes, dataCursor)
      dataCursor += e.bytes.length
      if (dataCursor % 2 !== 0) dataCursor += 1
    }
    cursor += 12
  }

  // Next IFD pointer = 0 (no IFD1 thumbnail)
  dv.setUint32(cursor, 0, true)
}

function buildExifTiffBytes(meta: ExifMeta): Uint8Array {
  const dateStr = formatExifDateTime(normalizeDate(meta.capturedAt))
  const make = encodeAscii('nxr_cam', true)
  const model = encodeAscii(meta.camera || 'WebGL2 Film Engine', true)
  const software = encodeAscii(meta.software || 'nxr_cam', true)
  const dt = encodeAscii(dateStr, true)
  const orientation = Number.isFinite(meta.orientation) ? (meta.orientation as number) : 1

  const evVal = Number.isFinite(meta.ev) ? (meta.ev as number) : 0
  const evDen = 1000
  const evNum = Math.round(evVal * evDen)
  const exifVersion = encodeAscii('0232', false)
  const userComment = buildCommentPayload(meta)

  const exifEntries: IfdEntry[] = [
    { tag: 0x9000, type: TIFF_TYPE_UNDEFINED, count: 4, bytes: exifVersion },
    { tag: 0x9003, type: TIFF_TYPE_ASCII, count: dt.length, bytes: dt },
    { tag: 0x9004, type: TIFF_TYPE_ASCII, count: dt.length, bytes: dt },
    {
      tag: 0x9204,
      type: TIFF_TYPE_SRATIONAL,
      count: 1,
      bytes: srationalBytesLE(evNum, evDen),
    },
    {
      tag: 0x9286,
      type: TIFF_TYPE_UNDEFINED,
      count: userComment.length,
      bytes: userComment,
    },
  ]

  if (Number.isFinite(meta.width) && (meta.width as number) > 0) {
    exifEntries.push({
      tag: 0xa002,
      type: TIFF_TYPE_LONG,
      count: 1,
      bytes: longBytesLE(Math.round(meta.width as number)),
    })
  }
  if (Number.isFinite(meta.height) && (meta.height as number) > 0) {
    exifEntries.push({
      tag: 0xa003,
      type: TIFF_TYPE_LONG,
      count: 1,
      bytes: longBytesLE(Math.round(meta.height as number)),
    })
  }

  // Placeholder pointer; filled once offsets are known.
  const ifd0Entries: IfdEntry[] = [
    { tag: 0x010f, type: TIFF_TYPE_ASCII, count: make.length, bytes: make },
    { tag: 0x0110, type: TIFF_TYPE_ASCII, count: model.length, bytes: model },
    { tag: 0x0112, type: TIFF_TYPE_SHORT, count: 1, bytes: shortBytesLE(orientation) },
    { tag: 0x0131, type: TIFF_TYPE_ASCII, count: software.length, bytes: software },
    { tag: 0x0132, type: TIFF_TYPE_ASCII, count: dt.length, bytes: dt },
    { tag: 0x8769, type: TIFF_TYPE_LONG, count: 1, bytes: longBytesLE(0) },
  ]

  const headerSize = 8
  const ifd0Layout = buildIfdBlockSize(ifd0Entries)
  const exifDirOffset = headerSize + ifd0Layout.dirSize + ifd0Layout.extraSize
  const exifLayout = buildIfdBlockSize(exifEntries)
  const totalSize = exifDirOffset + exifLayout.dirSize + exifLayout.extraSize

  // Patch Exif SubIFD pointer.
  const subIfdEntry = ifd0Entries.find((e) => e.tag === 0x8769)
  if (subIfdEntry) subIfdEntry.bytes = longBytesLE(exifDirOffset)

  const tiff = new Uint8Array(totalSize)
  const dv = new DataView(tiff.buffer)

  // TIFF Header: little-endian ('II'), magic 42, IFD0 offset 8
  tiff[0] = 0x49
  tiff[1] = 0x49
  dv.setUint16(2, 0x002a, true)
  dv.setUint32(4, headerSize, true)

  writeIfdBlock(tiff, dv, headerSize, headerSize + ifd0Layout.dirSize, ifd0Entries)
  writeIfdBlock(tiff, dv, exifDirOffset, exifDirOffset + exifLayout.dirSize, exifEntries)

  return tiff
}

function isExifApp1Segment(data: Uint8Array, markerOffset: number, segLen: number): boolean {
  if (data[markerOffset] !== 0xff || data[markerOffset + 1] !== 0xe1) return false
  if (segLen < 2 + EXIF_HEADER.length) return false
  const payloadStart = markerOffset + 4
  for (let i = 0; i < EXIF_HEADER.length; i++) {
    if (data[payloadStart + i] !== EXIF_HEADER[i]) return false
  }
  return true
}

function stripExistingExifApp1(jpeg: Uint8Array): Uint8Array {
  const rangesToSkip: Array<[number, number]> = []
  let offset = 2

  while (offset + 4 <= jpeg.length) {
    if (jpeg[offset] !== 0xff) break
    const marker = jpeg[offset + 1]
    // Stop at Start Of Scan (SOS) or End Of Image (EOI).
    if (marker === 0xda || marker === 0xd9) break
    // Standalone markers without length field (RSTn, TEM, padding 0xFF)
    if (marker === 0xff) {
      offset += 1
      continue
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      offset += 2
      continue
    }

    const segLen = (jpeg[offset + 2] << 8) | jpeg[offset + 3]
    if (segLen < 2 || offset + 2 + segLen > jpeg.length) break

    if (isExifApp1Segment(jpeg, offset, segLen)) {
      rangesToSkip.push([offset, offset + 2 + segLen])
    }
    offset += 2 + segLen
  }

  if (rangesToSkip.length === 0) return jpeg

  let skipBytes = 0
  for (const [start, end] of rangesToSkip) skipBytes += end - start

  const out = new Uint8Array(jpeg.length - skipBytes)
  let srcPos = 0
  let dstPos = 0
  for (const [start, end] of rangesToSkip) {
    const chunk = jpeg.subarray(srcPos, start)
    out.set(chunk, dstPos)
    dstPos += chunk.length
    srcPos = end
  }
  const tail = jpeg.subarray(srcPos)
  out.set(tail, dstPos)
  return out
}

function buildApp1Segment(tiff: Uint8Array): Uint8Array {
  const payloadLen = EXIF_HEADER.length + tiff.length
  const segLen = 2 + payloadLen
  const seg = new Uint8Array(2 + segLen)
  seg[0] = 0xff
  seg[1] = 0xe1
  seg[2] = (segLen >> 8) & 0xff
  seg[3] = segLen & 0xff
  seg.set(EXIF_HEADER, 4)
  seg.set(tiff, 4 + EXIF_HEADER.length)
  return seg
}

/**
 * Injects a clean little-endian APP1 Exif/TIFF segment right after JPEG SOI (0xFFD8).
 * Returns the original blob untouched for non-JPEG inputs or malformed streams.
 */
export async function injectJpegExif(blob: Blob, meta: ExifMeta): Promise<Blob> {
  if (blob.type !== 'image/jpeg') return blob

  try {
    const raw = new Uint8Array(await blob.arrayBuffer())
    if (raw.length < 4 || raw[0] !== 0xff || raw[1] !== 0xd8) return blob

    const tiff = buildExifTiffBytes(meta)
    if (tiff.length > MAX_APP1_PAYLOAD) return blob

    const app1 = buildApp1Segment(tiff)
    const cleaned = stripExistingExifApp1(raw)

    let insertAt = 2
    if (cleaned.length >= 4 && cleaned[2] === 0xff && cleaned[3] === 0xe0) {
      const app0Length = (cleaned[4] << 8) | cleaned[5]
      if (app0Length >= 2 && 4 + app0Length <= cleaned.length) insertAt = 4 + app0Length
    }
    const merged = new Uint8Array(cleaned.length + app1.length)
    merged.set(cleaned.subarray(0, insertAt), 0)
    merged.set(app1, insertAt)
    merged.set(cleaned.subarray(insertAt), insertAt + app1.length)

    return new Blob([merged], { type: 'image/jpeg' })
  } catch {
    return blob
  }
}

/** Create a companion JSON sidecar describing film stock, LUT, EV, stamp, and dimensions. */
export function createSidecarJson(meta: ExifMeta): Blob {
  const captured = normalizeDate(meta.capturedAt).toISOString()
  const payload = {
    camera: meta.camera || 'WebGL2 Film Engine',
    software: meta.software || 'nxr_cam',
    stock: meta.stock ?? 'Raw',
    lutId: meta.lutId ?? null,
    ev: Number.isFinite(meta.ev) ? Math.round((meta.ev as number) * 100) / 100 : 0,
    stamp: meta.stamp ?? 'off',
    width: Number.isFinite(meta.width) ? Math.round(meta.width as number) : 0,
    height: Number.isFinite(meta.height) ? Math.round(meta.height as number) : 0,
    capturedAt: captured,
  }
  return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
}
