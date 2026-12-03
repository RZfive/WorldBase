export const EMOJI_GROUPS = [
  { id: 'faces', zh: '表情', en: 'Faces', items: [
    ['😀', '开心', 'happy grin'], ['😃', '大笑', 'smile'], ['😄', '笑脸', 'smile happy'], ['😁', '露齿笑', 'grin'],
    ['😆', '哈哈', 'laugh'], ['😅', '汗颜', 'sweat smile'], ['😂', '笑哭', 'joy laugh'], ['🤣', '笑翻', 'rofl laugh'],
    ['🙂', '微笑', 'smile'], ['😉', '眨眼', 'wink'], ['😊', '害羞微笑', 'smile blush'], ['🥰', '喜欢', 'love smile'],
    ['😍', '爱慕', 'heart eyes'], ['😘', '亲亲', 'kiss'], ['😎', '酷', 'cool sunglasses'], ['🤩', '惊喜', 'star eyes'],
    ['🥳', '庆祝', 'party'], ['🤔', '思考', 'think'], ['🤨', '怀疑', 'skeptical'], ['🙃', '倒脸', 'upside down'],
    ['😐', '无语', 'neutral'], ['🙄', '白眼', 'eye roll'], ['😴', '困了', 'sleep'], ['🥱', '哈欠', 'yawn'],
    ['😭', '大哭', 'cry sad'], ['🥺', '委屈', 'pleading'], ['😤', '生气', 'angry'], ['😡', '愤怒', 'rage'],
    ['😱', '惊恐', 'scream'], ['😮', '惊讶', 'surprise'], ['🤯', '震惊', 'mind blown'], ['🤗', '抱抱', 'hug'],
    ['🤭', '偷笑', 'giggle'], ['🫡', '敬礼', 'salute'], ['🤖', '机器人', 'robot agent'], ['👻', '幽灵', 'ghost']
  ] },
  { id: 'hands', zh: '手势', en: 'Hands', items: [
    ['👍', '赞', 'thumbs up like'], ['👎', '踩', 'thumbs down'], ['👏', '鼓掌', 'clap'], ['🙌', '欢呼', 'hooray'],
    ['🙏', '感谢', 'thanks pray'], ['🤝', '握手', 'handshake'], ['👋', '再见你好', 'wave hello bye'], ['👌', '好的', 'okay'],
    ['✌️', '胜利', 'victory peace'], ['🤞', '祝好运', 'crossed fingers luck'], ['💪', '加油', 'strong muscle'], ['🫶', '比心', 'heart hands'],
    ['👀', '看看', 'eyes look'], ['🤷', '摊手', 'shrug'], ['🤦', '捂脸', 'facepalm'], ['💅', '美甲', 'nails']
  ] },
  { id: 'hearts', zh: '爱心', en: 'Hearts', items: [
    ['❤️', '红心爱', 'red heart love'], ['🧡', '橙心', 'orange heart'], ['💛', '黄心', 'yellow heart'], ['💚', '绿心', 'green heart'],
    ['💙', '蓝心', 'blue heart'], ['💜', '紫心', 'purple heart'], ['🩷', '粉心', 'pink heart'], ['🤍', '白心', 'white heart'],
    ['🖤', '黑心', 'black heart'], ['💔', '心碎', 'broken heart'], ['💕', '两颗心', 'two hearts'], ['💖', '闪亮的心', 'sparkling heart']
  ] },
  { id: 'nature', zh: '自然', en: 'Nature', items: [
    ['🐱', '猫', 'cat'], ['🐶', '狗', 'dog'], ['🐼', '熊猫', 'panda'], ['🦊', '狐狸', 'fox'],
    ['🐸', '青蛙', 'frog'], ['🐧', '企鹅', 'penguin'], ['🦋', '蝴蝶', 'butterfly'], ['🌸', '樱花', 'flower blossom'],
    ['🌹', '玫瑰', 'rose'], ['🌻', '向日葵', 'sunflower'], ['🍀', '幸运草', 'clover luck'], ['🌈', '彩虹', 'rainbow'],
    ['☀️', '太阳', 'sun'], ['🌙', '月亮', 'moon'], ['⭐', '星星', 'star'], ['🔥', '火', 'fire hot']
  ] },
  { id: 'food', zh: '食物', en: 'Food', items: [
    ['🍎', '苹果', 'apple'], ['🍉', '西瓜吃瓜', 'watermelon'], ['🍓', '草莓', 'strawberry'], ['🍕', '披萨', 'pizza'],
    ['🍔', '汉堡', 'burger'], ['🍟', '薯条', 'fries'], ['🍜', '面条', 'noodles'], ['🍣', '寿司', 'sushi'],
    ['🍰', '蛋糕', 'cake'], ['🎂', '生日', 'birthday cake'], ['🍦', '冰淇淋', 'ice cream'], ['☕', '咖啡', 'coffee'],
    ['🍵', '茶', 'tea'], ['🧋', '奶茶', 'bubble tea'], ['🍺', '啤酒', 'beer'], ['🥂', '干杯', 'cheers']
  ] },
  { id: 'objects', zh: '物品', en: 'Objects', items: [
    ['🎉', '庆祝礼花', 'party celebrate'], ['🎊', '彩带', 'confetti'], ['🎁', '礼物', 'gift'], ['🏆', '奖杯', 'trophy'],
    ['🚀', '火箭', 'rocket launch'], ['💡', '想法灯泡', 'idea bulb'], ['💻', '电脑', 'computer laptop'], ['📱', '手机', 'phone'],
    ['📷', '相机', 'camera'], ['🎵', '音乐', 'music'], ['🎮', '游戏', 'game'], ['📚', '书', 'books'],
    ['✅', '完成', 'done check'], ['❌', '错误', 'cross error'], ['⚠️', '注意警告', 'warning'], ['💯', '满分', 'hundred perfect']
  ] }
] as const

export const EMOJI_ENTRIES = EMOJI_GROUPS.flatMap(group => group.items.map(([emoji, zh, en]) => ({
  emoji, zh, en, category: group.id, keywords: `${emoji} ${zh} ${en} ${group.zh} ${group.en}`.toLowerCase()
})))

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const emojiCluster = /^(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*(?:[\u{E0020}-\u{E007E}]+\u{E007F})?)$/u

/** Count complete emoji clusters, not UTF-16 units; mixed text stays normal. */
export function emojiOnlyCount(text: string): number {
  const clusters = Array.from(segmenter.segment(text.trim()), item => item.segment).filter(item => !/^\s+$/u.test(item))
  return clusters.length > 0 && clusters.length <= 6 && clusters.every(item => emojiCluster.test(item)) ? clusters.length : 0
}
