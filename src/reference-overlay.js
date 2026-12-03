const DEFAULT_OPACITY = 50;

function referenceCrop(viewport, aspect) {
  const box = viewport.getBoundingClientRect();
  const width = Math.max(1, Math.round(box.width));
  const height = Math.max(1, Math.round(box.height));
  return {
    left: (width - Math.min(width, height * aspect)) / 2,
    top: (height - Math.min(height, width / aspect)) / 2,
    width: Math.min(width, height * aspect),
    height: Math.min(height, width / aspect),
  };
}

export function createReferenceOverlay(video) {
  const viewport = document.getElementById('viewport');
  const layer = document.getElementById('reference-overlay');
  const toggle = document.getElementById('toggle-reference-overlay');
  const opacity = document.getElementById('reference-overlay-opacity');
  const context = layer.getContext('2d');

  let enabled = false;
  let state = { mode: 'orbit', ready: false, clean: false };
  let paint = null;
  let layout = null;

  function setOpacity() {
    layer.style.opacity = String(Number(opacity.value) / 100);
    opacity.setAttribute('aria-valuetext', opacity.value + '%');
  }

  function draw() {
    const canOverlay = Boolean(context && state.ready && !state.clean && state.mode === 'shot' && video.videoWidth && video.videoHeight);
    const active = enabled && canOverlay;
    toggle.disabled = !canOverlay;
    toggle.classList.toggle('active', active);
    toggle.setAttribute('aria-pressed', String(enabled));
    let reason = '叠显当前原片帧';
    if (!context) reason = '这个浏览器无法显示叠片';
    else if (!state.ready) reason = '先打开原片视频';
    else if (state.clean) reason = '正在导出预演';
    else if (state.mode !== 'shot') reason = '切换到成片机位后可叠显';
    toggle.title = reason;
    opacity.hidden = !active;
    opacity.disabled = !active;

    if (!active || video.seeking || video.readyState < 2) {
      layer.hidden = true;
      return;
    }

    const aspect = video.videoWidth / video.videoHeight;
    const rect = referenceCrop(viewport, aspect);
    // Keep the frame within the same letterbox as the WebGL shot pass.
    const dpr = Math.min(window.devicePixelRatio || 1, 1.65);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    const transform = [rect.left, rect.top, rect.width, rect.height, width, height].join(',');
    if (transform !== layout) {
      Object.assign(layer.style, {
        left: rect.left + 'px', top: rect.top + 'px',
        width: rect.width + 'px', height: rect.height + 'px',
      });
      if (layer.width !== width || layer.height !== height) {
        layer.width = width;
        layer.height = height;
        paint = null;
      }
      layout = transform;
    }

    if (!paint || paint.source !== video.currentSrc || paint.time !== video.currentTime) {
      context.drawImage(video, 0, 0, width, height);
      paint = { source: video.currentSrc, time: video.currentTime };
    }
    layer.hidden = false;
  }

  opacity.value = DEFAULT_OPACITY;
  opacity.addEventListener('input', setOpacity);
  toggle.addEventListener('click', () => {
    enabled = !enabled;
    draw();
  });
  setOpacity();
  return {
    update(nextState) {
      state = nextState;
      draw();
    },
  };
}
