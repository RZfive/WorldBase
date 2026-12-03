import test from 'node:test'
import assert from 'node:assert/strict'
import { diagramWheelDelta, zoomDiagramAt, MIN_DIAGRAM_ZOOM, MAX_DIAGRAM_ZOOM } from '../src/renderer/components/chat/media/diagram-viewport.ts'

test('pinch preserves the diagram point under an off-center cursor', () => {
  const view={zoom: .8,x: 65,y:-20},anchor={x:210,y:90}
  const next=zoomDiagramAt(view,1.7,anchor)
  assert.ok(Math.abs((anchor.x-view.x)/view.zoom-(anchor.x-next.x)/next.zoom)<1e-9)
  assert.ok(Math.abs((anchor.y-view.y)/view.zoom-(anchor.y-next.y)/next.zoom)<1e-9)
})
test('zoom clamps to usable limits without changing the chosen anchor', () => {
  assert.equal(zoomDiagramAt({zoom:1,x:0,y:0},100).zoom,MAX_DIAGRAM_ZOOM)
  assert.equal(zoomDiagramAt({zoom:1,x:0,y:0},.001).zoom,MIN_DIAGRAM_ZOOM)
})
test('small trackpad deltas do not get rounded away', () => {
  const zoom=.84325
  const next=zoomDiagramAt({zoom,x:0,y:0},zoom*Math.exp(-.001))
  assert.ok(next.zoom<zoom&&next.zoom>zoom-.002)
})
test('wheel units and shift-wheel preserve two-dimensional panning', () => {
  assert.deepEqual(diagramWheelDelta({deltaX:1.25,deltaY:2.5,deltaMode:0,shiftKey:false},800),{x:1.25,y:2.5})
  assert.deepEqual(diagramWheelDelta({deltaX:1,deltaY:2,deltaMode:1,shiftKey:false},800),{x:16,y:32})
  assert.deepEqual(diagramWheelDelta({deltaX:0,deltaY:1,deltaMode:2,shiftKey:false},800),{x:0,y:800})
  assert.deepEqual(diagramWheelDelta({deltaX:0,deltaY:50,deltaMode:0,shiftKey:true},800),{x:50,y:0})
})
