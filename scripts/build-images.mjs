// Turns the full-size images in art/ into web-sized WebP files in public/art/.
// Drawings with a lot of empty canvas around them are cropped closer, so all the
// birds show at a similar size. Otherwise the whole canvas is kept.
// Transparency is preserved so drawings sit on the current theme's background.
import { existsSync } from 'node:fs'
import { readdir, mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'

const SRC = 'art'
const OUT = 'public/art'
const FULL_SIZE = 1400
const THUMB_SIZE = 256

// If a drawing's longer side fills less than ZOOM_BELOW of the canvas, crop to a
// square that it fills ZOOM_FILL of (about a 4.5% margin at each end).
const ZOOM_BELOW = 0.8
const ZOOM_FILL = 0.91

// For finding the edges of a drawing:
const GRID = 700 // measure on a downscaled copy
const ALPHA_MIN = 25 // ignore near-invisible paint
const SPECK = 0.005 // ignore marks smaller than this share of the largest one

// art/ is git-ignored, so it's missing on CI and fresh clones. The committed
// WebP files in public/art/ are used as-is there.
if (!existsSync(SRC)) {
  console.log(`images: no ${SRC}/ folder, using the committed files in ${OUT}/`)
  process.exit(0)
}

await mkdir(OUT, { recursive: true })

async function isFresh(out, ...sources) {
  try {
    const { mtimeMs } = await stat(out)
    const stats = await Promise.all(sources.map((s) => stat(s)))
    return stats.every((s) => mtimeMs >= s.mtimeMs)
  } catch {
    return false
  }
}

// Edges of the visible drawing, as 0–1 fractions of the canvas.
async function findDrawing(file) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .extractChannel(3)
    .resize(GRID, GRID, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true })
  const { width: w, height: h } = info

  // Group touching pixels into marks, so stray specks can be dropped.
  const seen = new Uint8Array(w * h)
  const marks = []
  for (let start = 0; start < data.length; start++) {
    if (seen[start] || data[start] < ALPHA_MIN) continue
    const mark = { size: 0, left: w, top: h, right: 0, bottom: 0 }
    const stack = [start]
    seen[start] = 1
    while (stack.length) {
      const i = stack.pop()
      const x = i % w
      const y = (i - x) / w
      mark.size++
      mark.left = Math.min(mark.left, x)
      mark.right = Math.max(mark.right, x + 1)
      mark.top = Math.min(mark.top, y)
      mark.bottom = Math.max(mark.bottom, y + 1)
      for (let ny = Math.max(0, y - 1); ny <= Math.min(h - 1, y + 1); ny++)
        for (let nx = Math.max(0, x - 1); nx <= Math.min(w - 1, x + 1); nx++) {
          const n = ny * w + nx
          if (seen[n] || data[n] < ALPHA_MIN) continue
          seen[n] = 1
          stack.push(n)
        }
    }
    marks.push(mark)
  }
  if (!marks.length) return null

  const largest = marks.reduce((max, m) => Math.max(max, m.size), 0)
  const kept = marks.filter((m) => m.size >= largest * SPECK)
  return {
    left: Math.min(...kept.map((m) => m.left)) / w,
    top: Math.min(...kept.map((m) => m.top)) / h,
    right: Math.max(...kept.map((m) => m.right)) / w,
    bottom: Math.max(...kept.map((m) => m.bottom)) / h,
  }
}

// Square crop around the drawing in `colorFile`, in pixels of `file`, or null if
// it already fills enough of the canvas.
async function zoomCrop(file, colorFile) {
  const { width, height } = await sharp(file).metadata()
  const b = await findDrawing(colorFile)
  if (!b) return null
  const drawn = Math.max((b.right - b.left) * width, (b.bottom - b.top) * height)
  if (drawn / Math.max(width, height) >= ZOOM_BELOW) return null
  const side = Math.min(width, height, Math.round(drawn / ZOOM_FILL))
  const start = (from, to, length) =>
    Math.max(0, Math.min(length - side, Math.round(((from + to) / 2) * length - side / 2)))
  return { left: start(b.left, b.right, width), top: start(b.top, b.bottom, height), width: side, height: side }
}

const render = (file, size, quality, crop) =>
  (crop ? sharp(file).extract(crop) : sharp(file))
    .resize(size, size, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality, alphaQuality: 100 })

const files = (await readdir(SRC)).filter((f) => /\.(png|jpe?g|webp)$/i.test(f))

for (const file of files) {
  const src = path.join(SRC, file)
  const name = path.parse(file).name
  const isSketch = name.endsWith('_sketch')
  const outputs = [[`${name}.webp`, FULL_SIZE, 82]]
  if (!isSketch) outputs.push([`${name}_thumb.webp`, THUMB_SIZE, 80])

  let color = src
  if (isSketch) {
    const match = files.find((f) => path.parse(f).name === name.replace(/_sketch$/, ''))
    if (match) color = path.join(SRC, match)
    else console.warn(`images: no colored version of ${file} in ${SRC}/, so it can't be zoomed to match`)
  }

  let crop
  for (const [out, size, quality] of outputs) {
    const dest = path.join(OUT, out)
    if (await isFresh(dest, src, color)) continue
    if (crop === undefined) crop = await zoomCrop(src, color)
    await render(src, size, quality, crop).toFile(dest)
    console.log(`images: ${out}${crop ? ' (zoomed in)' : ''}`)
  }
}
