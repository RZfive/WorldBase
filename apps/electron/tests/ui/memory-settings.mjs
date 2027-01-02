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
    const checkedAt = Date.now() - 86400000
    const lastCheck = new Date(checkedAt).toISOString()
    const items = [
      { ...base, id: 'report', title: '周报格式', pinned: true, summary: '先给结论，再按项目列出本周进展和风险。', sourceText: '我喜欢先看结论。' },
      { ...base, id: 'project', title: '发布前检查', scopeType: 'project', scopeId: 'roadmap', memoryType: 'knowledge', origin: 'manual', summary: '交付前先运行桌面端类型检查，在发布说明中注明测试范围。', details: '**核验** 变更与平台兼容性。' },
      { ...base, id: 'food', title: '饮食偏好', summary: '用户喜欢清淡的菜。', sourceText: '我喜欢清淡的菜。' },
      { ...base, id: 'checks', title: '修复 · 验证记录', scopeType:'project', scopeId:'folder-phbpiegnnkahfocpfjfcdcgidbgdhnkd', memoryType:'step', tags:['workflow','observed'], revision: 3,
        updatedAt: lastCheck, lastUsedAt: lastCheck, lastConfirmedAt: lastCheck,
        expiresAt: new Date(checkedAt + 45 * 86400000).toISOString(), summary: '定位相关代码 → 阅读源码 → 修改文件 → pnpm typecheck → pnpm test' },
      { ...base, id: 'skill', title: '整理访谈纪要', scopeType: 'agent', scopeId: 'writer', memoryType: 'agent_skill', origin: 'tool', summary: '合并重复观点，保留关键原话。' },
      { ...base, id: 'paused', title: '构建 · 验证记录', scopeType:'project', scopeId:'roadmap',
        memoryType:'step', tags:['workflow','observed'], status:'pending_confirmation', summary:'阅读源码 → cargo build' },
      { ...base, id: 'old', title: '历史偏好', summary: '周报按时间排序。', status: 'superseded' }
    ]
    window.__memoryWrites = []
    window.__showMemories = false
    window.__memoryPrefs = { useMemory: true, updateMemory: true, learnWorkflows: true, cliHistory: false, portableStyle: false, reflections: [], searchMode: 'configured',
      device: {phase:'missing',repository:'minishlab/blink-multilingual-64M',rerankerRepository:'cross-encoder/ms-marco-MiniLM-L6-v2',totalBytes:358749994,downloadedBytes:0} }
    Object.assign(window.electronAPI, {
      organizeMemoryTraces: async request => {
        const group = { scopeType:'project', scopeId:'roadmap', sequence:['read_file','edit_file','terminal'], format:'completed',
          count:4, observations:7, sources:3, similar:1 }
        if (request.action === 'preview') window.__tracePreview = request
        if (request.action === 'apply') {
          if (request.scopeType !== 'project' || request.scopeId !== 'roadmap' || request.token !== 'read-only-preview') throw Error('trace_preview_changed')
          window.__traceHistory = [{ scopeType:'project',scopeId:'roadmap', archived:5,createdAt:'2026-12-26T11:00:00Z',batchId:'test-batch-12948567' }]
        } else if (request.action === 'undo') {
          if (request.batchId !== 'test-batch-12948567') throw Error('trace_batch_unavailable')
          window.__traceHistory = []
        }
        const empty = !!window.__traceHistory?.length && request.action === 'preview'
        return { action:request.action, token:'read-only-preview', scanned:empty ? 2 : 7, protected:2, duplicates:empty ? 0 : 3,
          archived:empty ? 0 : 5, groups:empty ? [] : [group, { ...group, sequence:['search_files','read_file','edit_file','terminal'], count:1, observations:1, sources:1 }],
          history:window.__traceHistory || [] }
      },
      memoryPreferences: async patch => {
        if (patch?.dismissReflection) window.__memoryPrefs.reflections = window.__memoryPrefs.reflections.filter(x => x.id !== patch.dismissReflection)
        if (patch?.clearReflections) window.__memoryPrefs.reflections = []
        return structuredClone(Object.assign(window.__memoryPrefs, patch || {}))
      },
      getMemoryLibrary: async limit => {
        const entries = window.__showMemories ? structuredClone(items.slice(0, limit)) : []
        const insights = entries.filter(e => (!e.status || e.status === 'active') && e.id !== 'skill').map(e => ({
          category: e.id === 'checks' ? 'workflow' : e.id === 'project' ? 'project' : e.id === 'report' ? 'defaults' : 'interests',
          scopeType: e.scopeType, scopeId: e.scopeId, summary:e.summary, basis:e.tags.includes('observed') ? 'observed' : e.origin === 'manual' ? 'manual' : 'stated',
          evidenceCount: e.evidenceCount, entryIds: [e.id]
        }))
        return { entries, insights, insightsPartial:false, folderNames: { 'folder-phbpiegnnkahfocpfjfcdcgidbgdhnkd': 'Notebook' } }
      },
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
  await waitFor("document.querySelector('.memory-settings .start-here q')")
  await click('[data-memory-tab=traces]')
  await waitFor("document.querySelectorAll('.trace-group').length === 2")
  assert.equal(await evaluate("[...document.querySelectorAll('.trace-preview dd')].map(el => el.innerText).join('/')"), '5/3/2')
  assert.match(await evaluate("document.querySelector('.trace-preview').innerText"), /7 次观察 · 3 个来源/)
  const selectTrace = (selector, value) => evaluate(`(() => {
    const field = document.querySelector('[data-trace=${selector}]')
    field.value = ${JSON.stringify(value)}
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await selectTrace('scope', 'project')
  await waitFor("window.__tracePreview.scopeType === 'project' && document.querySelector('[data-trace=target]:enabled')")
  await selectTrace('target', 'roadmap')
  await waitFor("window.__tracePreview.scopeId === 'roadmap' && document.querySelector('[data-trace=apply]:enabled')")
  await capturePolish('memory-traces')
  await evaluate('window.confirm = () => false')
  await click('[data-trace=apply]')
  assert.equal(await evaluate('!!window.__traceHistory'), false)
  await evaluate("window.confirm = text => text.includes('5 条')")
  await click('[data-trace=apply]')
  await waitFor("document.querySelector('.trace-organizer .done')?.innerText.includes('已归档 5 条') && document.querySelector('[data-trace=undo]')")
  assert.ok(!await evaluate("!!document.querySelector('[data-trace=apply]')"))
  await click('[data-trace=inspect]')
  await waitFor("document.querySelectorAll('.trace-inspection .trace-group').length === 2")
  assert.match(await evaluate("document.querySelector('.trace-inspection').innerText"), /本批已归档 2 组[\s\S]*7 次观察 · 3 个来源/)
  assert.ok(!await evaluate("!!document.querySelector('.trace-preview .trace-group, [data-trace=apply]')"))
  await capturePolish('memory-trace-history')
  await click('[data-trace=inspect]')
  await waitFor("!document.querySelector('.trace-inspection')")
  await click('[data-trace=undo]')
  await waitFor("document.querySelector('.trace-organizer .done')?.innerText.includes('已恢复 5 条') && document.querySelector('[data-trace=apply]')")
  await click('[data-memory-tab=entries]')
  await waitFor("document.querySelector('.memory-settings .empty p')?.textContent.includes('AI 自动保存')")
  assert.equal(await evaluate("document.querySelectorAll('.memory-settings .heading button').length"), 1)
  assert.equal(await evaluate("document.querySelector('.memory-settings .heading button').title"), '刷新记忆')
  assert.ok(await evaluate("!document.querySelector('.memory-settings .empty button, .editor') && !window.__memoryWrites.length"))
  await evaluate(`window.__showMemories = true
    window.__memoryPrefs.reflections = [
      {id:'a'.repeat(64), project:'roadmap',owner:'',task:'compare',component:'',axis:'layout',choice:{action:'table'}, support:3,observations:4,corrections:2,ready:true},
      {id:'b'.repeat(64), project:'roadmap',owner:'',task:'repair',component:'Rust',axis:'recovery',choice:{action:'reproduce',check:'CargoTest'},checkLabel:'cargo test',support:2,observations:2,corrections:0,ready:true},
      {id:'c'.repeat(64), project:'',owner:'writer',task:'plan',component:'',axis:'order',choice:{action:'resultFirst'},support:1,observations:1,corrections:0,ready:false},
      {id:'e'.repeat(64), project:'roadmap',owner:'',task:'handoff',component:'',axis:'followUp',choice:{action:'risk'},support:3,observations:3,corrections:0,ready:true},
      {id:'d'.repeat(64), project:'roadmap',owner:'',task:'review',component:'',audience:'技术团队',axis:'depth',choice:{action:'concise'},alternative:{choice:{action:'detailed'},support:3},support:4,observations:7,corrections:0,ready:true},
      {id:'9'.repeat(64), project:'roadmap',owner:'',task:'compare',component:'批量作业',axis:'tradeoff',choice:{action:'runningCost'},support:4,observations:4,corrections:0,ready:true},
      {id:'f'.repeat(64), project:'roadmap',owner:'',task:'optimize',component:'',axis:'followUp',choice:{action:'realUse'},support:3,observations:3,corrections:0,ready:true}
    ]`)
  await click('.memory-settings .heading button')
  await waitFor("document.querySelectorAll('.memory-card').length === 7 && document.querySelector('.semantic')?.textContent.includes('已就绪')")
  await click('[data-memory-tab=overview]')
  await waitFor("document.querySelectorAll('.memory-group').length === 4 && !document.querySelector('.overview').textContent.includes('按时间排序')")
  await click('.overview .defaults summary')
  await waitFor("document.querySelector('.insight[open] .source-copy').innerText.includes('先看结论')")
  await waitFor("document.querySelectorAll('.workflow .phase').length === 5")
  await capturePolish('memory-overview')
  await click('.memory-lessons summary')
  await waitFor("document.querySelector('.memory-lessons[open]')?.innerText.includes('cargo test')")
  assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"), /含 2 次更正/)
  assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"), /写作助手/)
  assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"), /说明主要风险或局限/)
  assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"), /在不同任务中追问/)
  const varied = await evaluate("document.querySelector('.memory-lessons .lesson:last-of-type').innerText")
  assert.match(varied, /面向技术团队/)
  assert.match(varied, /按主题选择表达方式/)
  assert.match(varied, /保留重点，减少铺垫 · 4 次/)
  assert.match(varied, /具体说明理由和限制 · 3 次/)
  await capturePolish('memory-reflections')
  await click('.memory-lessons footer button:first-child')
  await waitFor("document.querySelectorAll('.memory-lessons .lesson').length === 7")
  assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"), /批量作业[\s\S]*持续费用更低/)
  assert.match(await evaluate("document.querySelector('.memory-lessons .lesson:last-of-type').innerText"), /性能优化[\s\S]*说明真实工程或数据的复测情况/)
  await evaluate('window.confirm = () => false')
  await click('.memory-lessons .lesson button')
  assert.equal(await evaluate("window.__memoryPrefs.reflections.length"), 7)
  await evaluate("window.confirm = message => message.includes('表格')")
  await click('.memory-lessons .lesson button')
  await waitFor("document.querySelectorAll('.memory-lessons .lesson').length === 6")
  await click('.memory-lessons summary')
  await click('.overview .workflow summary')
  await waitFor("document.querySelector('.workflow .source-copy').innerText.includes('第 3 版')")
  await click('.workflow .source-actions [aria-pressed=false]')
  await waitFor("document.querySelector('.workflow .source-actions [aria-pressed=true]:enabled')")
  await click('.workflow .source-actions [aria-pressed=true]')
  await waitFor("document.querySelector('.workflow .source-actions [aria-pressed=false]:enabled')")
  await click('[data-memory-tab=entries]')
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
  // Pinned items move when unpinned. Follow the edited item, not the
  // first visible button, for the second click and the eventual delete.
  const edited = "[...document.querySelectorAll('.memory-card')].find(el => el.innerText.includes('周报格式'))"
  await clickElement(edited + ".querySelector('.actions button[aria-pressed=true]')")
  await waitFor("document.querySelectorAll('.memory-card .actions button[aria-pressed=true]').length === 0")
  await clickElement(edited + ".querySelector('.actions button[aria-pressed=false]')")
  await waitFor(edited + "?.querySelector('.actions button[aria-pressed=true]')")
  await click('.memory-settings .search input')
  await call('Input.insertText', { text: '产品 桌面端' })
  await waitFor("document.querySelectorAll('.memory-card').length === 1 && document.querySelector('.memory-card').innerText.includes('发布前检查')")
  await click('.memory-settings .search button')
  await click('.memory-settings .semantic')
  await waitFor("document.querySelector('.model-settings')?.offsetHeight > 0")
  await capturePolish('memory-models')
  await evaluate("window.confirm = message => { window.__installQuestion = message; return false }")
  await click('.search-methods button:nth-child(2)')
  await waitFor("window.__installQuestion?.includes('359 MB')")
  assert.equal(await evaluate("window.__memoryPrefs.searchMode === 'configured' && !window.__memoryPrefs.deviceAction"), true)
  await click('[aria-labelledby=memory-useMemory]')
  await waitFor("!window.__memoryPrefs.useMemory && window.__memoryPrefs.updateMemory")
  await click('[data-memory-tab=overview]')
  await waitFor("document.querySelector('.overview .policy-note')?.innerText.includes('仍可记录新信息')")
  assert.match(await evaluate("document.querySelector('.memory-settings .semantic').innerText"), /仅更新/)
  assert.match(await evaluate("document.querySelector('.overview').innerText"), /Notebook · gdhnkd/)
  await click('.overview .policy-note button')
  await waitFor("document.querySelector('.model-settings')?.offsetHeight > 0")
  await waitFor("document.querySelector('[aria-labelledby=memory-cliHistory]').disabled && !window.__memoryPrefs.cliHistory")
  await click('[aria-labelledby=memory-useMemory]')
  await waitFor("window.__memoryPrefs.useMemory && !document.querySelector('[aria-labelledby=memory-updateMemory]').disabled")
  await click('[aria-labelledby=memory-cliHistory]')
  await waitFor("window.__memoryPrefs.cliHistory && window.__memoryPrefs.useMemory")
  await click('[aria-labelledby=memory-useMemory]')
  await waitFor("!window.__memoryPrefs.useMemory && !document.querySelector('[aria-labelledby=memory-cliHistory]').disabled")
  await click('[aria-labelledby=memory-cliHistory]')
  await waitFor("!window.__memoryPrefs.cliHistory && window.__memoryPrefs.updateMemory")
  await click('[aria-labelledby=memory-useMemory]')
  await waitFor("window.__memoryPrefs.useMemory && !document.querySelector('[aria-labelledby=memory-updateMemory]').disabled")
  await click('[aria-labelledby=memory-updateMemory]')
  await waitFor("!window.__memoryPrefs.updateMemory && document.querySelector('[aria-labelledby=memory-learnWorkflows]').disabled")
  await click('[aria-labelledby=memory-updateMemory]')
  await waitFor("window.__memoryPrefs.updateMemory && !document.querySelector('.search-methods button').disabled")
  await click('[aria-labelledby=memory-portableStyle]')
  await waitFor("window.__memoryPrefs.portableStyle && !window.__memoryPrefs.cliHistory")
  await click('[aria-labelledby=memory-portableStyle]')
  await waitFor("!window.__memoryPrefs.portableStyle")
  await click('.search-methods button')
  await waitFor("window.__memoryPrefs.searchMode === 'lexical' && !document.querySelector('.model-settings [role=switch]')")
  assert.equal(await evaluate("document.querySelector('.device-info')"), null)
  await capturePolish('memory-grants')
  await click('[data-memory-tab=overview]')
  await waitFor("document.querySelector('.memory-settings .semantic')?.innerText.includes('关键词')")
  await waitFor("document.querySelectorAll('.workflow .phase').length === 5")
  if (!await evaluate("!!document.querySelector('.overview .workflow .insight[open]')")) {
    await click('.overview .workflow summary')
  }
  await waitFor("document.querySelector('.workflow .insight[open] .source-copy')?.innerText.includes('第 3 版')")
  assert.ok(await evaluate("!window.__memoryPrefs.deviceAction && window.__memoryPrefs.device.phase === 'missing'"))
  await resize(1200)
  await waitFor("window.innerWidth === 1200")
  await capturePolish('memory-keyword-workflow')
  await click('.memory-settings .semantic')
  await waitFor("document.querySelector('.search-methods button:first-child')?.getAttribute('aria-pressed') === 'true'")
  await evaluate("window.confirm = () => true")
  await click('.search-methods button:last-child')
  await waitFor("window.__memoryPrefs.searchMode === 'configured' && document.querySelector('.model-settings [role=switch]')")
  const terminal = '.terminal-queries [role=switch]'
  await waitFor("document.querySelector('.terminal-queries [role=switch]')?.getAttribute('aria-checked') === 'false'")
  await click(terminal)
  await waitFor("document.querySelector('.terminal-queries [role=switch]').getAttribute('aria-checked') === 'true'")
  await click('.model-settings footer button')
  await waitFor("window.__memoryWrites.length === 2 && window.__memoryWrites[1].cliQueries && !document.querySelector('.model-settings footer button')")
  await evaluate("document.querySelector('.terminal-queries').scrollIntoView({ block: 'center' })")
  assert.equal(await evaluate("document.querySelector('.terminal-queries [role=switch]').getAttribute('aria-describedby')"), 'terminal-index-hint')
  assert.match(await evaluate("document.querySelector('#terminal-index-hint').textContent"), /不会自行建立索引/)
  await capturePolish('memory-terminal-index')
  await resize(360)
  await waitFor("window.innerWidth === 360 && document.querySelector('.terminal-queries [role=switch]')?.offsetWidth > 0")
  await evaluate("document.querySelector('.terminal-queries').scrollIntoView({ block: 'center' })")
  assert.ok(await evaluate(`(() => {
    const row = document.querySelector('.terminal-queries')
    const toggle = row.querySelector('[role=switch]').getBoundingClientRect()
    const copy = row.querySelector('div').getBoundingClientRect()
    return row.scrollWidth <= row.clientWidth + 1 && toggle.right <= window.innerWidth && toggle.left >= 0 &&
      (toggle.left >= copy.right || toggle.top >= copy.bottom)
  })()`))
  await capturePolish('memory-terminal-narrow')
  await resize(1140)
  await waitFor("window.innerWidth === 1140 && document.querySelector('.terminal-queries [role=switch]')")
  // A disabled provider must not silently regain its grant on re-enable.
  await click('.model-settings [role=switch]')
  await waitFor("!document.querySelector('.terminal-queries [role=switch]')")
  await click('.model-settings [role=switch]')
  await waitFor("document.querySelector('.terminal-queries [role=switch]')?.getAttribute('aria-checked') === 'false'")
  await click('.model-settings [role=switch]')
  await waitFor("document.querySelector('.model-settings footer button')")
  await click('.model-settings footer button')
  await waitFor("window.__memoryWrites.length === 3 && !window.__memoryWrites[2].enabled && !window.__memoryWrites[2].cliQueries")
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
      // Responsive navigation moves the panel as the sidebar appears. Wait
      // for the tab to be the real pointer target before sending input.
      await waitFor(`(async () => {
        const tab=document.querySelector('[data-memory-tab=overview]')
        const bounds=tab.getBoundingClientRect()
        await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))
        const next=tab.getBoundingClientRect()
        return bounds.x===next.x && bounds.y===next.y && tab.contains(document.elementFromPoint(next.x+next.width/2,next.y+next.height/2))
      })()`)
      const fit = async () => {
        await waitFor("[...document.querySelectorAll('.settings-root, .cat-content, .memory-settings, .model-settings, .memory-preferences, .device-info, .memory-lessons, .lesson, .memory-group, .overview, .phase-flow, .memory-card, .catalog, .scroll-area, .fields, .trace-organizer, .trace-preview, .trace-controls')].every(el => !el.clientWidth || el.scrollWidth <= el.clientWidth + 1)")
        assert.ok(!await evaluate("document.querySelector('.memory-settings').innerText.includes('settings.memory.')"))
        assert.doesNotMatch(await evaluate("document.querySelector('.memory-settings').innerText"), /新建记忆|New memory/)
      }
      await fit()
      await click('[data-memory-tab=overview]')
      await waitFor("document.querySelectorAll('.memory-group').length === 4")
      assert.match(await evaluate("document.querySelector('.phase-flow').innerText"),
        lang === 'zh-CN' ? /阅读源码/ : /Read source/)
      if (!await evaluate("!!document.querySelector('.memory-lessons[open]')")) await click('.memory-lessons summary')
      await waitFor("document.querySelector('.memory-lessons[open]')?.innerText.includes('cargo test')")
      if (await evaluate("document.querySelectorAll('.memory-lessons .lesson').length < 6")) await click('.memory-lessons footer button:first-child')
      await waitFor("document.querySelectorAll('.memory-lessons .lesson').length === 6")
      assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"),
        lang === 'zh-CN' ? /批量作业[\s\S]*持续费用更低/ : /Batch jobs[\s\S]*lower ongoing cost/)
      assert.match(await evaluate("document.querySelector('.memory-lessons').innerText"),
        lang === 'zh-CN' ? /性能优化[\s\S]*真实工程/ : /Performance tuning[\s\S]*real projects or data/)
      await fit()
      if (width === 360) await capturePolish('memory-overview-narrow-' + lang)
      await click('[data-memory-tab=traces]')
      await waitFor("document.querySelector('.trace-organizer')?.offsetWidth > 0 && document.querySelectorAll('.trace-group').length === 2")
      await fit()
      if (width === 360) await capturePolish('memory-traces-narrow-' + lang)
      await click('[data-memory-tab=entries]')
      await waitFor("document.querySelectorAll('.memory-card').length === 7")
      assert.match(await evaluate("document.querySelector('.workflow-paused').innerText"),
        lang === 'zh-CN' ? /流程已暂停/ : /workflow is paused/)
      assert.ok(await evaluate("document.querySelector('.workflow-paused').closest('article').querySelector('.actions button').disabled"))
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
  await click('[data-memory-tab=overview]')
  if (!await evaluate("!!document.querySelector('.memory-lessons[open]')")) await click('.memory-lessons summary')
  await evaluate('window.confirm = () => true')
  await click('.memory-lessons .reset')
  await waitFor("!window.__memoryPrefs.reflections.length && !document.querySelector('.memory-lessons')")
  await click('[data-memory-tab=entries]')
  await waitFor("document.querySelectorAll('.memory-card').length === 7")
  await evaluate("window.confirm = message => message.includes('周报格式')")
  await clickElement(edited + ".querySelector('.actions .delete')")
  await waitFor("document.querySelectorAll('.memory-card').length === 6 && !document.querySelector('.memory-list').innerText.includes('周报格式')")
  await resize(360)
  await evaluate(`(async () => {
    const { i18n } = await import('/src/renderer/i18n.ts')
    i18n.global.locale.value = 'zh-CN'
    window.__mode = 'normal'
    window.electronAPI.conversationMemory = async (id, mode) => {
      if (id !== 'fixture') throw new Error('wrong thread')
      if (mode) window.__mode = mode
      return window.__mode
    }
    window.electronAPI.conversationMemoryReview = async id => {
      if (id !== 'fixture' || window.__mode !== 'normal') throw new Error('wrong thread mode')
      return { useMemory: true, updateMemory: true, provided: { user: 2, agent: 0, project: 1, inferred: 2 }, recent: [
        { category: 'workflow', summary: '发布前先检查测试，再由负责人验收。', revision: 2 }
      ] }
    }
    window.__businessTest.polish('thread-memory')
  })()`)
  await waitFor("document.querySelector('.thread-memory-trigger')")
  for (const mode of ['readOnly', 'off', 'normal']) {
    await click('.thread-memory-trigger')
    await waitFor("document.querySelectorAll('[data-memory-mode]').length === 3 && [...document.querySelectorAll('[data-memory-mode]')].every(el=>!el.disabled)")
    await waitFor("document.querySelector('.thread-memory-menu').getBoundingClientRect().right <= window.innerWidth")
    assert.equal(await evaluate("document.querySelector('[data-memory-mode][aria-pressed=true]').dataset.memoryMode"), await evaluate('window.__mode'))
    if (mode === 'off') await capturePolish('memory-chat')
    await click('[data-memory-mode=' + mode + ']')
    await waitFor(`window.__mode === '${mode}' && !document.querySelector('.thread-memory-menu')`)
  }
  await click('.thread-memory-trigger')
  await waitFor("document.querySelector('.thread-memory-menu .recent-memory')?.innerText.includes('负责人验收')")
  await waitFor("document.querySelector('.thread-memory-menu').innerText.includes('第 2 版')")
  await waitFor("document.querySelector('.thread-memory-menu .provided-memory')?.innerText.includes('个人 2 条 · 项目 1 条 · 经验推断 2 条')")
  assert.equal(await evaluate("document.querySelector('.provided-memory').innerText.includes('助手 0')"), false)
  assert.equal(await evaluate("document.querySelector('.thread-memory-menu').scrollWidth <= document.querySelector('.thread-memory-menu').clientWidth + 1"), true)
  await capturePolish('memory-chat-review')
  await click('[data-memory-mode=off]')
  await waitFor("!document.querySelector('.thread-memory-menu')")
  await click('.thread-memory-trigger')
  await waitFor("document.querySelector('[data-memory-mode=off][aria-pressed=true]')")
  assert.equal(await evaluate("document.querySelector('.thread-memory-menu .recent-memory')"), null)
  await click('[data-memory-manage]')
  await waitFor("document.querySelector('.memory-settings .overview') && !document.querySelector('.thread-memory-menu')")
  assert.equal(await evaluate('window.__mode'), 'off')
  console.log('Memory settings, thread modes, management link, provenance, correction, pin, deletion and bilingual layouts passed')
}
