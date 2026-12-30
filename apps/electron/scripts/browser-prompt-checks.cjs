// The fixture injects a synthetic site question into the already controlled
// page viewer. The actual guest-to-host IPC is tested by browser-transfers-smoke.
const assert = require('node:assert/strict')

module.exports = async ({ run }) => {
  const open = requestId => run(`window.showSitePrompt({
    requestId: ${JSON.stringify(requestId)}, cancelled: false,
    origin: 'https://fixture.test', question: 'City? <b>Text only</b>', defaultValue: 'Paris'
  })`)
  await open('question-1')
  const panel = "document.querySelector('.browser-prompt[open]')"
  const facts = await run(`(() => {
    const dialog = ${panel}
    const input = dialog.querySelector('input')
    return [dialog.querySelector('strong').textContent.includes('https://fixture.test'),
      dialog.querySelector('p').textContent, dialog.querySelector('b') === null,
      input.value, input === document.activeElement]
  })()`)
  assert.deepEqual(facts, [true, 'City? <b>Text only</b>', true, 'Paris', true])
  await run(`(() => {
    const dialog = ${panel}
    dialog.querySelector('input').value = 'Shanghai'
    dialog.querySelector('form').requestSubmit()
  })()`)
  assert.deepEqual(await run('window.promptReply'), { requestId: 'question-1', value: 'Shanghai' })
  assert.equal(await run(panel), null)
  await open('question-2')
  await run(`${panel}.querySelector('button[type=button]').click()`)
  assert.deepEqual(await run('window.promptReply'), { requestId: 'question-2', value: null })
  await open('question-3')
  await run("window.showSitePrompt({ requestId: 'question-3', cancelled: true })")
  assert.equal(await run(panel), null)
  assert.deepEqual(await run('window.promptReply'), { requestId: 'question-2', value: null })
}
