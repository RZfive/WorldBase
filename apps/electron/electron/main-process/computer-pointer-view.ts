// Local, transparent overlay. Only display coordinates and the feedback kind enter this page.
export const computerPointerHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
  html, body { margin: 0; overflow: hidden; background: transparent; pointer-events: none; }
  #pointer { position: fixed; left: 0; top: 0; width: 0; height: 0; }
  #trail {
    position: absolute; right: 0; top: -5px; height: 10px;
    transform-origin: right center; opacity: 0;
    filter: drop-shadow(0 0 2px #967aff66);
  }
  #trail::before, #trail::after {
    content: ''; position: absolute; inset: 0;
    clip-path: polygon(0 50%, 100% 0, 100% 100%);
    background: linear-gradient(to right, transparent, #c6baffad 60%, white);
  }
  #trail::after {
    inset: 2px 0;
    background: linear-gradient(to right, transparent, #926effcc 56%, #633bf5);
  }
  .ring {
    position: absolute; inset: -26px; opacity: 0;
    border: 3px solid #6e43ff; border-radius: 50%;
    background: #9575ff26; box-shadow: 0 0 0 2px white, inset 0 0 0 1px #ffffffdf, 0 0 8px #6c42ff77;
  }
  #marker {
    position: absolute; transform-origin: top left;
    transform: scale(var(--side), var(--vertical));
    filter: drop-shadow(0 1px 2px #17084d66);
  }
  #arrow {
    width: 27px; height: 28px; background: white; transform-origin: top left;
    clip-path: polygon(0 0, 100% 41%, 54% 55%, 38% 100%);
  }
  #arrow::before {
    content: ''; display: block; height: 100%;
    background: linear-gradient(135deg, #916bff, #4931d0 80%);
    clip-path: polygon(11% 11%, 81% 40%, 49% 50%, 38% 81%);
  }
  #badge {
    position: absolute; left: 15px; top: 19px;
    font: 700 11px/16px system-ui, sans-serif; color: white; text-align: center;
    width: 23px; background: #5836db; border-radius: 6px; border: 1.5px solid white;
    transform: scale(var(--side), var(--vertical));
  }
</style>
</head>
<body>
<div id="pointer" hidden aria-hidden="true">
  <div id="trail"></div>
  <div class="ring"></div><div class="ring"></div>
  <div id="marker"><div id="arrow"></div><div id="badge">AI</div></div>
</div>
<script>
  const pointer = document.getElementById('pointer')
  const trail = document.getElementById('trail')
  const marker = document.getElementById('marker')
  const arrow = document.getElementById('arrow')
  const rings = document.querySelectorAll('.ring')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const position = (x, y) => 'translate3d(' + x + 'px,' + y + 'px,0)'

  // Cancellation settles the previous host request without queuing a stale animation.
  function cancelAnimations() {
    for (const animation of document.getAnimations()) animation.cancel()
  }

  window.clearPointer = () => {
    cancelAnimations()
    pointer.hidden = true
  }

  window.movePointer = async (fromX, fromY, x, y) => {
    cancelAnimations()
    const dx = x - fromX
    const dy = y - fromY
    const distance = Math.hypot(dx, dy)
    // Reflect only the marker at screen edges. Its tip always coincides with the target.
    pointer.style.setProperty('--side', x > innerWidth - 44 ? -1 : 1)
    pointer.style.setProperty('--vertical', y > innerHeight - 42 ? -1 : 1)
    pointer.style.transform = position(x, y)
    pointer.hidden = false
    if (reduced.matches || distance < 1) return

    const duration = Math.min(450, 200 + 7.5 * Math.sqrt(distance))
    const motion = pointer.animate(
      [{ transform: position(fromX, fromY) }, { transform: position(x, y) }],
      { duration, easing: 'cubic-bezier(.32,0,.32,1)' }
    )
    trail.style.width = Math.min(220, distance * 0.38) + 'px'
    trail.style.rotate = Math.atan2(dy, dx) + 'rad'
    trail.animate([
      { transform: 'scaleX(0)', opacity: 0 },
      { transform: 'scaleX(1)', opacity: 1, offset: 0.42 },
      { transform: 'scaleX(.55)', opacity: .84, offset: .72 },
      { transform: 'scaleX(0)', opacity: 0 }
    ], { duration })
    await Promise.allSettled([motion.finished])
  }

  window.pulsePointer = async kind => {
    if (pointer.hidden) return
    cancelAnimations()
    const twice = kind === 'double_click'
    const duration = twice ? 270 : 320
    const interval = 150
    const frames = reduced.matches
      ? [{ opacity: 1 }, { opacity: 0 }]
      : {
          opacity: [1, .95, 0],
          transform: ['scale(.28)', kind === 'scroll' ? 'scale(.65,1.25)' : 'scale(1.15)']
        }
    const effects = [rings[0].animate(frames, { duration, easing: 'ease-out' })]
    if (twice) effects.push(rings[1].animate(frames, { duration, delay: interval, easing: 'ease-out' }))
    effects.push(marker.animate({ opacity: [1, 0] },
      { duration: 110, delay: duration + (twice ? interval : 0) - 110, fill: 'forwards' }))
    if (!reduced.matches && kind !== 'scroll') {
      arrow.animate({ transform: ['scale(1)', 'scale(.78)', 'scale(1)'] },
        { duration: interval, iterations: twice ? 2 : 1 })
    }
    await Promise.allSettled(effects.map(effect => effect.finished))
  }
</script>
</body>
</html>`
