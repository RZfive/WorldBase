const canvas = document.querySelector('#canvas');
const context = canvas.getContext('2d');
const element = id => document.getElementById(id);
const kinds = {
  image: { name: '图片', icon: '▧' },
  video: { name: '视频', icon: '▶' },
  director: { name: '导演', icon: '◇' },
  sequence: { name: '分镜', icon: '▤' },
  note: { name: '便签', icon: '▱' },
};
const initialNodes = [
  { id: 'reference', kind: 'image', title: 'ORBIT · 产品参考', x: 26, y: 114, width: 220, height: 174, variant: 0, detail: '1080 × 720 · 导入素材', version: 'v1' },
  { id: 'director', kind: 'director', title: '导演台 · 低机位', x: 26, y: 345, width: 220, height: 192, detail: 'Camera 01 · 35mm · 构图参考', version: 'v3' },
  { id: 'keyframe', kind: 'image', title: '主视觉 · 首帧', x: 366, y: 98, width: 237, height: 206, variant: 1, detail: '1920 × 1080 · 生成图片', version: 'v2' },
  { id: 'video-a', kind: 'video', title: '方案 A · 缓慢推进', x: 731, y: 34, width: 244, height: 196, variant: 2, detail: 'Seedance · 5 秒 · 16:9', version: 'v1', status: '已完成' },
  { id: 'video-b', kind: 'video', title: '方案 B · 环绕运镜', x: 731, y: 326, width: 244, height: 196, variant: 3, detail: 'Seedance · 5 秒 · 16:9', version: 'v2', status: '已完成' },
  { id: 'endframe', kind: 'image', title: '镜头结束帧', x: 1103, y: 278, width: 237, height: 175, variant: 2, detail: '1920 × 1080 · 提取帧', version: 'v1' },
  { id: 'sequence', kind: 'sequence', title: '成片 · 分镜序列', x: 1103, y: 555, width: 244, height: 104, detail: '已选片段 · 尾帧参考', version: 'v1' },
];
const initialEdges = [
  { from: 'reference', to: 'keyframe', label: '产品参考', type: 'input' },
  { from: 'director', to: 'keyframe', label: '相机构图', type: 'composition' },
  { from: 'keyframe', to: 'video-a', label: '首帧', type: 'input' },
  { from: 'keyframe', to: 'video-b', label: '首帧', type: 'input' },
  { from: 'video-b', to: 'endframe', label: '截取尾帧', type: 'continuity' },
  { from: 'video-b', to: 'sequence', label: '选中片段', type: 'continuity' },
  { from: 'endframe', to: 'sequence', label: '连续参考', type: 'continuity' },
];
let nodes = structuredClone(initialNodes);
let edges = structuredClone(initialEdges);
let selectedId = 'keyframe';
let selectedVariant = 'video-b';
let camera = { x: 0, y: 0, zoom: 1 };
let size = { width: 0, height: 0, dpr: 1 };
let pointer = null;
let tool = 'select';
let animationFrame = 0;
let fitted = false;
let nextId = 1;
let palette;
let activeProjectId = 'orbit';
let currentView = 'canvas';
let creationKind = null;
const demoResources = [];
const demoProjectKey = 'worldbase-creative-canvas-demo-v1';
const defaultProject = { id: 'orbit', title: 'ORBIT · 概念短片', nodes: initialNodes, edges: initialEdges, selectedVariant: 'video-b' };
const demoProjects = loadDemoProjects();
const thumbs = new Map();

function loadDemoProjects() {
  try {
    const files = JSON.parse(localStorage.getItem(demoProjectKey) || 'null');
    if (Array.isArray(files) && files.some(project => project.id === 'orbit')) return files;
  } catch {}
  return [structuredClone(defaultProject)];
}

function saveDemoProject() {
  const project = demoProjects.find(project => project.id === activeProjectId);
  Object.assign(project, { nodes, edges, selectedVariant });
  try { localStorage.setItem(demoProjectKey, JSON.stringify(demoProjects)); } catch {}
}

function showView(view) {
  currentView = view;
  element('canvas-view').hidden = view !== 'canvas';
  element('library-view').hidden = view === 'canvas';
  element('add-node').hidden = view !== 'canvas';
  element('export').hidden = view !== 'canvas';
  closeAddMenu();
  for (const button of document.querySelectorAll('[data-view]')) button.setAttribute('aria-pressed', String(button.dataset.view === view));
  if (view === 'canvas') requestAnimationFrame(() => { resize(); fit(); });
  else renderLibrary(view);
}

function openDemoProject(id) {
  saveDemoProject();
  const project = demoProjects.find(item => item.id === id);
  if (!project) return;
  activeProjectId = id;
  nodes = project.nodes;
  edges = project.edges;
  selectedVariant = project.selectedVariant;
  element('project-title').textContent = project.title;
  select(nodes.find(node => node.id === 'keyframe')?.id ?? null);
  showView('canvas');
}

function closeAddMenu() {
  element('add-menu').hidden = true;
  element('add-node').setAttribute('aria-expanded', 'false');
}

function renderLibrary(view) {
  const heading = { projects: '项目库', materials: '素材库' };
  const container = element('library-items');
  container.replaceChildren();
  element('library-title').textContent = heading[view];
  const action = element('library-action');
  action.hidden = false;
  action.textContent = view === 'projects' ? '新建项目' : '导入资源';
  const items = view === 'projects' ? demoProjects : [...demoResources, ...initialNodes.filter(node => ['image', 'video'].includes(node.kind))];
  for (const item of items) {
    const card = document.createElement('article');
    card.className = 'library-item';
    if (view === 'materials' && item.src) {
      const media = document.createElement(item.kind === 'video' ? 'video' : 'img');
      media.src = item.src;
      if (item.kind === 'video') { media.preload = 'metadata'; media.controls = true; }
      else media.alt = item.title;
      card.append(media);
    } else if (view === 'materials') {
      const art = document.createElement('canvas');
      art.width = 240;
      art.height = 125;
      productArt(art.getContext('2d'), 0, 0, art.width, art.height, item.variant || 0);
      card.append(art);
    } else {
      const art = document.createElement('canvas');
      art.width = 240;
      art.height = 125;
      const firstImage = item.nodes.find(node => node.kind === 'image' && !node.resourceId && node.status !== '待生成');
      if (firstImage) productArt(art.getContext('2d'), 0, 0, art.width, art.height, firstImage.variant || 0);
      else {
        const cover = art.getContext('2d');
        rounded(cover, 0, 0, art.width, art.height, 8, palette.canvas);
        text(cover, '▧', 108, 72, palette.accent, 24);
      }
      card.append(art);
    }
    const title = document.createElement('strong');
    title.textContent = item.title;
    const detail = document.createElement('small');
    detail.textContent = view === 'projects' ? `${item.nodes.length} 个节点` : item.detail || item.mime;
    const button = createButton('', view === 'projects' ? '打开画布' : '添加到画布');
    button.addEventListener('click', () => {
      if (view === 'projects') openDemoProject(item.id);
      else {
        appendDemoNode(item.kind, item.title, item.detail || '导入资源', null, {
          variant: item.variant, resourceId: item.src ? item.id : undefined, status: item.status
        });
        showView('canvas');
      }
    });
    card.append(title, detail, button);
    container.append(card);
  }
  if (!items.length) container.textContent = '导入本地图片或视频后，可将它们添加到画布。';
}

function showCreation(kind) {
  creationKind = kind;
  closeAddMenu();
  const name = { project: '新建项目', note: '新建便签', image: '生成图片', edit: '编辑图片', video: '图生视频', director: '导演构图', sequence: '分镜序列' }[kind];
  element('creation-title').textContent = name;
  element('creation-name').value = kind === 'project' ? '' : name;
  element('creation-text').value = '';
  element('creation-text-field').hidden = kind === 'project';
  element('confirm-creation').textContent = ['image', 'edit', 'video'].includes(kind) ? '创建模拟任务' : '创建';
  const sourceField = element('creation-source-field');
  sourceField.hidden = !['edit', 'video'].includes(kind);
  const source = element('creation-source');
  source.replaceChildren();
  for (const node of nodes.filter(node => node.kind === 'image')) source.add(new Option(node.title, node.id, false, node.id === selectedId));
  source.required = !sourceField.hidden;
  element('creation-dialog').showModal();
  element('creation-name').select();
}

function appendDemoNode(kind, title, detail, sourceId, fields = {}) {
  const source = nodes.find(node => node.id === sourceId);
  const id = crypto.randomUUID();
  const media = ['image', 'video', 'director'].includes(kind);
  const box = bounds();
  const x = source ? Math.max(source.x + source.width + 65, box.right + 35) : nodes.length ? box.right + 65 : 0;
  nodes.push({ id, kind, title, x, y: source?.y ?? box.top, width: 226, height: media ? 180 : 105, detail, version: 'v1', ...fields });
  if (source) edges.push({ from: source.id, to: id, type: 'input', label: kind === 'video' ? '首帧' : '参考图' });
  saveDemoProject();
  select(id, true);
  return id;
}

function readPalette() {
  const style = getComputedStyle(document.documentElement);
  const value = key => style.getPropertyValue(`--ui-${key}`).trim();
  palette = {
    canvas: value('canvas'), surface: value('surface'), grid: value('grid'), edge: value('edge'),
    outline: value('outline'), ink: value('ink'), muted: value('muted'), accent: value('accent-ink'),
  };
}

function rounded(ctx, x, y, width, height, radius, fill, stroke) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.strokeStyle = stroke; ctx.stroke(); }
}

function text(ctx, value, x, y, color = '#d5dbe3', fontSize = 12, weight = 400) {
  ctx.font = `${weight} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
  ctx.fillStyle = color;
  ctx.fillText(value, x, y);
}

function truncate(ctx, value, maxWidth) {
  if (ctx.measureText(value).width <= maxWidth) return value;
  let label = value;
  while (label.length && ctx.measureText(`${label}…`).width > maxWidth) label = label.slice(0, -1);
  return `${label}…`;
}

function productArt(ctx, x, y, width, height, variant) {
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 5);
  ctx.clip();
  ctx.translate(x, y);
  ctx.scale(width / 320, height / 180);
  const themes = ['#45545a', '#b2734b', '#9b7c59', '#528b89'];
  const glow = ctx.createRadialGradient(190, 60, 12, 160, 100, 185);
  glow.addColorStop(0, themes[variant % themes.length]);
  glow.addColorStop(.5, '#30383b');
  glow.addColorStop(1, '#12181b');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 320, 180);
  ctx.fillStyle = '#161b1dbb';
  ctx.beginPath();
  ctx.moveTo(0, 142); ctx.lineTo(320, 135); ctx.lineTo(320, 180); ctx.lineTo(0, 180); ctx.fill();
  ctx.fillStyle = '#090d1190';
  ctx.beginPath(); ctx.ellipse(162, 145, 114, 19, 0, 0, Math.PI * 2); ctx.fill();
  if (variant === 3) { ctx.translate(9, -3); ctx.rotate(-.08); }
  const bodyGradient = ctx.createLinearGradient(62, 58, 236, 127);
  bodyGradient.addColorStop(0, '#69757a'); bodyGradient.addColorStop(.23, '#363f43'); bodyGradient.addColorStop(.75, '#1a2124'); bodyGradient.addColorStop(1, '#111619');
  rounded(ctx, 66, 62, 186, 79, 9, '#151b1e', '#667075');
  rounded(ctx, 70, 50, 177, 84, 8, bodyGradient, '#7e8586');
  rounded(ctx, 75, 54, 42, 14, 3, '#a3adae');
  rounded(ctx, 80, 56, 34, 10, 2, '#383f43');
  rounded(ctx, 80, 81, 47, 43, 5, '#252e31', '#4a5355');
  ctx.strokeStyle = '#85909550'; ctx.lineWidth = 1;
  for (let offset = 0; offset < 37; offset += 5) { ctx.beginPath(); ctx.moveTo(87 + offset, 85); ctx.lineTo(87 + offset, 119); ctx.stroke(); }
  rounded(ctx, 212, 42, 27, 8, 3, '#9da5a7', '#d0d0c8');
  rounded(ctx, 130, 43, 48, 8, 3, '#424d51', '#878c8d');
  const lensX = variant === 2 ? 169 : 177;
  const lensY = 94;
  const circle = (radius, fill, stroke, lineWidth = 1) => {
    ctx.beginPath(); ctx.arc(lensX, lensY, radius, 0, Math.PI * 2);
    ctx.fillStyle = fill; ctx.fill();
    if (stroke) { ctx.lineWidth = lineWidth; ctx.strokeStyle = stroke; ctx.stroke(); }
  };
  circle(52, '#14191c', '#626e72', 3);
  const metal = ctx.createLinearGradient(lensX - 45, lensY - 43, lensX + 43, lensY + 43);
  metal.addColorStop(0, '#ffd0a1'); metal.addColorStop(.26, '#b56134'); metal.addColorStop(.6, '#713119'); metal.addColorStop(1, '#e5a574');
  circle(45, metal, '#d69b72'); circle(38, '#252c2d', '#221917', 3);
  circle(32, '#080f12', '#596467', 2);
  const glass = ctx.createRadialGradient(lensX - 12, lensY - 9, 1, lensX, lensY, 30);
  glass.addColorStop(0, '#78989a'); glass.addColorStop(.24, '#2d5d64'); glass.addColorStop(.65, '#203437'); glass.addColorStop(1, '#0d161c');
  circle(28, glass, '#3b5358'); circle(15, '#14282e', '#5c7b80'); circle(8, '#080f13', '#344c50');
  ctx.fillStyle = '#d8e7df70'; ctx.beginPath(); ctx.ellipse(lensX - 10, lensY - 11, 7, 3, -.5, 0, Math.PI * 2); ctx.fill();
  text(ctx, 'O R B I T', 78, 76, '#d1d6d4', 7, 600);
  ctx.restore();
}

function directorArt(ctx, x, y, width, height) {
  ctx.save();
  rounded(ctx, x, y, width, height, 5, '#18272b');
  ctx.beginPath(); ctx.roundRect(x, y, width, height, 5); ctx.clip();
  ctx.translate(x, y); ctx.scale(width / 220, height / 120);
  ctx.strokeStyle = '#42636755'; ctx.lineWidth = .7;
  for (let line = 0; line < 10; line++) {
    ctx.beginPath(); ctx.moveTo(0, 36 + line * 9); ctx.lineTo(220, 36 + line * 9); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(110, 29); ctx.lineTo(line * 33 - 40, 120); ctx.stroke();
  }
  ctx.strokeStyle = '#73d3bc'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(25, 88); ctx.lineTo(160, 25); ctx.lineTo(175, 90); ctx.closePath(); ctx.stroke();
  ctx.fillStyle = '#67c6ad16'; ctx.fill();
  rounded(ctx, 119, 39, 40, 35, 3, '#34474a', '#93aca7');
  ctx.strokeStyle = '#8db2af'; ctx.beginPath(); ctx.arc(139, 56, 12, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = '#45605d'; ctx.beginPath(); ctx.arc(139, 56, 7, 0, Math.PI * 2); ctx.fill();
  rounded(ctx, 16, 77, 23, 18, 3, '#344d48', '#8be1c0');
  ctx.beginPath(); ctx.moveTo(39, 81); ctx.lineTo(49, 76); ctx.lineTo(49, 92); ctx.lineTo(39, 89); ctx.closePath(); ctx.strokeStyle = '#8be1c0'; ctx.stroke();
  ctx.setLineDash([4, 3]); ctx.strokeStyle = '#f0b97d'; ctx.beginPath(); ctx.moveTo(13, 105); ctx.quadraticCurveTo(65, 75, 98, 91); ctx.stroke(); ctx.setLineDash([]);
  text(ctx, 'CAM 01', 10, 15, '#9ce0cb', 8, 600); text(ctx, '35 mm', 171, 15, '#a8b9ba', 8);
  ctx.restore();
}

function drawNode(node) {
  const selected = node.id === selectedId;
  const kind = kinds[node.kind];
  context.lineWidth = selected ? 1.6 : 1;
  rounded(context, node.x, node.y, node.width, node.height, 12, palette.surface, selected ? palette.accent : palette.outline);
  context.save();
  context.translate(node.x, node.y);
  text(context, kind.icon, 12, 22, palette.muted, 13, 600);
  context.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
  text(context, truncate(context, node.title, node.width - 72), 31, 22, palette.ink, 12, 600);
  text(context, node.version, node.width - 26, 21, palette.muted, 10);
  const artWidth = node.width - 20;
  const artHeight = node.height - 64;
  if (node.kind === 'image' || node.kind === 'video') {
    const thumbnail = thumbs.get(node.resourceId);
    if (thumbnail) context.drawImage(thumbnail, 10, 32, artWidth, artHeight);
    else if (node.resourceId || node.status === '待生成') {
      rounded(context, 10, 32, artWidth, artHeight, 5, palette.canvas);
      text(context, node.status || '本地资源', 22, 55, palette.muted, 11);
    } else productArt(context, 10, 32, artWidth, artHeight, node.variant || 0);
    if (node.kind === 'video' && !node.resourceId && node.status !== '待生成') {
      context.fillStyle = '#14181baf'; context.beginPath(); context.arc(node.width / 2, 32 + artHeight / 2, 18, 0, Math.PI * 2); context.fill();
      context.beginPath(); context.moveTo(node.width / 2 - 4, 32 + artHeight / 2 - 7); context.lineTo(node.width / 2 + 8, 32 + artHeight / 2); context.lineTo(node.width / 2 - 4, 32 + artHeight / 2 + 7); context.closePath(); context.fillStyle = '#e9eded'; context.fill();
      if (node.id === selectedVariant || node.status === '待生成') {
        rounded(context, 16, 39, 51, 18, 5, '#121924db');
        text(context, node.id === selectedVariant ? '已选方案' : '待生成', 22, 51, '#f1f4fc', 9);
      }
    }
  } else if (node.kind === 'director') {
    directorArt(context, 10, 32, artWidth, artHeight);
  } else if (node.kind === 'sequence') {
    const chosen = nodes.find(item => item.id === selectedVariant);
    const previews = [2, chosen?.variant ?? 3];
    for (let index = 0; index < previews.length; index++) productArt(context, 10 + index * (artWidth / 2 + 2), 33, artWidth / 2 - 2, 39, previews[index]);
  } else {
    text(context, '补充镜头设计与创作需求', 13, 53, palette.muted, 12);
  }
  text(context, truncate(context, node.detail, node.width - 24), 11, node.height - 12, palette.muted, 10);
  context.restore();
}

function drawEdge(edge) {
  const source = nodes.find(node => node.id === edge.from);
  const target = nodes.find(node => node.id === edge.to);
  if (!source || !target) return;
  const active = edge.from === selectedId || edge.to === selectedId;
  const color = active ? palette.accent : palette.edge;
  let start = { x: source.x + source.width, y: source.y + source.height / 2 };
  let end = { x: target.x, y: target.y + target.height / 2 };
  context.beginPath();
  if (target.x < source.x) {
    start = { x: source.x, y: source.y + source.height / 2 };
    end = { x: target.x + target.width, y: target.y + target.height / 2 };
    const bend = Math.max(25, (start.x - end.x) * .5);
    context.moveTo(start.x, start.y); context.bezierCurveTo(start.x - bend, start.y, end.x + bend, end.y, end.x, end.y);
  } else if (Math.abs(target.x - source.x) < 20) {
    start = { x: source.x + source.width / 2, y: source.y + source.height };
    end = { x: target.x + target.width / 2, y: target.y };
    const bend = (end.y - start.y) / 2;
    context.moveTo(start.x, start.y); context.bezierCurveTo(start.x, start.y + bend, end.x, end.y - bend, end.x, end.y);
  } else {
    const bend = Math.max(24, (end.x - start.x) * .5);
    context.moveTo(start.x, start.y); context.bezierCurveTo(start.x + bend, start.y, end.x - bend, end.y, end.x, end.y);
  }
  context.lineWidth = active ? 1.6 : 1.15;
  context.strokeStyle = color;
  if (edge.type === 'continuity') context.setLineDash([6, 4]);
  context.stroke(); context.setLineDash([]);
  if ((!active && camera.zoom < .7) || camera.zoom < .45) return;
  const centerX = (start.x + end.x) / 2;
  const centerY = (start.y + end.y) / 2;
  context.font = '10px -apple-system, "PingFang SC", sans-serif';
  const labelWidth = context.measureText(edge.label).width + 12;
  rounded(context, centerX - labelWidth / 2, centerY - 8, labelWidth, 16, 4, palette.canvas);
  text(context, edge.label, centerX - labelWidth / 2 + 6, centerY + 3, active ? palette.accent : palette.muted, 10, 500);
}

function bounds() {
  if (!nodes.length) return { left: 0, top: 0, right: 226, bottom: 180 };
  return {
    left: Math.min(...nodes.map(node => node.x)), top: Math.min(...nodes.map(node => node.y)),
    right: Math.max(...nodes.map(node => node.x + node.width)), bottom: Math.max(...nodes.map(node => node.y + node.height)),
  };
}

function fit() {
  const box = bounds();
  const usableHeight = Math.max(80, element('agent-form').getBoundingClientRect().top - canvas.getBoundingClientRect().top);
  camera.zoom = Math.max(.1, Math.min(1.1, (size.width - 48) / (box.right - box.left), (usableHeight - 64) / (box.bottom - box.top)));
  camera.x = (size.width - (box.right + box.left) * camera.zoom) / 2;
  camera.y = (usableHeight - (box.top + box.bottom) * camera.zoom) / 2 + 7;
  scheduleDraw();
}

function draw() {
  animationFrame = 0;
  context.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
  context.fillStyle = palette.canvas; context.fillRect(0, 0, size.width, size.height);
  const step = Math.max(13, 28 * camera.zoom);
  context.fillStyle = palette.grid;
  for (let x = ((camera.x % step) + step) % step; x < size.width; x += step) {
    for (let y = ((camera.y % step) + step) % step; y < size.height; y += step) context.fillRect(x, y, 1, 1);
  }
  context.translate(camera.x, camera.y); context.scale(camera.zoom, camera.zoom);
  for (const edge of edges) drawEdge(edge);
  for (const node of nodes) drawNode(node);
  if (!nodes.length) {
    context.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
    context.textAlign = 'center';
    text(context, '从「新建节点」开始创作', size.width / 2, size.height / 2 - 25, palette.muted, 13);
    context.textAlign = 'start';
  }
  positionNodeActions();
  element('zoom').textContent = `${Math.round(camera.zoom * 100)}%`;
}

function scheduleDraw() {
  if (!animationFrame) animationFrame = requestAnimationFrame(draw);
}

function resize() {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  size = { width: rect.width, height: rect.height, dpr: Math.min(devicePixelRatio || 1, 2) };
  canvas.width = Math.round(size.width * size.dpr); canvas.height = Math.round(size.height * size.dpr);
  if (!fitted) { fitted = true; fit(); } else scheduleDraw();
}

function currentNode() { return nodes.find(node => node.id === selectedId); }

function select(nodeId, focus = false) {
  if (nodeId !== null && !nodes.some(node => node.id === nodeId)) return;
  if (selectedId !== nodeId) element('agent-result').hidden = true;
  selectedId = nodeId;
  refreshSelection();
  if (focus) focusNode();
  scheduleDraw();
}

function focusNode() {
  const node = currentNode();
  if (!node) return;
  camera.x = size.width / 2 - (node.x + node.width / 2) * camera.zoom;
  camera.y = size.height / 2 - (node.y + node.height / 2) * camera.zoom;
  scheduleDraw();
}

function createButton(className, textValue) {
  const button = document.createElement('button');
  button.className = className; button.textContent = textValue; button.type = 'button';
  return button;
}

function refreshSelection() {
  const node = currentNode();
  const reference = element('reference-label');
  reference.hidden = !node;
  reference.textContent = node ? `@ ${node.title}` : '';
  const action = element('variant');
  action.hidden = !node || !['image', 'video', 'director'].includes(node.kind);
  action.textContent = node?.kind === 'video' && node.id !== selectedVariant ? '选为成片' : '生成变体';
}

function positionNodeActions() {
  const node = currentNode();
  const actions = element('node-actions');
  if (!node || pointer || camera.zoom < .45) {
    actions.hidden = true;
    return;
  }
  const x = (node.x + node.width / 2) * camera.zoom + camera.x;
  const y = node.y * camera.zoom + camera.y;
  actions.hidden = x < 0 || x > size.width || y < 0 || y > size.height - 90;
  if (actions.hidden) return;
  const halfWidth = actions.offsetWidth / 2 + 8;
  actions.style.left = `${Math.max(halfWidth, Math.min(size.width - halfWidth, x))}px`;
  actions.style.top = `${Math.max(4, y - actions.offsetHeight - 7)}px`;
}

function showResult(title, message = '', node = null) {
  setReferencePicker(false);
  element('result-title').textContent = title;
  element('agent-reply').textContent = message;
  const relations = element('relations');
  relations.replaceChildren();
  const links = node ? edges.filter(edge => edge.from === node.id || edge.to === node.id) : [];
  for (const edge of links) {
    const upstream = edge.to === node.id;
    const related = nodes.find(item => item.id === (upstream ? edge.from : edge.to));
    if (!related) continue;
    const button = createButton('relation', '');
    const direction = document.createElement('span');
    direction.className = 'direction';
    direction.textContent = upstream ? '↙' : '↗';
    const name = document.createElement('strong');
    name.textContent = related.title;
    const label = document.createElement('small');
    label.textContent = `${upstream ? '上游' : '下游'} · ${edge.label}`;
    button.append(direction, name, label);
    button.addEventListener('click', () => select(related.id, true));
    relations.append(button);
  }
  if (node && links.length === 0 && !message) element('agent-reply').textContent = '当前节点暂无关联。';
  element('agent-result').hidden = false;
  element('agent-result').scrollTop = 0;
}

function drawReferenceResults() {
  const term = element('reference-search').value.trim().toLowerCase();
  const results = element('reference-results');
  const matches = nodes.filter(node => `${node.title} ${kinds[node.kind].name}`.toLowerCase().includes(term));
  results.replaceChildren();
  for (const node of matches) {
    const button = createButton('reference-option', '');
    const name = document.createElement('strong');
    name.textContent = node.title;
    const label = document.createElement('small');
    label.textContent = kinds[node.kind].name;
    button.append(name, label);
    button.addEventListener('click', () => {
      select(node.id, true);
      setReferencePicker(false);
      element('prompt').focus();
    });
    results.append(button);
  }
  if (!matches.length) {
    const empty = document.createElement('span');
    empty.className = 'empty-result';
    empty.textContent = '没有匹配的节点';
    results.append(empty);
  }
}

function setReferencePicker(open) {
  element('reference-picker').hidden = !open;
  element('reference-toggle').setAttribute('aria-expanded', String(open));
  if (!open) return;
  element('agent-result').hidden = true;
  element('reference-search').value = '';
  drawReferenceResults();
  element('reference-search').focus();
}

function zoomAt(x, y, factor) {
  const oldZoom = camera.zoom;
  camera.zoom = Math.max(.1, Math.min(3, oldZoom * factor));
  camera.x = x - (x - camera.x) * camera.zoom / oldZoom;
  camera.y = y - (y - camera.y) * camera.zoom / oldZoom;
  scheduleDraw();
}

function eventPoint(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function hit(point) {
  const worldX = (point.x - camera.x) / camera.zoom;
  const worldY = (point.y - camera.y) / camera.zoom;
  return [...nodes].reverse().find(node => worldX >= node.x && worldX <= node.x + node.width && worldY >= node.y && worldY <= node.y + node.height);
}

canvas.addEventListener('pointerdown', event => {
  if (pointer || (event.button !== 0 && event.button !== 1)) return;
  const point = eventPoint(event);
  const canSelect = tool === 'select' && event.button === 0;
  const node = canSelect ? hit(point) : null;
  if (node) select(node.id);
  pointer = { id: event.pointerId, node, canSelect, moved: false, x: point.x, y: point.y };
  scheduleDraw();
  canvas.setPointerCapture(event.pointerId); canvas.style.cursor = 'grabbing';
});
canvas.addEventListener('pointermove', event => {
  const point = eventPoint(event);
  if (!pointer) { canvas.style.cursor = tool === 'pan' || !hit(point) ? 'grab' : 'pointer'; return; }
  if (pointer.id !== event.pointerId) return;
  const dx = point.x - pointer.x; const dy = point.y - pointer.y;
  if (dx || dy) pointer.moved = true;
  if (pointer.node) { pointer.node.x += dx / camera.zoom; pointer.node.y += dy / camera.zoom; }
  else { camera.x += dx; camera.y += dy; }
  pointer.x = point.x; pointer.y = point.y; scheduleDraw();
});
for (const eventName of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  canvas.addEventListener(eventName, event => {
    if (pointer?.id !== event.pointerId) return;
    if (eventName === 'pointerup' && pointer.canSelect && !pointer.node && !pointer.moved) select(null);
    if (pointer.node && pointer.moved) saveDemoProject();
    pointer = null;
    canvas.style.cursor = 'grab';
    scheduleDraw();
  });
}
canvas.addEventListener('wheel', event => {
  event.preventDefault(); const point = eventPoint(event); zoomAt(point.x, point.y, Math.exp(-event.deltaY * .0015));
}, { passive: false });

for (const name of ['select', 'pan']) {
  element(`${name}-tool`).addEventListener('click', () => {
    tool = name;
    for (const option of ['select', 'pan']) {
      const button = element(`${option}-tool`);
      button.classList.toggle('active', name === option);
      button.setAttribute('aria-pressed', String(name === option));
    }
  });
}
element('fit').addEventListener('click', fit);
element('reference-label').addEventListener('click', focusNode);
element('zoom-out').addEventListener('click', () => zoomAt(size.width / 2, size.height / 2, .8));
element('zoom-in').addEventListener('click', () => zoomAt(size.width / 2, size.height / 2, 1.25));
element('reset').addEventListener('click', () => {
  if (activeProjectId !== 'orbit') { fit(); return; }
  nodes = structuredClone(initialNodes);
  edges = structuredClone(initialEdges);
  selectedVariant = 'video-b';
  nextId = 1;
  element('agent-result').hidden = true;
  setReferencePicker(false);
  select('keyframe');
  fit();
  saveDemoProject();
});
element('theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme !== 'dark';
  root.dataset.theme = dark ? 'dark' : 'light';
  const label = dark ? '切换浅色主题' : '切换深色主题';
  element('theme').title = label;
  element('theme').setAttribute('aria-label', label);
  readPalette();
  scheduleDraw();
});
element('reference-toggle').addEventListener('click', () => setReferencePicker(element('reference-picker').hidden));
element('reference-search').addEventListener('input', drawReferenceResults);
element('reference-search').addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  element('reference-results').querySelector('button')?.click();
});
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('.agent-dock')) setReferencePicker(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.isComposing) return;
  if (!element('reference-picker').hidden) {
    setReferencePicker(false);
    element('reference-toggle').focus();
  } else if (!element('agent-result').hidden) {
    element('agent-result').hidden = true;
    element('prompt').focus();
  } else if (event.target !== element('prompt')) {
    select(null);
  }
});
element('inspect').addEventListener('click', () => {
  const node = currentNode();
  if (node) showResult(`${node.title} · 节点关系`, '', node);
});
element('close-result').addEventListener('click', () => {
  element('agent-result').hidden = true;
  element('prompt').focus();
});
for (const button of document.querySelectorAll('[data-view]')) button.addEventListener('click', () => showView(button.dataset.view));
element('add-node').addEventListener('click', () => {
  const open = element('add-menu').hidden;
  element('add-menu').hidden = !open;
  element('add-node').setAttribute('aria-expanded', String(open));
});
for (const button of document.querySelectorAll('[data-kind]')) button.addEventListener('click', () => showCreation(button.dataset.kind));
document.addEventListener('pointerdown', event => {
  if (!event.target.closest('#add-node, #add-menu')) closeAddMenu();
});
element('library-action').addEventListener('click', () => {
  if (currentView === 'projects') showCreation('project');
  else if (currentView === 'materials') element('resource-files').click();
});
element('close-creation').addEventListener('click', () => element('creation-dialog').close());
element('creation-form').addEventListener('submit', event => {
  event.preventDefault();
  const title = element('creation-name').value.trim();
  if (!title) return;
  if (creationKind === 'project') {
    const id = crypto.randomUUID();
    demoProjects.push({ id, title, nodes: [], edges: [], selectedVariant: null });
    openDemoProject(id);
  } else {
    const kind = creationKind === 'edit' ? 'image' : creationKind;
    const isGeneration = ['image', 'video'].includes(kind);
    const detail = element('creation-text').value.trim() || (isGeneration ? '本地模拟任务' : '创作节点');
    const sourceId = element('creation-source-field').hidden ? null : element('creation-source').value;
    appendDemoNode(kind, title, detail, sourceId, { status: isGeneration ? '待生成' : undefined });
    if (isGeneration) showResult('已创建任务', '样例使用本地任务占位。');
  }
  element('creation-dialog').close();
});
element('resource-files').addEventListener('change', event => {
  for (const file of event.target.files) {
    if (!/^(image|video)\//.test(file.type)) continue;
    const id = crypto.randomUUID();
    const src = URL.createObjectURL(file);
    const kind = file.type.startsWith('image/') ? 'image' : 'video';
    demoResources.push({ id, src, kind, title: file.name, mime: file.type });
    if (kind === 'image') {
      const preview = new Image();
      preview.onload = () => { thumbs.set(id, preview); scheduleDraw(); };
      preview.src = src;
    }
  }
  event.target.value = '';
  if (currentView === 'materials') renderLibrary('materials');
});
element('variant').addEventListener('click', () => {
  const source = currentNode();
  if (!source) return;
  if (source.kind === 'video' && source.id !== selectedVariant) {
    selectedVariant = source.id;
    const sequenceInput = edges.find(edge => edge.to === 'sequence' && edge.label === '选中片段');
    if (sequenceInput) sequenceInput.from = source.id;
    saveDemoProject();
    refreshSelection();
    scheduleDraw();
    showResult('已更新成片', `已用「${source.title}」替换成片片段。`);
    return;
  }
  const id = `variant-${crypto.randomUUID()}`;
  nextId++;
  nodes.push({ id, kind: 'video', title: `新视频变体 ${nextId - 1}`, x: bounds().right + 60, y: source.y, width: 244, height: 196, variant: nextId % 4, detail: '模拟任务 · 5 秒 · 16:9', version: 'v1', status: '待生成' });
  edges.push({ from: source.id, to: id, type: 'input', label: '派生变体' });
  saveDemoProject();
  select(id, true);
  showResult('已创建分支', `从「${source.title}」创建了一个模拟视频变体。`);
});
element('prompt').addEventListener('input', event => {
  const field = event.currentTarget;
  field.style.height = '';
  field.style.height = `${field.scrollHeight}px`;
});
element('prompt').addEventListener('keydown', event => {
  if (event.isComposing || event.key !== 'Enter' || event.shiftKey) return;
  event.preventDefault();
  element('agent-form').requestSubmit();
});
element('agent-form').addEventListener('submit', event => {
  event.preventDefault();
  const prompt = element('prompt').value.trim();
  if (!prompt) return;
  const node = currentNode();
  const scope = node ? ` · ${node.title}` : '';
  const response = node ? '当前引用的上下游关系如下。' : `当前画布包含 ${nodes.length} 个节点和 ${edges.length} 条关系。用 @ 可定位并引用节点。`;
  showResult(`Agent 演示${scope}`, `${response}\n指令「${prompt}」`, node);
  const field = element('prompt');
  field.value = '';
  field.style.height = '';
});
element('export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ nodes, edges, selectedVariant }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = 'orbit-creative-graph.json'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

readPalette();
const initialProject = demoProjects.find(project => project.id === activeProjectId);
nodes = initialProject.nodes;
edges = initialProject.edges;
selectedVariant = initialProject.selectedVariant;
refreshSelection();
new ResizeObserver(resize).observe(canvas);
