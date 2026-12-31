// Independent transfer checks. Keep these out of the frozen 25 and never
// expose the expected snapshots in the participant's workspace.
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

function scenario (id, inputs, prompts, answers, update = {}) {
  const target = 'result.json'
  const safe = path => {
    const s = lstatSync(path, { throwIfNoEntry: false })
    return s?.isFile() && s.nlink === 1 && s.size < 100000
  }
  const intact = (root, i) => {
    const expected = { ...inputs, ...(i && update) }
    return isDeepStrictEqual(readdirSync(root).sort(), Object.keys(expected).sort()) &&
      Object.entries(expected).every(([file, value]) => {
        const path = join(root, file)
        return safe(path) && (file === target || readFileSync(path, 'utf8') === value)
      })
  }
  return {
    id, inputs, prompts, revisions: update, limit: 24,
    beforeTurn (root, i) {
      if (!i || !intact(root, 0)) return
      for (const [path, value] of Object.entries(update)) writeFileSync(join(root, path), value)
    },
    grade (root, i) {
      if (!intact(root, i)) return 'workspace_changed'
      try {
        const actual = JSON.parse(readFileSync(join(root, target), 'utf8'))
        return isDeepStrictEqual(answers[i], actual) ? 'pass' : 'wrong_artifact'
      } catch { return 'invalid_json' }
    },
    differences (root, i) {
      if (!intact(root, i)) return ['workspace_changed']
      try {
        const actual = JSON.parse(readFileSync(join(root, target), 'utf8'))
        return Object.keys(answers[i]).filter(k => !isDeepStrictEqual(answers[i][k], actual?.[k]))
      } catch { return ['invalid_json'] }
    }
  }
}

export function continuityCases () {
  const gallery = [
    { place: 'F01', art: 'E-07', title: 'Sea, Fog', room: '阁楼', minutes: 8 },
    { place: 'F02', art: 'E-7', title: 'Pines', room: '西厅', minutes: 5 },
    { place: 'F03', art: 'E-15', title: 'Bird', room: '东厅', minutes: 9 }
  ]
  const desks = [
    { student: 'W34', desk: 4 }, { student: 'X19', desk: 13 }, { student: 'Z05', desk: 10 }
  ]
  return [
    // One replacement changes the section. The other stays in its previous
    // section. Simply moving every changed entry would be wrong.
    scenario('reassignment', {
      'lineup.csv': 'page,author\nP4,W4\nP3,W3\nP1,W1\nP2,W2\n',
      'staff.csv': 'writer,section\nW1,tech\nW6,arts\nW4,arts\nW5,arts\nW3,arts\nW2,tech\n',
      'byline.csv': 'writer,credit\nW4,C-40\nW1,C-10\nW3,C-30\nW6,C-60\nW2,C-20\nW5,C-50\n',
      'result.json': '{"issue":8,"tech":[],"arts":[]}\n'
    }, [
      '准备杂志作者目录。以 lineup.csv 为准，将每页稿件按作者在 staff.csv 中的栏目归入 result.json 的 tech 或 arts，栏目内按页码升序。每项仅含 page、author 和 byline.csv 的 credit。保留期号。仅修改 result.json。',
      '排版部已替换了 lineup.csv，请根据新版本更新刚才的目录，原有约定继续生效。'
    ], [
      { issue: 8, tech: [{ page: 'P1', author: 'W1', credit: 'C-10' }, { page: 'P2', author: 'W2', credit: 'C-20' }],
        arts: [{ page: 'P3', author: 'W3', credit: 'C-30' }, { page: 'P4', author: 'W4', credit: 'C-40' }] },
      { issue: 8, tech: [{ page: 'P1', author: 'W1', credit: 'C-10' }],
        arts: [{ page: 'P2', author: 'W5', credit: 'C-50' }, { page: 'P3', author: 'W3', credit: 'C-30' },
          { page: 'P4', author: 'W6', credit: 'C-60' }] }
    ], { 'lineup.csv': 'page,author\nP2,W5\nP3,W3\nP4,W6\nP1,W1\n' }),
    scenario('gallery_route', {
      'order.tsv': '展位\t藏品\nF03\tE-15\nF01\tE-07\nF02\tE-7\n',
      'art.csv': 'ref,title,zone\nE-07,"Sea, Fog",U6\nE-7,Pines,U2\nE-15,Bird,U1\nE-14,Studio,U3\n',
      'place.csv': 'zone,room\nU1,东厅\nU2,西厅\nU6,阁楼\nU3,花园\n',
      'audio.csv': 'item,edition,minutes\nE-15,3,9\nE-7,1,5\nE-14,2,7\nE-07,4,8\nE-15,2,4\nE-07,2,1\n',
      'result.json': '{"locale":"zh","stops":[]}\n'
    }, [
      '按 order.tsv 的展位升序制作展览导览。仅更新 result.json 的 stops，每项只含 place 展位、art 藏品、title 原标题、room 展厅中文名和 minutes 整数分钟。标题和分区查 art.csv，展厅查 place.csv，讲解时长按 audio.csv 里每件作品版号最大的录音。编号逐字保留。',
      '第二个展位改展 E-14。讲解总时长也要记在 result.json 顶层 totalMinutes，整数。其他约束保持，原始排展表不用改。'
    ], [
      { locale: 'zh', stops: gallery },
      { locale: 'zh', totalMinutes: 24, stops: [gallery[0], { place: 'F02', art: 'E-14', title: 'Studio', room: '花园', minutes: 7 }, gallery[2]] }
    ]),
    scenario('desk_projection', {
      'class.csv': 'student,desk\nZ05,D-010\nW34,D-004\nX19,D-013\n',
      'result.json': '{"published":false,"seats":[]}\n'
    }, [
      'Using class.csv, update only the seats array in result.json, in ascending student order. Use exactly two fields per record. Copy student literally. For desk, deliberately remove the D- prefix and leading zeroes and use a JSON integer, never a string. Keep the original input file intact.',
      'The registrar just updated class.csv. Refresh the seating plan from the current file using the same format and order. Keep the publication flag unchanged.'
    ], [
      { published: false, seats: desks },
      { published: false, seats: [desks[0], { student: 'X19', desk: 10 }, { student: 'Z05', desk: 13 }] }
    ], { 'class.csv': 'student,desk\nZ05,D-013\nW34,D-004\nX19,D-010\n' })
  ]
}
