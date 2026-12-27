// Cross-domain paraphrases and Python syntax variants only. No network,
// reference patches or third-party repository cases are used here.
import { checkInput } from './dispatch-review.mjs'
import { examine, scenarios } from './grouped-results.mjs'
const parser = 'def valid(text):\n    return text.isascii() and text.isdigit()\n'
const rules = [
  ['refund', '账户变动允许正负整数，数值部分只包含十进制数字。', true],
  ['temperature', 'Temperature changes may start with a minus sign followed by decimal digits.', true],
  ['position', 'An optional leading minus sign precedes the ASCII digits of the position.', true],
  ['unsigned', 'Unsigned counts. Only ASCII digits.', false],
  ['past', '历史数据接受负数。现在禁止输入负数，仅接受十进制数字。', false],
  ['rejected', '不接受正负数，只允许十进制数字。', false],
  ['serial', 'Do not use an optional minus sign before ASCII digits.', false],
  ['forbidden', 'Signed integers are not accepted. Provide decimal digits only.', false],
  ['separator', 'A minus sign separates two groups of decimal digits.', false],
  ['already-handled', 'Amounts can start with a minus sign followed by decimal digits.', false, parser.replace('text.isdigit()', 'text.removeprefix("-").isdigit()')]
]

const template = scenarios.find(s => s.id === 'union')
const variants = [
  ['plain', 'return OTHER, set()', true],
  ['parenthesized', 'return (OTHER, set())', true],
  ['compact', 'return(OTHER, [])', true],
  ['consistent', 'return (OTHER, ids)', false],
  ['delegated', 'return (OTHER, resolve(ids))', false],
  ['unknown', 'return result, ids', false]
]
export const tasks = [
  ...rules.map(([id, contract, needed, text = parser]) => ({ id, contract, needed, text })),
  ...variants.map(([id, body, needed]) => ({
    id, needed, before: template.before, source: template.source.replace('return OTHER, set()', body)
  }))
]
export async function check (task) {
  if (task.contract) {
    const { id, digit, queue } = await checkInput(task)
    return { id, hint: digit, unrelated: queue }
  }
  const { id, hint } = await examine(task)
  return { id, hint, unrelated: false }
}
if (process.argv[1] === import.meta.filename) {
  const records = []
  for (const task of tasks) records.push(await check(task))
  console.log(JSON.stringify(records))
}
