import type { Point } from '../types.ts'
import { type CutGraph, commonCutPerimeter } from './commonCuts.ts'
import { DXF_CONFIG } from './config.ts'
import { type Bbox, type Segment, type Shape, arcPoint, distance, emptyBbox, mergeBbox } from './geometry.ts'
import { shapeLength } from './length.ts'
import { sampleShape, shapeBbox, shapeEnd, shapeStart } from './sample.ts'

/** Контур до определения вложенности. */
export type ContourDraft = {
  points: Point[]
  closed: boolean
  lengthMm: number
  bbox: Bbox
  commonCut?: true
}

// ---------- Дубли ----------

/** Координата с точностью 1e-6 мм: «полное совпадение» с поправкой на шум float. */
const q = (v: number): number => Math.round(v * 1e6)
const pointKey = (p: Point): string => `${q(p.x)},${q(p.y)}`

function segmentKey(seg: Segment, reversed: boolean): string {
  const ordered = (points: Point[]): string => (reversed ? [...points].reverse() : points).map(pointKey).join(';')
  switch (seg.kind) {
    case 'line':
      return `L${ordered([seg.a, seg.b])}`
    case 'arc': {
      // Дуга однозначно задаётся центром и точками на ней; направление обхода не важно.
      const sweep = seg.t1 - seg.t0
      const points = [0, 0.25, 0.5, 0.75, 1].map((k) => arcPoint(seg, seg.t0 + sweep * k))
      return `A${pointKey(seg.c)}|${ordered(points)}`
    }
    case 'spline':
      return `S${seg.degree}|${seg.knots.join(',')}|${seg.weights?.join(',') ?? ''}|${seg.controlPoints.map(pointKey).join(';')}`
    case 'polyline':
      return `P${ordered(seg.points)}`
  }
}

/** Ключ объекта, одинаковый для копии и для копии, нарисованной в обратную сторону. */
function shapeKey(shape: Shape): string {
  const forward = shape.segments.map((s) => segmentKey(s, false)).join('/')
  const backward = [...shape.segments]
    .reverse()
    .map((s) => segmentKey(s, true))
    .join('/')
  return `${shape.closed ? 'C' : 'O'}:${forward < backward ? forward : backward}`
}

/** Числовой хеш двух целых (координат ячейки или квантованной точки). Коллизии допустимы. */
const hash2 = (x: number, y: number): number => Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663)

/**
 * Быстрый хеш объекта: у дублей (в том числе нарисованных в обратную сторону) он совпадает.
 * Сумма хешей концов не зависит от направления обхода.
 */
function quickShapeHash(shape: Shape): number {
  const a = shapeStart(shape)
  const b = shapeEnd(shape)
  const ends = (hash2(q(a.x), q(a.y)) + hash2(q(b.x), q(b.y))) | 0
  return ends ^ Math.imul(shape.segments.length, 0x9e3779b1) ^ (shape.closed ? 1 : 0)
}

/**
 * Удаляет полностью совпадающие дубли объектов (ТЗ 3.4).
 * Полный ключ строится только для объектов с совпавшим быстрым хешем: дубли редки,
 * а строка на каждый объект в больших файлах заметно тормозит разбор.
 */
export function removeDuplicateShapes(shapes: readonly Shape[]): { shapes: Shape[]; removed: number } {
  const hashes = shapes.map(quickShapeHash)
  const hashCount = new Map<number, number>()
  for (const h of hashes) hashCount.set(h, (hashCount.get(h) ?? 0) + 1)

  const seen = new Set<string>()
  const unique: Shape[] = []
  shapes.forEach((shape, i) => {
    if (hashCount.get(hashes[i]!)! > 1) {
      const key = shapeKey(shape)
      if (seen.has(key)) return
      seen.add(key)
    }
    unique.push(shape)
  })
  return { shapes: unique, removed: shapes.length - unique.length }
}

// ---------- Склейка в контуры ----------

type Piece = { shape: Shape; reversed: boolean }

function makeContour(pieces: readonly Piece[], closed: boolean, tolerance: number): ContourDraft {
  const points: Point[] = []
  const bbox = emptyBbox()
  let lengthMm = 0
  for (const { shape, reversed } of pieces) {
    const part = sampleShape(shape)
    if (reversed) part.reverse()
    // Стык соседних объектов совпадает с точностью до допуска – точку не дублируем.
    points.push(...(points.length > 0 ? part.slice(1) : part))
    mergeBbox(bbox, shapeBbox(shape))
    lengthMm += shapeLength(shape)
  }
  if (closed && points.length > 1 && distance(points[0]!, points[points.length - 1]!) <= tolerance) points.pop()
  return { points, closed, lengthMm, bbox }
}

/**
 * Собирает проходы по совпадающим концам (ТЗ 3.4). В группе с общим резом
 * наружный периметр и внутренние линии идут отдельными проходами.
 */
export function buildContours(shapes: readonly Shape[], tolerance: number = DXF_CONFIG.joinToleranceMm): {
  contours: ContourDraft[]
  ambiguousBranches: boolean
} {
  const contours: ContourDraft[] = []
  const open: Shape[] = []
  for (const shape of shapes) {
    if (shape.closed) contours.push(makeContour([{ shape, reversed: false }], true, tolerance))
    else if (shape.segments.length === 1) open.push(shape)
    else {
      // К общей линии можно примкнуть и в промежуточной вершине открытой полилинии.
      for (const segment of shape.segments) open.push({ ...shape, segments: [segment] })
    }
  }

  // Узлы – концы объектов, совпадающие с точностью до допуска. Поиск соседей через сетку
  // с ячейкой в допуск. Ячейки адресуются числовым хешем: при коллизии в корзину попадут
  // узлы чужой ячейки, но расстояние всё равно проверяется.
  const nodes: CutGraph['nodes'] = []
  const grid = new Map<number, number[]>()
  const cell = (v: number): number => Math.floor(v / tolerance)
  const nodeAt = (p: Point): number => {
    const cx = cell(p.x)
    const cy = cell(p.y)
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(hash2(cx + dx, cy + dy))
        if (!bucket) continue
        for (const id of bucket) {
          if (distance(nodes[id]!.point, p) <= tolerance) return id
        }
      }
    }
    const id = nodes.length
    nodes.push({ point: p, exits: [] })
    const key = hash2(cx, cy)
    const bucket = grid.get(key)
    if (bucket) bucket.push(id)
    else grid.set(key, [id])
    return id
  }

  // Объединяем концы в порядке координат, чтобы один и тот же набор точек давал те же узлы.
  const endpoints = open.flatMap((shape, i) => [
    { point: shapeStart(shape), exit: 2 * i },
    { point: shapeEnd(shape), exit: 2 * i + 1 },
  ])
  endpoints.sort((a, b) => a.point.x - b.point.x || a.point.y - b.point.y)
  const nodeByExit: number[] = []
  for (const { point, exit } of endpoints) {
    const id = nodeAt(point)
    nodeByExit[exit] = id
    nodes[id]!.exits.push(exit)
  }

  const graph: CutGraph = { shapes: open, nodes, nodeByExit }
  const used = new Uint8Array(open.length)
  const common = new Uint8Array(open.length)
  const seen = new Uint8Array(nodes.length)
  const piece = (exit: number): Piece => ({ shape: open[exit >> 1]!, reversed: exit % 2 === 1 })
  let ambiguousBranches = false
  nodes.forEach(({ exits }, start) => {
    if (exits.length < 3 || seen[start]) return
    const component = [start]
    const edges: number[] = []
    seen[start] = 1
    for (const id of component) {
      for (const exit of nodes[id]!.exits) {
        if (exit % 2 === 0) edges.push(exit >> 1)
        const next = nodeByExit[exit ^ 1]!
        if (seen[next]) continue
        seen[next] = 1
        component.push(next)
      }
    }

    const perimeter = commonCutPerimeter(graph, component, edges)
    if (!perimeter) {
      ambiguousBranches = true
      return
    }
    contours.push(makeContour(perimeter.map(piece), true, tolerance))
    for (const edge of edges) common[edge] = 1
    for (const exit of perimeter) used[exit >> 1] = 1
    for (const exit of perimeter) {
      const node = nodes[nodeByExit[exit]!]!
      node.exits = node.exits.filter((candidate) => !used[candidate >> 1])
    }
  })

  // После выделения периметров общие линии идут цепочками между их точками.
  // В неоднозначной группе заканчиваем проход на каждом разветвлении.
  const walk = (start: number): void => {
    const pieces: Piece[] = []
    let exit = start
    let end: number
    for (;;) {
      used[exit >> 1] = 1
      pieces.push(piece(exit))
      end = nodeByExit[exit ^ 1]!
      const exits = nodes[end]!.exits
      if (exits.length !== 2) break
      const next = exits.find((candidate) => !used[candidate >> 1])
      if (next === undefined) break
      exit = next
    }
    const contour = makeContour(pieces, end === nodeByExit[start], tolerance)
    if (common[start >> 1]) contour.commonCut = true
    contours.push(contour)
  }
  for (const { exits } of nodes) {
    if (exits.length === 2) continue
    for (const exit of exits) if (!used[exit >> 1]) walk(exit)
  }
  for (let edge = 0; edge < open.length; edge++) {
    if (!used[edge]) walk(2 * edge)
  }

  return { contours, ambiguousBranches }
}

// ---------- Вложенность ----------

function polygonArea(points: readonly Point[]): number {
  let sum = 0
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!
    const b = points[(i + 1) % points.length]!
    sum += a.x * b.y - b.x * a.y
  }
  return Math.abs(sum) / 2
}

/** Точка внутри многоугольника - метод луча. */
function pointInPolygon(p: Point, polygon: readonly Point[]): boolean {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!
    const b = polygon[j]!
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

const bboxInside = (inner: Bbox, outer: Bbox): boolean =>
  inner.minX >= outer.minX - 1e-9 &&
  inner.minY >= outer.minY - 1e-9 &&
  inner.maxX <= outer.maxX + 1e-9 &&
  inner.maxY <= outer.maxY + 1e-9

/**
 * Внешний контур не вложен ни в один замкнутый (ТЗ 3.4).
 * A внутри B, если bbox A лежит внутри bbox B и точка A внутри многоугольника B.
 * Проверяются три точки A и берётся большинство – на случай, если одна легла на границу B.
 * B должен быть больше A по площади, иначе два совпадающих контура «содержали» бы друг друга.
 *
 * Чтобы не сравнивать каждый контур со всеми (на тысячах отверстий это секунды),
 * замкнутые контуры раскладываются по сетке: B, содержащий A, обязательно содержит
 * центр габарита A, поэтому кандидаты – только контуры из ячейки этого центра.
 */
export function outerContourFlags(contours: readonly ContourDraft[]): boolean[] {
  const areas = contours.map((c) => (c.closed ? polygonArea(c.points) : 0))
  const containers = contours.flatMap((c, index) => (c.closed && areas[index]! > 0 ? [index] : []))
  if (containers.length === 0) return contours.map(() => true)

  const world = emptyBbox()
  for (const i of containers) mergeBbox(world, contours[i]!.bbox)
  const side = Math.min(128, Math.ceil(Math.sqrt(containers.length)))
  const cellWidth = (world.maxX - world.minX) / side || 1
  const cellHeight = (world.maxY - world.minY) / side || 1
  const column = (x: number): number => Math.min(side - 1, Math.max(0, Math.floor((x - world.minX) / cellWidth)))
  const row = (y: number): number => Math.min(side - 1, Math.max(0, Math.floor((y - world.minY) / cellHeight)))
  const cells: number[][] = Array.from({ length: side * side }, () => [])
  for (const i of containers) {
    const { bbox } = contours[i]!
    for (let cy = row(bbox.minY); cy <= row(bbox.maxY); cy++) {
      for (let cx = column(bbox.minX); cx <= column(bbox.maxX); cx++) cells[cy * side + cx]!.push(i)
    }
  }

  return contours.map((a, index) => {
    // У распознанной общей линии уже есть охватывающий её периметр.
    if (a.commonCut) return false
    const centerX = (a.bbox.minX + a.bbox.maxX) / 2
    const centerY = (a.bbox.minY + a.bbox.maxY) / 2
    const n = a.points.length
    const probes = [a.points[0]!, a.points[Math.floor(n / 3)]!, a.points[Math.floor((2 * n) / 3)]!]
    for (const i of cells[row(centerY) * side + column(centerX)]!) {
      const b = contours[i]!
      if (i === index || areas[i]! <= areas[index]! || !bboxInside(a.bbox, b.bbox)) continue
      const hits = probes.filter((p) => pointInPolygon(p, b.points)).length
      if (hits >= 2) return false
    }
    return true
  })
}
