import { cloneVNode, type FunctionalComponent, type VNode } from 'vue'

/** Same superellipse(1.5) curvature as the desktop surfaces, in SVG coordinates. */
export function superellipseRectPath(x: number, y: number, width: number, height: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  const point = (value: number) => Number(value.toFixed(4))
  const power = 2 / (2 ** 1.5)
  const signed = (value: number) => Math.sign(value) * Math.abs(value) ** power
  let path = `M${point(x+r)} ${point(y)}L${point(x+width-r)} ${point(y)}`
  const centers = [[x+width-r,y+r,-Math.PI/2],[x+width-r,y+height-r,0],[x+r,y+height-r,Math.PI/2],[x+r,y+r,Math.PI]]
  for (const [cx,cy,start] of centers) {
    for (let i=0;i<=12;i++) {
      const angle=start+Math.PI/2*i/12
      path+=`L${point(cx+r*signed(Math.cos(angle)))} ${point(cy+r*signed(Math.sin(angle)))}`
    }
  }
  return path+'Z'
}

export function superellipseIcon(component: unknown): FunctionalComponent {
  return (props, context) => {
    const vnode = (component as FunctionalComponent)(props,context) as VNode
    const definition = vnode.props?.icon
    if (!definition?.node) return vnode
    return cloneVNode(vnode,{icon:{...definition,node:definition.node.map(([tag, attrs]: [string, Record<string,string>])=>{
      if(tag!=='rect') return [tag,attrs]
      const {x='0',y='0',width,height,rx='2',ry: _ry,...rest}=attrs
      const values=[x,y,width,height,rx].map(Number)
      if(values.some(v=>!Number.isFinite(v))) return [tag,attrs]
      return ['path',{...rest,d:superellipseRectPath(values[0],values[1],values[2],values[3],values[4])}]
    })}})
  }
}
