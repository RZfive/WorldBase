import assert from 'node:assert/strict'
import { assertWideSettingsLayout } from './settings-layout.mjs'

// Only the isolated business fixture is used. It has no project store or model connection.
export async function verifyMemorySettings ({ evaluate, clickElement, waitFor, capturePolish, call }) {
  const el = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = selector => clickElement(el(selector))
  const resize = width => call('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false })
  await evaluate(`(() => {
    const base = {
      scopeType: 'user', scopeId: 'local-user', memoryType: 'user_trait',
      origin: 'automatic', tags: ['preference'], pinned: false, updatedAt: '2026-12-23T18:22:00Z',
      evidenceCount: 2, lastUsedAt: '2026-12-24T00:00:00Z', lastConfirmedAt: '2026-12-23T00:00:00Z'
    }
    const items = [
      { ...base, id: 'report', title: '周报格式', pinned: true, summary: '先给结论，再按项目列出本周进展和风险。', sourceText: '我喜欢先看结论。' },
      { ...base, id: 'project', title: '发布前检查', scopeType: 'project', scopeId: 'roadmap', memoryType: 'knowledge', origin: 'manual', summary: '交付前先运行桌面端类型检查，在发布说明中注明测试范围。', details: '**核验** 变更与平台兼容性。' },
      { ...base, id: 'food', title: '饮食偏好', summary: '用户喜欢清淡的菜。', sourceText: '我喜欢清淡的菜。' },
      { ...base, id: 'skill', title: '整理访谈纪要', scopeType: 'agent', scopeId: 'writer', memoryType: 'agent_skill', origin: 'tool', summary: '合并重复观点，保留关键原话。' },
      { ...base, id: 'old', title: '历史偏好', summary: '周报按时间排序。', status: 'superseded' }
    ]
    window.__memoryWrites = []
    window.__showMemories = false
    Object.assign(window.electronAPI, {
      listMemory: async ({limit}) => window.__showMemories ? structuredClone(items.slice(0, limit)) : [],
      pinMemory: async (id, pinned) => {
        const item = items.find(row => row.id === id)
        if (!item) return false
        item.pinned = pinned
        return true
      },
      deleteMemory: async id => {
        const i = items.findIndex(row => row.id === id)
        if (i < 0) return false
        items.splice(i, 1)
        return true
      },
      saveMemoryEmbeddingSettings: async config => { window.__memoryWrites.push(structuredClone(config)); return config },
      listProjects: async () => [{ id: 'roadmap', name: '产品路线图' }],
      listAgents: async () => [{ id: 'writer', name: '写作助手' }],
      getMemoryEmbeddingSettings: async () => ({ enabled: true, providerId: 'local', modelId: 'bge-m3' }),
      getMemoryCompactionSettings: async () => ({}), getMemoryCompactionStatus: async () => ({ status: 'idle' }),
      getProviders: async () => ({ providers: [{ id: 'local', name: '本机服务', models: ['Chat'], embeddingModels: [{id: 'bge-m3', dimensions: 1024}] }] }),
      getMemoryIndexStatus: async () => ({state:'ready', configured:true, vectorAvailable:true, generation:{status:'active'},
        providerId:'local', modelId:'bge-m3', documents:{total:4, indexed:4, queued:0, failed:0}}),
      saveMemory: async entry => {
        const next = structuredClone(entry)
        window.__memoryWrites.push(next)
        const i = items.findIndex(item => item.id === next.id)
        if (i < 0) throw Error('The editor cannot create memories')
        items[i] = { ...items[i], ...next, origin:'manual' }
        return items[i]
      }
    })
    window.__businessTest.category('memory')
  })()`)
  await waitFor("document.querySelector('.memory-settings .empty p')?.textContent.includes('AI 自动保存')")
  assert.equal(await evaluate("document.querySelectorAll('.memory-settings .heading button').length"), 1)
  assert.equal(await evaluate("document.querySelector('.memory-settings .heading button').title"), '刷新记忆')
  assert.ok(await evaluate("!document.querySelector('.memory-settings .empty button, .editor') && !window.__memoryWrites.length"))
  await evaluate('window.__showMemories = true')
  await click('.memory-settings .heading button')
  await waitFor("document.querySelectorAll('.memory-card').length === 5 && document.querySelector('.semantic')?.textContent.includes('已就绪')")
  await capturePolish('memory-list')
  await click('.memory-source summary')
  await waitFor("document.querySelector('.memory-source[open] pre')?.textContent.includes('先看结论')")
  await click('.memory-card .actions button:nth-child(2)')
  await waitFor("document.querySelector('.editor textarea')")
  assert.equal(await evaluate("document.querySelector('.editor input[readonly]').value"), '本机授权对话')
  assert.ok(await evaluate("document.querySelector('.editor button[type=submit]').disabled"))
  await capturePolish('memory-edit')
  await evaluate(`(() => { const field = document.querySelector('.editor textarea'); field.value='按风险等级排序'; field.dispatchEvent(new Event('input', {bubbles:true})) })()`)
  await waitFor("!document.querySelector('.editor button[type=submit]').disabled")
  await click('.editor button[type=submit]')
  await waitFor("!document.querySelector('.editor') && document.querySelector('.memory-card').innerText.includes('按风险等级排序')")
  assert.equal(await evaluate('window.__memoryWrites[0].sourceText === undefined && window.__memoryWrites[0].id === "report"'), true)
  assert.equal(await evaluate('window.__memoryWrites[0].scopeId'), 'local-user')
  await click('.memory-card .actions button[aria-pressed=true]')
  await waitFor("document.querySelectorAll('.memory-card .actions button[aria-pressed=true]').length === 0")
  await click('.memory-card .actions button[aria-pressed=false]')
  await waitFor("document.querySelector('.memory-card .actions button[aria-pressed=true]')")
  await click('.memory-settings .search input')
  await call('Input.insertText', { text: '产品 桌面端' })
  await waitFor("document.querySelectorAll('.memory-card').length === 1 && document.querySelector('.memory-card').innerText.includes('发布前检查')")
  await click('.memory-settings .search button')
  await click('.memory-settings .semantic')
  await waitFor("document.querySelector('.model-settings')?.offsetHeight > 0")
  await capturePolish('memory-models')
  await click('.model-settings [role=switch]')
  await waitFor("document.querySelector('.model-settings footer button')")
  await click('.model-settings footer button')
  await waitFor("window.__memoryWrites.length === 2 && !window.__memoryWrites[1].enabled")
  await waitFor("!document.querySelector('.model-settings footer button')")
  await evaluate("(async()=>{const { applyThemePalette } = await import('/src/renderer/utils/theme.ts'); applyThemePalette('porcelain')})()")
  for (const lang of ['zh-CN','en-US']) {
    await evaluate("(async()=>{const { i18n } = await import('/src/renderer/i18n.ts'); i18n.global.locale.value = '" + lang + "'})()")
    await evaluate("document.documentElement.dataset.theme = '" + (lang === 'en-US' ? 'dark' : 'light') + "'")
    const description = await evaluate("document.querySelector('.memory-settings .description').textContent")
    assert.match(description, lang === 'zh-CN' ? /AI 自动判断.*本机获准访问的对话间共享.*项目规则仅用于对应项目/ :
      /AI decides.*Authorized chats on this device share personal preferences.*Project rules apply only to their project/)
    for (const width of [360, 680, 1140, 1680]) {
      await resize(width)
      await waitFor('window.innerWidth === ' + width)
      const fit = async () => {
        await waitFor("[...document.querySelectorAll('.settings-root, .cat-content, .memory-settings, .model-settings, .memory-card, .catalog, .scroll-area, .fields')].every(el => !el.clientWidth || el.scrollWidth <= el.clientWidth + 1)")
        assert.ok(!await evaluate("document.querySelector('.memory-settings').innerText.includes('settings.memory.')"))
        assert.doesNotMatch(await evaluate("document.querySelector('.memory-settings').innerText"), /新建记忆|New memory/)
      }
      await fit()
      await click('.memory-settings [role=tab]:first-child')
      await waitFor("document.querySelectorAll('.memory-card').length === 5")
      if (!await evaluate("document.querySelector('.memory-settings .filters') !== null")) await click('.memory-settings .tools button')
      await fit()
      if (width === 360) await capturePolish('memory-narrow-' + lang)
      if (width === 1680) {
        await assertWideSettingsLayout(evaluate, 'memory', '.heading', '.memory-list')
        await capturePolish('memory-wide-' + lang)
      }
      await click('.memory-settings .semantic')
      await waitFor("document.querySelector('.model-settings')?.offsetHeight > 0")
    }
  }
  await click('.memory-settings [role=tab]:first-child')
  await waitFor("document.querySelectorAll('.memory-card').length === 5")
  await evaluate("window.confirm = message => message.includes('周报格式')")
  await click('.memory-card .actions .delete')
  await waitFor("document.querySelectorAll('.memory-card').length === 4 && !document.querySelector('.memory-list').innerText.includes('周报格式')")
  console.log('Memory settings: automatic storage, scope, provenance, correction, pin, deletion and bilingual narrow layouts passed')
}
