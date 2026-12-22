import type { LightAppSource, LightAppSummary } from '../../../shared/lightapps'
import voice from './examples/voice.tsx.txt?raw'
import budget from './examples/budget.tsx.txt?raw'
import palette from './examples/palette.tsx.txt?raw'
import styles from './examples/base.css?raw'

export const lightAppExamples = [
  { id: 'voice', name: '旁白时长检查', description: '按镜头时长和语速检查旁白，让 AI 精简超长句。', icon: 'layers', accent: '#8272df' },
  { id: 'budget', name: '项目预算', description: '记录明细，在对话里查询余额，生成支出建议。', icon: 'table', accent: '#23987d' },
  { id: 'palette', name: '灵感配色', description: '从一句描述生成配色，复制并收藏喜欢的色板。', icon: 'palette', accent: '#5599b5' }
]
function schema (properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const sources: Record<string, Omit<LightAppSource, 'name'>> = {
  voice: {
    tsx: voice,
    surfaces: ['chat', 'launchpad', 'canvas', 'workspace', 'files', 'bot', 'automation'],
    permissions: ['db', 'agent.run', 'context.read', 'files.read'],
    actions: [{
      name: 'checkDuration',
      description: '检查一组分镜的旁白能否在各自的秒数内读完。省略参数时使用保存的语速和留白。Check voiceover timing.',
      inputSchema: schema({
        shots: { type: 'array', items: schema({ text: { type: 'string' }, seconds: { type: 'number', minimum: 0 } }, ['text', 'seconds']) },
        speed: { type: 'number', minimum: 1, maximum: 12 }, pause: { type: 'number', minimum: 0, maximum: 30 }
      }, ['shots']),
      code: [
        'const speed = input.speed ?? state.speed ?? 4, pause = input.pause ?? state.pause ?? .5',
        'return input.shots.map(({text,seconds},i)=>{',
        "  const count = [...text.replace(/[\\s\\p{P}]/gu,'')].length",
        '  const limit = Math.max(0,Math.floor((seconds-pause)*speed + 1e-7))',
        '  return {shot:i+1,seconds,count,limit,excess:Math.max(0,count-limit)}',
        '})'
      ].join('\n')
    }]
  },
  budget: {
    tsx: budget, surfaces: ['chat', 'launchpad', 'workspace', 'bot', 'automation'], permissions: ['db', 'agent.run'],
    actions: [{
      name: 'balance', description: '计算项目总预算、已支出、剩余金额与条数，单位为元。Get project budget balance.',
      inputSchema: schema({}),
      code: 'const total=state.total??6000;const entries=state.entries||[];const spent=entries.reduce((n,x)=>n+Math.round(x.amount*100),0);return {total,spent:spent/100,remaining:(Math.round(total*100)-spent)/100,count:entries.length}'
    }, {
      name: 'addExpense', description: '在项目预算中新增一笔支出，amount 单位为元。Record one expense.',
      mutates: true,
      inputSchema: schema({ label: { type: 'string', minLength: 1, maxLength: 120 }, amount: { type: 'number', minimum: 0.01, maximum: 100000000 } }, ['label', 'amount']),
      code: 'if(!input.label.trim()) throw Error("Missing label"); const item={label:input.label.trim(),amount:Math.round(input.amount*100)/100}; state.entries=[item,...(state.entries||[])]; return item'
    }]
  },
  palette: {
    tsx: palette, surfaces: ['chat', 'launchpad', 'canvas', 'workspace', 'bot'], permissions: ['db', 'agent.run', 'context.read'],
    actions: [{
      name: 'listPalettes', description: '取最近收藏的色板和十六进制色值。List saved color palettes.',
      inputSchema: schema({}),
      code: 'return (state.saved||[]).slice(0, 20)'
    }]
  }
}

export function lightAppExample (id: string): LightAppSource {
  const details = lightAppExamples.find(x => x.id === id)
  if (!details) throw new Error('Unknown template')
  const source = sources[id]
  const tsx = source.tsx + '\nconst style=document.createElement("style");style.textContent=' +
    JSON.stringify(styles + '\n:root{--tone:' + details.accent + '}') + ';document.head.append(style);'
  return { name: details.name, description: details.description, ...source, tsx }
}
export async function installLightAppExample (id: string, labels?: { name: string; description: string }): Promise<LightAppSummary> {
  const source = lightAppExample(id)
  if (labels) { source.name = labels.name; source.description = labels.description }
  return (await window.electronAPI!.lightapps.save(source)).app
}
