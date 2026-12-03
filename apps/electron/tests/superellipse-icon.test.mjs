import test from 'node:test'
import assert from 'node:assert/strict'
import { h } from 'vue'
import { renderToString } from '@vue/server-renderer'
import { superellipseRectPath } from '../src/renderer/lib/superellipse-icon.ts'
import { UI_ICONS } from '../src/renderer/lib/ui-icons.ts'
test('SVG rectangle corners follow continuous curvature without changing icon bounds or circle semantics',async()=>{
  const path=superellipseRectPath(4,8,16,12,2)
  assert.ok(path.startsWith('M6 8L18 8'));assert.ok(path.endsWith('Z'))
  const image=await renderToString(h(UI_ICONS.image,{'aria-label':'image'}))
  assert.match(image,/<svg/);assert.doesNotMatch(image,/<rect/);assert.match(image,/<circle/)
  const robot=await renderToString(h(UI_ICONS.bot))
  assert.doesNotMatch(robot,/<rect/);assert.match(robot,/M6 8L18 8/)
  const person=await renderToString(h(UI_ICONS.user))
  assert.match(person,/<circle/)
})
