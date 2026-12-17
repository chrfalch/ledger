type Point = { x: number; y: number }
type Port = Point & { side: string }
type Rect = Point & { width: number; height: number }
const point = (x: number, y: number) => ({ x, y })
const directions: Record<string, Point> = {
  top: point(0, -1), right: point(1, 0), bottom: point(0, 1), left: point(-1, 0),
}
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const mix = (a: Point, b: Point, t = .5) => point(a.x + (b.x-a.x)*t, a.y + (b.y-a.y)*t)
const xy = (p: Point) => p.x + ',' + p.y

// Subdivide only where the control polygon's bounds overlap a node.
function hits(a: Point, b: Point, c: Point, d: Point, r: Rect, depth = 0): boolean {
  if (Math.max(a.x,b.x,c.x,d.x) < r.x || Math.min(a.x,b.x,c.x,d.x) > r.x+r.width ||
      Math.max(a.y,b.y,c.y,d.y) < r.y || Math.min(a.y,b.y,c.y,d.y) > r.y+r.height) return false
  if (depth === 18) return true
  const ab = mix(a,b), bc = mix(b,c), cd = mix(c,d)
  const l = mix(ab,bc), h = mix(bc,cd), m = mix(l,h)
  return hits(a,ab,l,m,r,depth+1) || hits(m,h,cd,d,r,depth+1)
}

// Open interiors allow visibility along the edges of padded boxes.
function blocked(a: Point, b: Point, boxes: Rect[]) {
  const dx = b.x-a.x, dy = b.y-a.y
  for (const r of boxes) {
    if (Math.max(a.x,b.x) <= r.x || Math.min(a.x,b.x) >= r.x+r.width ||
        Math.max(a.y,b.y) <= r.y || Math.min(a.y,b.y) >= r.y+r.height) continue
    if (!dx || !dy) return true
    const x = (r.x-a.x)/dx, X = (r.x+r.width-a.x)/dx
    const y = (r.y-a.y)/dy, Y = (r.y+r.height-a.y)/dy
    if (Math.max(Math.min(x,X),Math.min(y,Y)) < Math.min(Math.max(x,X),Math.max(y,Y))) return true
  }
  return false
}

function rounded(points: Point[], radius: number) {
  let path = 'M' + xy(points[0])
  for (let i = 1; i < points.length-1; i++) {
    const a = points[i-1], b = points[i], c = points[i+1]
    const l = distance(a,b), h = distance(b,c), trim = Math.min(radius,l/2,h/2)
    if (trim) path += ' L'+xy(mix(b,a,trim/l))+' Q'+xy(b)+' '+xy(mix(b,c,trim/h))
  }
  return path+' L'+xy(points[points.length-1])
}

export function route(path: string, start: Port, end: Port, obstacles: Rect[]): string {
  if (!obstacles.length) return path
  const n = path.match(/[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/gi)?.map(Number)
  if (!n || n.length !== 8 || !obstacles.some(r => hits(start,point(n[2],n[3]),point(n[4],n[5]),end,r))) return path

  // Port dimensions are unknown. Reserve space immediately behind each handle.
  const offset = (p: Port, length: number) => {
    const v = directions[p.side]
    return point(p.x+length*v.x,p.y+length*v.y)
  }
  for (const pad of [12, 4, 1, .1]) {
    const boxes = obstacles.map(r => ({
      x:r.x-pad, y:r.y-pad, width:r.width+2*pad, height:r.height+2*pad,
    }))
    const a = offset(start,2*pad), b = offset(end,2*pad)
    if (blocked(start,a,boxes) || blocked(end,b,boxes)) continue
    for (const p of [start,end]) {
      const center = offset(p,-2*pad)
      boxes.push({ x:center.x-4*pad, y:center.y-4*pad, width:8*pad, height:8*pad })
    }
    const outward = (p: Port, from: Point, to: Point) => {
      const v = directions[p.side]
      return (to.x-from.x)*v.x + (to.y-from.y)*v.y >= 0
    }
    if (outward(start,a,b) && outward(end,b,a) && !blocked(a,b,boxes)) return rounded([start,a,b,end],pad)

    // A* on visible corners. Test edges lazily as vertices are expanded.
    const nodes = [a,b]
    for (const {x,y,width:w,height:h} of boxes)
      nodes.push(point(x,y),point(x+w,y),point(x,y+h),point(x+w,y+h))
    const cost = nodes.map(() => Infinity), estimate = nodes.map(p => distance(p,b))
    const prev: number[] = [], done = new Set<number>()
    cost[0] = 0
    while (true) {
      let i = -1, best = Infinity
      for (let j = 0; j < nodes.length; j++) {
        if (!done.has(j) && cost[j]+estimate[j] < best) {
          i = j
          best = cost[j]+estimate[j]
        }
      }
      if (i < 0) break
      if (i === 1) {
        const points: Point[] = [end]
        for (; i !== 0; i = prev[i]) points.push(nodes[i])
        return rounded([...points,a,start].reverse(),pad)
      }
      done.add(i)
      for (let j = 1; j < nodes.length; j++) {
        if (done.has(j)) continue
        if (i === 0 && !outward(start,a,nodes[j])) continue
        if (j === 1 && !outward(end,b,nodes[i])) continue
        const next = cost[i]+distance(nodes[i],nodes[j])
        if (next >= cost[j] || blocked(nodes[i],nodes[j],boxes)) continue
        cost[j] = next
        prev[j] = i
      }
    }
  }
  return path
}
