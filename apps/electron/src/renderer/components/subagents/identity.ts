export interface SubagentIdentity {
  name: string
  avatar: string
  hue: number
}

// Presentation only: names and faces are derived from the stable task id so a
// dispatched agent keeps its identity across reloads and history restores.
const CHINESE_NAMES = [
  '小橘', '团子', '奶糖', '芝麻', '豆包', '云朵', '布丁', '糯米',
  '年糕', '麻薯', '桃桃', '芋圆', '海苔', '波波', '栗子', '软糖',
  '阿圆', '小鲤', '花卷', '泡芙', '陈皮', '椰果', '汤圆', '可可',
  '小鹿', '阿柴', '奶酪', '薯饼', '青团', '柚子', '棉花', '小葵'
] as const

const ENGLISH_NAMES = [
  'Mochi', 'Boba', 'Tofu', 'Pip', 'Bean', 'Nori', 'Pudding', 'Peach',
  'Latte', 'Mango', 'Kiwi', 'Olive', 'Biscuit', 'Waffle', 'Cookie', 'Sprout',
  'Dumpling', 'Noodle', 'Pickle', 'Clover', 'Hazel', 'Maple', 'Pebble', 'Poppy',
  'Juniper', 'Sesame', 'Taro', 'Matcha', 'Sushi', 'Bagel', 'Coco', 'Honey'
] as const

// SVG face ids rendered by SubagentAvatarFace.vue. Kept as stable keys rather
// than glyphs so the same task always draws the same face.
const AVATARS = [
  'fox', 'cat', 'bunny', 'panda', 'koala', 'tiger', 'lion', 'frog',
  'monkey', 'penguin', 'chick', 'owl', 'octopus', 'unicorn', 'bee', 'turtle',
  'whale', 'dolphin', 'butterfly', 'hedgehog', 'otter', 'cow', 'pig', 'hamster',
  'mouse', 'dino', 'peacock', 'parrot', 'ladybug', 'puffer', 'crab', 'snail'
] as const

function hash (text: string, salt: number): number {
  let value = (0x811c9dc5 ^ salt) >>> 0
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index)
    value = Math.imul(value, 0x01000193) >>> 0
  }
  return value >>> 0
}

function namesFor (language = 'zh'): readonly string[] {
  return String(language).toLowerCase().startsWith('zh') ? CHINESE_NAMES : ENGLISH_NAMES
}

/** Identity per task in a batch; names and avatars stay unique while the pool allows. */
export function subagentIdentities (taskIds: Iterable<string>, language = 'zh'): Map<string, SubagentIdentity> {
  const names = namesFor(language)
  const usedNames = new Set<string>()
  const usedAvatars = new Set<string>()
  const identities = new Map<string, SubagentIdentity>()
  for (const taskId of taskIds) {
    if (identities.has(taskId)) continue
    const nameSeed = hash(taskId + '\u0000name', 0x9e3779b9)
    let nameIndex = nameSeed % names.length
    for (let step = 0; step < names.length && usedNames.has(names[nameIndex]); step++) {
      nameIndex = (nameIndex + 1) % names.length
    }
    const cycle = Math.floor(identities.size / names.length)
    const baseName = names[nameIndex]
    const name = cycle ? baseName + '·' + (cycle + 1) : baseName
    usedNames.add(baseName)
    const avatarSeed = hash(taskId + '\u0000avatar', 0x85ebca6b)
    let avatarIndex = avatarSeed % AVATARS.length
    for (let step = 0; step < AVATARS.length && usedAvatars.has(AVATARS[avatarIndex]); step++) {
      avatarIndex = (avatarIndex + 1) % AVATARS.length
    }
    const avatar = AVATARS[avatarIndex]
    usedAvatars.add(avatar)
    const hue = hash(taskId + '\u0000hue', 0xc2b2ae35) % 360
    identities.set(taskId, { name, avatar, hue })
    if (usedNames.size === names.length) usedNames.clear()
    if (usedAvatars.size === AVATARS.length) usedAvatars.clear()
  }
  return identities
}

export function subagentIdentity (taskId: string, language = 'zh'): SubagentIdentity {
  return subagentIdentities([taskId], language).get(taskId)!
}
