import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod"
import { execFile } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { deflateSync, inflateSync } from "node:zlib"
import JSZip from "jszip"
import { PDFDocument } from "pdf-lib"
import * as z from "zod"
import { DOC_TOOL_MODEL, anthropic } from "./docToolClaude.js"
import { logger } from "./logger.js"
import type { GuideRole } from "./benefitsGuideStore.js"
import { sniffUpload } from "./uploadNormalize.js"

// Finding the employer's logo inside the uploads (Andrew, 2026-11-28): staff rarely have the logo as
// its own image file, but last year's guide or the employer's contribution sheet usually carries it.
// Only those two roles are searched; carrier documents carry the carrier's branding, which the guide
// exists to replace. Candidates are the embedded images (PDF via poppler's pdfimages, which is in the
// Docker image; Word/Excel from their media folders), and Claude picks one only if it is the
// employer's own logo and clean enough to print on the cover.

const run = promisify(execFile)
const PDFIMAGES = process.env.PDFIMAGES_PATH ?? "pdfimages"

export const LOGO_ROLES: readonly GuideRole[] = ["prior_guide", "contributions"]

const MAX_CANDIDATES = 10
const MIN_LONG_SIDE = 150
const MIN_SHORT_SIDE = 40
const MAX_ASPECT = 8
const MAX_IMAGE_BYTES = 4 * 1024 * 1024
// A logo sits on the cover, a letterhead or the contacts page, not in the middle of the plan pages.
const FRONT_PAGES = 3
const BACK_PAGES = 2

type Candidate = { data: Buffer; type: "png" | "jpeg"; w: number; h: number; page?: number }

export function imageSize(buf: Buffer): { w: number; h: number } | null {
  if(buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }
  if(buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while(i + 9 < buf.length) {
      if(buf[i] !== 0xff) { i++; continue }
      const marker = buf[i + 1]
      if(marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) }
      i += 2 + buf.readUInt16BE(i + 2)
    }
  }
  return null
}

function usableSize(c: { w: number; h: number }): boolean {
  const long = Math.max(c.w, c.h), short = Math.min(c.w, c.h)
  return long >= MIN_LONG_SIDE && short >= MIN_SHORT_SIDE && long / short <= MAX_ASPECT
}

function asCandidate(data: Buffer, page?: number): Candidate | null {
  if(data.length > MAX_IMAGE_BYTES) return null
  const kind = sniffUpload(data)
  if(kind !== "png" && kind !== "jpeg") return null
  const size = imageSize(data)
  return size && usableSize(size) ? { data, type: kind, ...size, page } : null
}

// ---------- PNG: pdfimages writes a transparent logo as a picture plus a separate soft mask ----------

type Raster = { w: number; h: number; channels: number; px: Buffer }

// 8-bit, non-interlaced gray / RGB / gray+alpha / RGBA only (what pdfimages writes); null otherwise.
function decodePng(buf: Buffer): Raster | null {
  if(buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null
  let i = 8, w = 0, h = 0, depth = 0, type = 0, interlace = 0
  const idat: Buffer[] = []
  while(i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i), name = buf.toString("ascii", i + 4, i + 8), data = buf.subarray(i + 8, i + 8 + len)
    if(name === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12] }
    else if(name === "IDAT") idat.push(data)
    else if(name === "IEND") break
    i += 12 + len
  }
  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[type]
  if(depth !== 8 || interlace !== 0 || !channels) return null
  const raw = inflateSync(Buffer.concat(idat))
  const stride = w * channels
  const px = Buffer.alloc(stride * h)
  for(let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), out = y * stride
    for(let x = 0; x < stride; x++) {
      const a = x >= channels ? px[out + x - channels] : 0, b = y > 0 ? px[out - stride + x] : 0, c = x >= channels && y > 0 ? px[out - stride + x - channels] : 0
      let v = line[x]
      if(f === 1) v += a
      else if(f === 2) v += b
      else if(f === 3) v += (a + b) >> 1
      else if(f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      px[out + x] = v & 0xff
    }
  }
  return { w, h, channels, px }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for(let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (b: Buffer) => { let c = 0xffffffff; for(const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(name: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(name, 4, "ascii")
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

// The picture with its soft mask as the alpha channel, as an RGBA PNG.
function withAlpha(picture: Buffer, mask: Buffer): Buffer | null {
  const p = decodePng(picture), m = decodePng(mask)
  if(!p || !m || p.w !== m.w || p.h !== m.h || (p.channels !== 1 && p.channels !== 3) || m.channels !== 1) return null
  const rows: Buffer[] = []
  for(let y = 0; y < p.h; y++) {
    const row = Buffer.alloc(1 + p.w * 4)
    for(let x = 0; x < p.w; x++) {
      const s = (y * p.w + x) * p.channels, d = 1 + x * 4
      row[d] = p.px[s]; row[d + 1] = p.px[s + (p.channels === 3 ? 1 : 0)]; row[d + 2] = p.px[s + (p.channels === 3 ? 2 : 0)]; row[d + 3] = m.px[y * m.w + x]
    }
    rows.push(row)
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(p.w, 0); ihdr.writeUInt32BE(p.h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))])
}

async function pdfCandidates(pdf: Buffer): Promise<Candidate[]> {
  let pages: number
  try {
    pages = (await PDFDocument.load(pdf, { ignoreEncryption: true, updateMetadata: false })).getPageCount()
  } catch {
    return []
  }
  const ranges = pages <= FRONT_PAGES + BACK_PAGES ? [[1, pages]] : [[1, FRONT_PAGES], [pages - BACK_PAGES + 1, pages]]
  const dir = mkdtempSync(path.join(os.tmpdir(), "guide-logo-"))
  try {
    const input = path.join(dir, "in.pdf")
    writeFileSync(input, pdf)
    const out: Candidate[] = []
    for(const [first, last] of ranges) {
      // -list tells which outputs are soft masks (alpha channels), which aren't pictures.
      const { stdout } = await run(PDFIMAGES, ["-list", "-f", String(first), "-l", String(last), input], { timeout: 30_000 })
      const rows = stdout.split("\n").slice(2).map((l) => l.trim().split(/\s+/)).filter((r) => r.length > 3 && /^\d+$/.test(r[0]))
      const prefix = path.join(dir, `p${ first }`)
      await run(PDFIMAGES, ["-png", "-f", String(first), "-l", String(last), input, prefix], { timeout: 60_000 })
      const files = readdirSync(dir).filter((f) => f.startsWith(`p${ first }-`)).sort()
      files.forEach((file, i) => {
        const row = rows[i]
        if(row && (row[2] === "smask" || row[2] === "stencil")) return
        let data: Buffer = readFileSync(path.join(dir, file))
        // A picture's soft mask is listed right after it; without it a transparent logo turns black.
        const next = rows[i + 1]
        if(next && next[2] === "smask" && files[i + 1]) data = withAlpha(data, readFileSync(path.join(dir, files[i + 1]))) ?? data
        const c = asCandidate(data, row ? Number(row[0]) : undefined)
        if(c) out.push(c)
      })
    }
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function officeCandidates(file: Buffer, folder: "word/media/" | "xl/media/"): Promise<Candidate[]> {
  try {
    const zip = await JSZip.loadAsync(file)
    const media = Object.values(zip.files).filter((f) => !f.dir && f.name.startsWith(folder))
    const out: Candidate[] = []
    for(const f of media) {
      const c = asCandidate(await f.async("nodebuffer"))
      if(c) out.push(c)
    }
    return out
  } catch {
    return []
  }
}

function dedupe(list: Candidate[]): Candidate[] {
  const seen = new Set<string>()
  return list.filter((c) => {
    const key = `${ c.data.length }:${ c.data.subarray(0, 64).toString("hex") }`
    if(seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const PickSchema = z.object({
  logo_index: z.number().int().nullable().describe("Index of the employer's usable logo, or null if none qualifies"),
  reason: z.string().describe("One short line on why")
})

export type FoundLogo = { data: Buffer; ext: "png" | "jpg"; reason: string }

// The original upload (before it is turned into what Claude reads), so Word and Excel images survive.
export async function findEmployerLogo(original: Buffer, role: GuideRole, employerName: string | undefined): Promise<FoundLogo | null> {
  if(!LOGO_ROLES.includes(role)) return null
  const kind = sniffUpload(original)
  let candidates: Candidate[]
  try {
    candidates = kind === "pdf" ? await pdfCandidates(original)
      : kind === "docx" ? await officeCandidates(original, "word/media/")
        : kind === "xlsx" ? await officeCandidates(original, "xl/media/")
          : []
  } catch(err) {
    // Most often: pdfimages isn't installed (local dev outside the Docker image).
    logger.warn({ err }, "benefits_guide: logo extraction failed")
    return null
  }
  candidates = dedupe(candidates).sort((a, b) => (a.page ?? 0) - (b.page ?? 0)).slice(0, MAX_CANDIDATES)
  if(candidates.length === 0) return null

  const content: Parameters<ReturnType<typeof anthropic>["beta"]["messages"]["parse"]>[0]["messages"][0]["content"] = []
  candidates.forEach((c, i) => {
    content.push({ type: "text", text: `Image ${ i } (${ c.w }×${ c.h }px${ c.page ? `, page ${ c.page }` : "" }):` })
    content.push({ type: "image", source: { type: "base64", media_type: c.type === "png" ? "image/png" : "image/jpeg", data: c.data.toString("base64") } })
  })
  content.push({ type: "text", text: `These images were taken from ${ role === "prior_guide" ? "last year's employee benefits guide" : "the contribution sheet" } of ${ employerName ? `the employer "${ employerName }"` : "an employer" }. Pick the employer's own logo, if one is here.` })

  const response = await anthropic().beta.messages.parse({
    model: DOC_TOOL_MODEL,
    max_tokens: 2000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(PickSchema) },
    system: `You choose the employer's logo for the cover of an employee benefits guide that an insurance agency (Boxwood Insurance Group) prints for its client. Pick an image only if ALL are true:
- It is the employer's own logo or wordmark — not Boxwood Insurance Group's, not an insurance carrier's or benefits vendor's (e.g. Cigna, BlueCross, Guardian, Employee Navigator), not a photo, icon, clip art, chart, signature, QR code or decoration.
- It is complete (not cropped), legible, sharp enough to print about 2.5 inches wide (not blurry, pixelated or heavily compressed), and on a plain background.
- It isn't visibly broken (e.g. a black box where transparency was lost, inverted or missing colors).
If no image meets every point, return null. When in doubt, return null — staff can upload the logo themselves.`,
    messages: [{ role: "user", content }]
  })
  const pick = response.parsed_output as z.infer<typeof PickSchema> | null
  if(response.stop_reason === "refusal" || !pick || pick.logo_index === null) {
    logger.info({ role, candidates: candidates.length, reason: pick?.reason }, "benefits_guide: no usable logo found")
    return null
  }
  const chosen = candidates[pick.logo_index]
  if(!chosen) return null
  return { data: chosen.data, ext: chosen.type === "png" ? "png" : "jpg", reason: pick.reason }
}
