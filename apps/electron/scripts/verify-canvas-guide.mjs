import assert from 'node:assert/strict'

export async function verifyCanvasGuide ({ call, evaluate, waitFor, studioClick, projectList, capturePolish }) {
  const brief = '在海边跟着一只纸船旅行'
  const plan = {
    title: '纸船出海',
    concept: '用一只蓝色纸船串起从港湾到远海的旅程。',
    edit: '依次衔接离岸、过桥与入海，最后在海面上多停留一拍。',
    shots: ['离岸', '过桥', '入海'].map(title => ({
      title, duration: 4,
      image: { prompt: title + '，蓝色纸船在画面左侧。', why: '右侧留白让纸船有前进空间。', check: '船头应朝右。' },
      video: { prompt: title + '，纸船从左向右漂去。', motion: '平稳跟拍', why: '保持行进方向。', check: '检查船身是否变形。' },
    })),
  }
  const revision = { prompt: '晨光中蓝色纸船驶离海岸。', why: '逆光强调船身轮廓。', check: '检查船沿的高光。' }
  // Reuse the short, locally recorded WebM from Quick Generate. The timeline,
  // duration probes, recorder, project persistence and result decoding are real.
  await evaluate(`window.__quickMedia.guide = {
    src: window.__quickMedia.videos.find(v => v.status === 'success' && v.src).src,
    frames: [], plan: ${JSON.stringify(plan)}, revision: ${JSON.stringify(revision)}
  }; void 0`)
  await evaluate(`(async () => {
    const config = await window.electronAPI.getProviders();
    const provider = config.providers.find(p => p.id === 'main');
    provider.modelCapabilities['gpt-test'] = { visionUnderstanding: true };
    window.__quickMedia.updateProviders(config);
  })()`)
  const project = projectList + '[0]'
  const counts = () => evaluate('window.__quickMedia.counts')
  const before = await counts()
  const click = async selector => {
    await waitFor(`document.querySelector('${selector}:enabled')?.offsetWidth > 0`)
    await studioClick(selector)
  }

  await capturePolish('canvas-guide-home')
  await click('[data-start=guide]')
  await click('textarea.guide-brief')
  await call('Input.insertText', { text: brief })
  await capturePolish('canvas-guide-brief')
  await click('.guide-plan')
  await waitFor("document.querySelector('.guide-begin:enabled')")
  assert.equal(JSON.parse(await evaluate('window.__quickMedia.requests.text')).brief, brief)
  const draft = await evaluate(project)
  for (const kind of ['image', 'video']) assert.equal(draft.nodes.filter(node => node.kind === kind).length, 3)
  assert.equal(draft.edges.filter(edge => edge.role === 'first-frame').length, 3)
  assert.deepEqual(await counts(), before, 'planning creates only drafts')
  await capturePolish('canvas-guide-plan')

  await click('.guide-begin')
  await click('.guide-refine')
  await waitFor("document.querySelector('.guide-apply:enabled')")
  assert.equal(JSON.parse(await evaluate('window.__quickMedia.requests.text')).current.prompt, plan.shots[0].image.prompt)
  assert.ok(!await evaluate(`${project}.nodes.some(n => n.prompt === '${revision.prompt}')`), 'revision is a preview')
  await capturePolish('canvas-guide-revision')
  await click('.guide-apply')
  await waitFor(`${project}.nodes.some(n => n.kind === 'image' && n.prompt === '${revision.prompt}')`)
  assert.deepEqual(await counts(), before, 'approving the prompt does not submit a media job')
  await click('.guide-generate')
  await waitFor("document.querySelector('.guide-next:enabled')")
  assert.equal(await evaluate('window.__quickMedia.requests.image.prompt'), revision.prompt)
  assert.deepEqual(await counts(), { ...before, image: before.image + 1 })
  assert.equal(await evaluate('window.__quickMedia.guide.frames.length'), 0, 'generation does not upload frames for review')
  const inspect = async total => {
    await click('.guide-critique')
    await waitFor("document.querySelector('.proposal .observation')")
    assert.equal(await evaluate('window.__quickMedia.guide.frames.length'), total)
    assert.ok(await evaluate("window.__quickMedia.guide.frames.at(-1).startsWith('data:image/jpeg;base64,')"))
    await click('.proposal .line button:first-child')
  }
  await inspect(1)
  await click('.guide-next')
  await click('.guide-generate')
  await waitFor("document.querySelector('.guide-media video')?.readyState >= 2")
  await inspect(2)
  await click('.guide-next')
  await click('.guide-batch')
  assert.deepEqual(await counts(), { ...before, image: before.image + 1, video: before.video + 1 }, 'batch waits for confirmation')
  await click('.guide-confirm-batch')
  await waitFor("document.querySelector('.guide-cut:enabled')")
  assert.deepEqual(await counts(), { ...before, image: before.image + 3, video: before.video + 3 })
  assert.deepEqual(await evaluate(`window.__quickMedia.videos.filter(job => job.projectId === ${project}.id).map(job => job.generation.settings.mode)`),
    ['frames', 'frames', 'frames'], 'each movie uses its generated first frame')
  await capturePolish('canvas-guide-ready')

  await click('.guide-cut')
  await waitFor("document.querySelectorAll('.cut-room [data-lane=V1] .segment').length === 3")
  const edit = await evaluate(project)
  const timeline = edit.nodes.find(node => node.timeline)
  const clips = edit.edges.filter(edge => edge.role === 'sequence' && edge.to === timeline.id)
  assert.deepEqual(clips.map(edge => edit.nodes.find(node => node.id === edge.from).prompt), plan.shots.map(shot => shot.video.prompt))
  await capturePolish('canvas-guide-cut')
  await click('.ai-edit')
  await waitFor("document.querySelector('.cut-ai-brief')")
  assert.ok((await evaluate("document.querySelector('.cut-ai-brief').value")).includes(plan.edit))
  await click('.cut-ai-close')
  await click('.cut-header .line button')
  await waitFor(`document.querySelector('.cut-header a[download]') && ${project}.edges.some(e => e.role === 'render' && e.from === '${timeline.id}')`)
  assert.deepEqual(await evaluate(`new Promise((resolve, reject) => {
    const video = document.createElement('video')
    video.onloadeddata = () => resolve([video.videoWidth, video.videoHeight])
    video.onerror = () => reject(new Error('The exported film is not playable'))
    video.src = document.querySelector('.cut-header a[download]').href
  })`), [1280, 720])
  await capturePolish('canvas-guide-export')
  await evaluate('delete window.__quickMedia.guide')
  console.log('Guided creation passed with six linked media drafts, individual and batch generation, a three-clip timeline and a playable export')
}
