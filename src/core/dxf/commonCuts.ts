import type { Point } from '../types.ts'
import { EPS, type Shape } from './geometry.ts'
import { sampleShape } from './sample.ts'

/** У ребра i два направления: 2i от начала и 2i + 1 от конца. */
export type CutGraph = {
  shapes: Shape[]
  nodes: { point: Point; exits: number[] }[]
  nodeByExit: number[]
}

/**
 * Находит наружную границу группы с общими линиями реза.
 * В каждом Т-стыке две линии должны идти по периметру, третья – в группу.
 */
export function commonCutPerimeter(graph: CutGraph, nodes: number[], edges: number[]): number[] | undefined {
  const { shapes, nodeByExit } = graph
  if (nodes.some((id) => ![2, 3].includes(graph.nodes[id]!.exits.length))) return

  const pointsByEdge = new Map<number, Point[]>()
  for (const edge of edges) {
    const points = sampleShape(shapes[edge]!)
    points[0] = graph.nodes[nodeByExit[2 * edge]!]!.point
    points[points.length - 1] = graph.nodes[nodeByExit[2 * edge + 1]!]!.point
    pointsByEdge.set(edge, points)
  }
  if (hasCrossings(pointsByEdge.values())) return

  // Чтобы обойти грань слева, на каждом стыке берём соседнее направление по часовой стрелке.
  const nextExit = new Map<number, number>()
  for (const id of nodes) {
    const { exits } = graph.nodes[id]!
    const ordered = exits.map((exit) => {
      const points = pointsByEdge.get(exit >> 1)!
      const reversed = exit % 2 === 1
      const from = reversed ? points.at(-1)! : points[0]!
      const along = reversed ? points.at(-2)! : points[1]!
      return { exit, angle: Math.atan2(along.y - from.y, along.x - from.x) }
    }).sort((a, b) => a.angle - b.angle)
    if (ordered.some((e, i) => i > 0 && e.angle === ordered[i - 1]!.angle)) return
    ordered.forEach(({ exit }, i) => {
      nextExit.set(exit ^ 1, ordered[(i + ordered.length - 1) % ordered.length]!.exit)
    })
  }

  const visited = new Set<number>()
  let perimeter: number[] | undefined
  for (const start of nextExit.keys()) {
    if (visited.has(start)) continue
    const face: number[] = []
    let exit = start
    let twiceArea = 0
    const origin = graph.nodes[nodeByExit[start]!]!.point
    do {
      visited.add(exit)
      face.push(exit)
      const points = pointsByEdge.get(exit >> 1)!
      const direction = exit % 2 === 0 ? 1 : -1
      for (let i = 1; i < points.length; i++) {
        twiceArea += direction * cross(origin, points[i - 1]!, points[i]!)
      }
      exit = nextExit.get(exit)!
    } while (exit !== start)
    // Внешняя грань обходится по часовой стрелке и имеет отрицательную площадь.
    if (twiceArea < -EPS) {
      if (perimeter) return
      perimeter = face
    }
  }
  if (!perimeter) return

  const boundaryNodes = new Set(perimeter.map((exit) => nodeByExit[exit]!))
  if (boundaryNodes.size !== perimeter.length) return
  if (nodes.some((id) => graph.nodes[id]!.exits.length === 3 && !boundaryNodes.has(id))) return
  return perimeter
}

function cross(origin: Point, a: Point, b: Point): number {
  return (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x)
}

type Span = { a: Point; b: Point; minX: number; maxX: number; minY: number; maxY: number; sideTolerance: number }

/** Пересечения вне общего конца делают выделение периметра неоднозначным. */
function hasCrossings(paths: Iterable<Point[]>): boolean {
  const spans: Span[] = []
  let totalWidth = 0
  let totalHeight = 0
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const points of paths) {
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      const length = Math.hypot(b.x - a.x, b.y - a.y)
      if (length === 0) return true
      const span: Span = {
        a,
        b,
        minX: Math.min(a.x, b.x),
        maxX: Math.max(a.x, b.x),
        minY: Math.min(a.y, b.y),
        maxY: Math.max(a.y, b.y),
        sideTolerance: EPS * length,
      }
      minX = Math.min(minX, span.minX)
      minY = Math.min(minY, span.minY)
      maxX = Math.max(maxX, span.maxX)
      maxY = Math.max(maxY, span.maxY)
      totalWidth += span.maxX - span.minX
      totalHeight += span.maxY - span.minY
      spans.push(span)
    }
  }

  // Перебираем пары по оси, на которой интервалы в среднем занимают меньшую долю габарита.
  const sweepY = totalHeight / (maxY - minY || 1) < totalWidth / (maxX - minX || 1)
  const [begin, end, otherBegin, otherEnd] = sweepY
    ? ['minY', 'maxY', 'minX', 'maxX'] as const
    : ['minX', 'maxX', 'minY', 'maxY'] as const
  spans.sort((a, b) => a[begin] - b[begin])
  for (let i = 0; i < spans.length; i++) {
    const a = spans[i]!
    for (let j = i + 1; j < spans.length; j++) {
      const b = spans[j]!
      if (b[begin] > a[end]) break
      if (b[otherBegin] > a[otherEnd] || a[otherBegin] > b[otherEnd]) continue
      if (spansCross(a, b)) return true
    }
  }
  return false
}

function spansCross(a: Span, b: Span): boolean {
  if ((a.a === b.a && a.b === b.b) || (a.a === b.b && a.b === b.a)) return true
  // Нулевой знак означает точку на прямой. Допуск здесь компенсирует только шум float.
  const side = (span: Span, point: Point): number => {
    const value = cross(span.a, span.b, point)
    return Math.abs(value) <= span.sideTolerance ? 0 : Math.sign(value)
  }
  const a1 = side(a, b.a)
  const a2 = side(a, b.b)
  const b1 = side(b, a.a)
  const b2 = side(b, a.b)
  if (a1 * a2 < 0 && b1 * b2 < 0) return true

  const inSpan = (span: Span, p: Point): boolean =>
    p !== span.a && p !== span.b && p.x >= span.minX && p.x <= span.maxX && p.y >= span.minY && p.y <= span.maxY
  return (a1 === 0 && inSpan(a, b.a)) || (a2 === 0 && inSpan(a, b.b))
    || (b1 === 0 && inSpan(b, a.a)) || (b2 === 0 && inSpan(b, a.b))
}
