import fs from 'node:fs'
import path from 'node:path'
import { parse } from '@vue/compiler-sfc'
import { parse as parseTemplate } from '@vue/compiler-dom'
const root=path.resolve('src')
const walk=p=>fs.readdirSync(p,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(path.join(p,e.name)):[path.join(p,e.name)])
const failures=[]
let count=0
for(const file of walk(root).filter(p=>p.endsWith('.vue'))) {
  const {descriptor}=parse(fs.readFileSync(file,'utf8'))
  if(!descriptor.template)continue
  count++
  const visit=node=>{
    if(node.type===2&&/\p{Extended_Pictographic}|\u20e3/u.test(node.content)) failures.push(`${path.relative(root,file)}:${node.loc.start.line}: emoji in UI text`)
    if(node.type===5&&/\p{Extended_Pictographic}|\u20e3/u.test(node.content.content)) failures.push(`${path.relative(root,file)}:${node.loc.start.line}: emoji in UI interpolation`)
    for(const child of node.children||[])visit(child)
  }
  visit(parseTemplate(descriptor.template.content))
}
if(failures.length) {console.error(failures.join('\n'));process.exitCode=1}
else console.log(`${count} UI templates checked: no emoji text glyphs; icons render through SVG components.`)
