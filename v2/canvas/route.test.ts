import { test } from 'node:test'
import assert from 'node:assert/strict'
import { route } from './route.js'

const start = {x:0,y:0,side:'right'}, end = {x:300,y:0,side:'left'}
const path = 'M0,0 C150,0 150,0 300,0'
const box = {x:125,y:-30,width:50,height:60}

test('preserves exact spelling and skips empty space inside cubic bounds', () => {
  assert.equal(route(path,start,end,[]),path)
  const curve = 'M0,0 C150,0 150,200 300,200'
  assert.equal(route(curve,start,{...end,y:200},[{...box,x:20,y:120}]),curve)
})

// Sample the actual rendered lines and quadratics, including corner cuts.
function check(result:string, boxes:typeof box[], target=end) {
  assert.ok(result.startsWith('M0,0 L'))
  assert.ok(result.includes(' Q'))
  const values = result.match(/[-+\.\de]+/gi)!.map(Number)
  let x = values.shift()!, y = values.shift()!
  for (const op of result.match(/[LQ]/g)!) {
    const cx = values.shift()!, cy = values.shift()!
    const X = op==='L'?cx:values.shift()!, Y = op==='L'?cy:values.shift()!
    for (let i=0;i<=200;i++) {
      const t=i/200, u=1-t
      const px=u*u*x+2*u*t*cx+t*t*X, py=u*u*y+2*u*t*cy+t*t*Y
      for (const r of boxes)
        assert.ok(px<r.x || px>r.x+r.width || py<r.y || py>r.y+r.height)
    }
    x=X
    y=Y
  }
  assert.deepEqual([x,y],[target.x,target.y])
}

test('rounds around overlapping rectangles and thin blockers',()=>{
  for (const boxes of [[box,{...box,x:160,y:0}], [{...box,x:101.123,width:.001}], [{...box,x:9}]])
    check(route(path,start,end,boxes),boxes)
})

test('routes around the backs of outward-facing ports',()=>{
  const result=route(path,{...start,side:'left'},{...end,side:'right'},[box])
  assert.match(result,/^M0,0 L-/)
  check(result,[box,{...box,x:1},{...box,x:249}])
})

test('vertical ports and 50 obstacles',()=>{
  const target={x:0,y:600,side:'top'}
  const boxes=Array.from({length:50},(_,i)=>({x:-20,y:50+i*10,width:40,height:5}))
  const result=route('M0 0 C0 300 0 300 0 600',{...start,side:'bottom'},target,boxes)
  assert.match(result,/^M0,0 L0,[1-9]/)
  check(result,boxes,target)
})
