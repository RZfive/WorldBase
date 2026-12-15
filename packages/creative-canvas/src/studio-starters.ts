import { createNode, createProject } from './document.ts'
import { appendShot } from './storyboard.ts'

export interface StudioStarter {
  id: string
  title: string
  genre: string
  image: string
  summary: string
  shots: { title: string; action: string; motion: string; seconds: number }[]
}

// Keep preview text and the editable storyboard on the same shot list. Vite
// resolves these local files for both its dev server and the packaged app.
export function studioStarters (zh: boolean): StudioStarter[] {
  const t = (cn: string, en: string) => zh ? cn : en
  const shot = (seconds: number, title: string, action: string, motion: string) => ({ seconds, title, action, motion })
  return [
    {
      id: 'moon', image: new URL('./ui/artwork/moon.jpg', import.meta.url).href,
      title: t('月下旅人', 'Moonlit Passage'), genre: t('奇幻短片', 'Fantasy'),
      summary: t('旅人穿过群山，在湖边停下。用一个远景、一处细节和一次回望，交代他走过的路。', 'A traveler pauses at a lake after crossing the mountains. A wide shot, a detail and one look back reveal the journey.'),
      shots: [
        shot(5, t('抵达', 'Arrival'), t('蓝调时刻的高山湖泊，披红色斗篷的旅人面向远山与巨大的月亮，湖面泛起细小涟漪。', 'At blue hour, a traveler in a red cape faces the peaks and an enormous moon. Ripples spread across the lake.'), t('远景缓慢推近', 'Slow push in from wide')),
        shot(4, t('风起', 'A gust'), t('特写，红色斗篷的磨损边缘被风吹起，背景是失焦的蓝色湖面与碎银般的月光。', 'Close on the frayed edge of the red cape lifting in the wind. Moonlight shimmers on the defocused blue water.'), t('低机位跟随布料', 'Low tracking shot')),
        shot(6, t('回望', 'Looking back'), t('从旅人肩后掠过，月下蜿蜒的山路消失在靛蓝色雾气里。', 'Over the traveler’s shoulder, a winding trail disappears into indigo mist under the moon.'), t('越肩向右环绕', 'Orbit right over the shoulder')),
      ],
    },
    {
      id: 'train', image: new URL('./ui/artwork/train.jpg', import.meta.url).href,
      title: t('开往盛夏', 'Summer Express'), genre: t('动画短片', 'Animation'),
      summary: t('一趟开往海边的慢车。沿着车身、窗边和海岸线，用三个镜头讲一段夏日旅程。', 'Take the slow train to the coast. Follow the carriage, the window and the shoreline in three shots.'),
      shots: [
        shot(5, t('驶出隧道', 'Into the light'), t('手绘动画，橘红色列车驶出隧道，穿过临海的石桥。白色积云高悬，海面波光闪动。', 'Hand-painted animation. An orange train emerges from a tunnel onto a seaside viaduct. Cumulus clouds tower over glittering water.'), t('平行跟拍', 'Track alongside')),
        shot(5, t('窗边的风', 'At the window'), t('手绘动画，橘红色车厢内，风吹动窗边的白窗帘，阳光一格一格扫过木座椅。', 'Hand-painted animation. Inside the orange train a breeze stirs a white curtain, and blocks of light slide across wooden seats.'), t('由近向远移焦', 'Rack focus to the distance')),
        shot(5, t('最后一节车厢', 'The last carriage'), t('手绘动画，橘红色列车沿湛蓝色海岸渐渐远去，向日葵在前景摇动。', 'Hand-painted animation. The orange train disappears along the blue coast as sunflowers sway in the foreground.'), t('固定机位，尾部留白', 'Hold the frame after the train leaves')),
      ],
    },
    {
      id: 'scent', image: new URL('./ui/artwork/scent.jpg', import.meta.url).href,
      title: t('琥珀光影', 'Amber Light'), genre: t('产品广告', 'Product film'),
      summary: t('让光线带出玻璃、木材与香水的质感，最后留出产品定格。', 'Let the light reveal glass, wood and fragrance before settling on a clean product frame.'),
      shots: [
        shot(4, t('晨光', 'Morning light'), t('木盖琥珀色香水瓶静置于浅色洞石，清晨的树影缓慢扫过玻璃。', 'An amber perfume bottle with a walnut cap sits on pale travertine. Morning leaf shadows drift across the glass.'), t('平视缓推', 'Slow eye-level push')),
        shot(4, t('折射', 'Refraction'), t('微距，金色晨光穿过琥珀色香水瓶底，光斑在粗糙的洞石表面流动。', 'Macro: golden light refracts through the base of the amber perfume bottle and moves across rough travertine.'), t('微距横移', 'Macro slide')),
        shot(4, t('瓶身定格', 'Hero frame'), t('木盖琥珀色香水瓶完整居中，米色墙面上的枝叶光影渐渐静止，保留两侧空间。', 'The full amber perfume bottle and walnut cap come to rest in the center. Leaf shadows settle on the cream wall, leaving space on both sides.'), t('缓慢拉远后停住', 'Pull back and hold')),
      ],
    },
    {
      id: 'cafe', image: new URL('./ui/artwork/cafe.jpg', import.meta.url).href,
      title: t('第一杯咖啡', 'The First Cup'), genre: t('人物纪实', 'Documentary'),
      summary: t('记录咖啡师开店前的几分钟。用手部细节、店内环境声和人物表情串起清晨。', 'Follow a barista before opening time. Small gestures, room tone and a glance out of the window carry the morning.'),
      shots: [
        shot(5, t('注水', 'The pour'), t('纪实摄影，穿深蓝衬衫的咖啡师从黑色细嘴壶缓慢注水。侧面窗光照亮蒸汽。', 'Documentary shot. A barista in navy slowly pours from a black gooseneck kettle. Side light catches the steam.'), t('中景，轻微手持', 'Handheld medium shot')),
        shot(4, t('闷蒸', 'Bloom'), t('白瓷滤杯里的咖啡粉缓缓膨胀，表面泛起细泡，窗边的暖光落在指尖。', 'Grounds swell in a white ceramic cone. Tiny bubbles form in the warm window light.'), t('俯拍特写', 'Overhead close-up')),
        shot(5, t('递杯', 'The handoff'), t('穿深蓝衬衫的咖啡师将白色咖啡杯放在木吧台上，轻轻推向第一位客人。', 'The barista in navy sets a white cup on the wooden counter and slides it toward the first customer.'), t('跟随杯子前移', 'Track the cup forward')),
        shot(6, t('开门', 'Open for the day'), t('老街咖啡馆的玻璃门上倒映着清晨的街道，咖啡师抬头微笑，门外有人经过。', 'The morning street reflects in the cafe door. The barista looks up and smiles as someone walks by.'), t('从人物拉到全景', 'Pull out to a wide shot')),
      ],
    },
  ]
}

export function createStarterProject (starter: StudioStarter, title: string, assetId: string) {
  const project = createProject(title)
  const poster = createNode('image', starter.title, { x: 0, y: 0 }, { assetId, mime: 'image/jpeg' })
  const sequence = createNode('sequence', starter.title, { x: 920, y: 0 }, { text: starter.summary })
  project.nodes.push(poster, sequence)
  starter.shots.forEach((shot, i) => {
    const node = appendShot(project, sequence, shot.title, shot.action, i === 0 ? poster : undefined, shot.seconds)
    node.video = { ...node.video!, motion: shot.motion }
  })
  return project
}
