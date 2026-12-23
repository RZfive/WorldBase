import { superellipseIcon } from './superellipse-icon'
import type { FunctionalComponent } from 'vue'
import {
  Ellipsis, PanelRight, Pause, ArrowUp, ListTree, Plus,
  ArrowDownToLine, ArrowUpFromLine, ArrowUpRight, ArrowLeft, ArrowRight, X, Bell, BookOpen, Bot, Box,
  Brain, Brush, CalendarClock, Cat, Check, ChevronRight, CircleAlert,
  CircleCheck, CircleHelp, CircleUserRound, CircleX, ClipboardList, Clock,
  CodeXml, Copy, Database, File, FileText, Flag, Flower2, Folder, FolderOpen,
  Globe, Hammer, Headphones, Hourglass, Image, Info, Laptop, Layers, Link2, MessageSquare, MessageSquarePlus,
  Moon, Package, Palette, Paperclip, PawPrint, Pencil, Pin, Play, Plug,
  Puzzle, Redo2, RefreshCw, Rocket, Scissors, Search, Settings, Shield, Skull,
  Smile, Sparkles, Square, Sun, Table, Target, Timer, Trash2, Undo2,
  UserRound, Users, WandSparkles, Wrench, Zap,
} from '@lucide/vue'

const BASE_UI_ICONS = {
  more: Ellipsis, 'panel-right': PanelRight, pause: Pause, 'arrow-up': ArrowUp, 'list-tree': ListTree,
  'arrow-down-to-line': ArrowDownToLine, 'arrow-up-from-line': ArrowUpFromLine,
  'arrow-up-right': ArrowUpRight, bell: Bell, book: BookOpen, bot: Bot, box: Box,
  'arrow-left': ArrowLeft, 'arrow-right': ArrowRight, x: X,
  brain: Brain, brush: Brush, calendar: CalendarClock, cat: Cat, check: Check,
  'chevron-right': ChevronRight, alert: CircleAlert, success: CircleCheck,
  help: CircleHelp, user: CircleUserRound, error: CircleX, clipboard: ClipboardList,
  clock: Clock, copy: Copy, code: CodeXml, database: Database, file: File, document: FileText,
  flag: Flag, flower: Flower2, folder: Folder, 'folder-open': FolderOpen,
  globe: Globe, hammer: Hammer, headphones: Headphones, hourglass: Hourglass, image: Image, info: Info,
  laptop: Laptop, layers: Layers, link: Link2, message: MessageSquare, 'message-plus': MessageSquarePlus, moon: Moon,
  package: Package, palette: Palette, paperclip: Paperclip, paw: PawPrint,
  pencil: Pencil, pin: Pin, play: Play, plug: Plug, plus: Plus, puzzle: Puzzle,
  redo: Redo2, refresh: RefreshCw, rocket: Rocket, scissors: Scissors, search: Search,
  settings: Settings, shield: Shield, skull: Skull, smile: Smile,
  sparkles: Sparkles, stop: Square, sun: Sun, table: Table, target: Target,
  timer: Timer, trash: Trash2, undo: Undo2, person: UserRound, users: Users,
  wand: WandSparkles, wrench: Wrench, zap: Zap,
} as const
export const UI_ICONS = Object.fromEntries(Object.entries(BASE_UI_ICONS).map(([key, icon])=>[key,superellipseIcon(icon as FunctionalComponent)])) as Record<keyof typeof BASE_UI_ICONS, FunctionalComponent>
export type UiIconName = keyof typeof UI_ICONS

// Legacy saved icon strings remain readable without changing project/profile data.
export const EMOJI_ICON_NAMES: Record<string, UiIconName> = {
  '💬':'message','🤖':'bot','✍':'pencil','📂':'folder-open','📁':'folder','📄':'document',
  '💻':'laptop','🌐':'globe','🌍':'globe','🔍':'search','⏳':'hourglass','❌':'error',
  '🚀':'rocket','📤':'arrow-up-from-line','🗑':'trash','🪄':'wand','✏':'pencil',
  '📦':'package','↗':'arrow-up-right','▶':'play','⏹':'stop','📥':'arrow-down-to-line',
  '🔄':'refresh','📌':'pin','✨':'sparkles','🔧':'wrench','⚡':'zap','⚠':'alert',
  '🔌':'plug','✅':'success','ℹ':'info','🧹':'brush','📋':'clipboard','📝':'pencil',
  '🕒':'clock','🗄':'database','🗃':'database','🔨':'hammer','🗓':'calendar','🧠':'brain',
  '👥':'users','🏁':'flag','⏱':'timer','✎':'pencil','🎨':'palette','⚙':'settings',
  '🖼':'image','↩':'undo','☀':'sun','🌙':'moon','🙂':'smile','👩‍💻':'code',
  '🧑‍🚀':'rocket','🦊':'cat','🐼':'paw','🌸':'flower','🎯':'target','✂':'scissors',
  '💀':'skull','🧩':'puzzle','👤':'person','📊':'table','🎞':'layers','📎':'paperclip',
  '📱':'laptop','💾':'database','✖':'error','☑':'success',
}
const segmenter = new Intl.Segmenter('en', { granularity:'grapheme' })
export function isUiEmoji(value: string): boolean {
  return /\p{Extended_Pictographic}|\u20e3/u.test(value)
}
export function uiIconName(value: string): UiIconName {
  const name = value.replace(/^svg:/, '').replace(/[\uFE0E\uFE0F]/g, '')
  return EMOJI_ICON_NAMES[name] || (name in UI_ICONS ? name as UiIconName : 'user')
}
export function plainUiText(value: string): string {
  return [...segmenter.segment(value.replace(/svg:[\w-]+/g, ''))].filter(({segment})=>!isUiEmoji(segment)).map(({segment})=>segment).join('').replace(/ {2,}/g,' ').trim()
}
export function normalizeUiIcon(value: string): string {
  const glyphs = [...segmenter.segment(value.trim())]
  return glyphs.length === 1 && isUiEmoji(glyphs[0].segment) ? `svg:${uiIconName(glyphs[0].segment)}` : value
}
export function uiTextParts(value: string): Array<{text?: string; icon?: UiIconName}> {
  const parts: Array<{text?: string; icon?: UiIconName}> = []
  for(const token of value.split(/(svg:[\w-]+)/g)) {
    if(token.startsWith('svg:')) { parts.push({icon:uiIconName(token)}); continue }
    for(const {segment} of segmenter.segment(token)) {
      if(isUiEmoji(segment)) parts.push({icon:uiIconName(segment)})
      else if(parts.at(-1)?.text !== undefined) parts.at(-1)!.text += segment
      else parts.push({text:segment})
    }
  }
  return parts
}
export const UI_ICON_CHOICES: UiIconName[] = ['globe','palette','settings','rocket','package','folder','code','document','bot','users','user','smile','cat','paw','flower','target','zap','brain','book','image']
