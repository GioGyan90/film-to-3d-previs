import { EVIDENCE_TYPES, EVIDENCE_VALUES } from './reference-evidence.js';

const certaintyLabels = { visible:'画面确认', inferred:'邻帧推定', unknown:'待核' };
const statusLabels = { pass:'通过', conflict:'冲突', missing:'缺证', review:'待核' };
export const ARM_POINT_LABELS = { shoulder:'肩', elbow:'肘', wrist:'腕' };
const armLabels = Object.keys(ARM_POINT_LABELS);
export const isArmHeight = type => type==='arm-height-L' || type==='arm-height-R';
const escape = value => String(value ?? '').replace(/[&<>"']/g, character => (
  { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[character]
));
const code = frame => 'F' + String(frame).padStart(3,'0');
const options = (values, selected) => Object.entries(values).map(([value,label]) => (
  '<option value="'+escape(value)+'"'+(value===selected?' selected':'')+'>'+escape(label)+'</option>'
)).join('');

export function mountEvidencePanel(panel, config) {
  const { frame, role, actors, records, hasSource, groundVisible } = config;
  let editing = null;
  let points = [];
  const draft = () => panel.querySelector('form');
  panel.innerHTML = '<h3>原片姿态证据</h3>'
    +'<div class="fields evidence-fields"><label>核对角色<select id="evidence-role">'+options(actors,role)+'</select></label>'
    +'<div class="evidence-frame"><strong>原片 '+code(frame)+'</strong><span>在成片机位核对近远和标高</span></div></div>'
    +'<div class="evidence-frames" aria-label="原片邻帧"></div>'
    +'<div class="action-row"><button type="button" data-evidence-action="add">标注本帧</button>'
    +'<button type="button" data-evidence-action="shot">成片机位</button>'
    +'<button type="button" data-evidence-action="top" aria-pressed="'+groundVisible+'">俯视脚位</button></div>'
    +'<div class="action-row"><button type="button" data-evidence-action="report">导出已标帧复核</button></div>'
    +'<div class="evidence-editor"></div><div class="evidence-results"></div>';
  panel.querySelector('#evidence-role').onchange = event => config.selectRole(event.target.value);
  const frames = [frame-1,frame,frame+1].filter(value => value>=1 && config.canShow(value));
  const strip = panel.querySelector('.evidence-frames');
  strip.innerHTML = frames.map(value => '<button type="button" title="查看原片 '+code(value)+'" data-evidence-source="'+value+'"'
    +(value===frame?' aria-current="true"':'')+'><span>'+code(value)+'</span></button>').join('');
  if (hasSource) config.renderThumbnails(strip, frames);

  function edit(record) {
    editing = record?.type ?? null;
    points = structuredClone(record?.points ?? []);
    const type = record?.type ?? 'chest-facing';
    const editor = panel.querySelector('.evidence-editor');
    const otherRoles = Object.fromEntries(Object.entries(actors).filter(([id]) => id!==role));
    editor.innerHTML = '<form class="stack"><div class="fields evidence-fields"><label>核对关系<select name="type">'
      +options(EVIDENCE_TYPES,type)+'</select></label><label>预期<select name="expected">'+options(EVIDENCE_VALUES[type],record?.expected)
      +'</select></label></div><div class="fields evidence-fields"><label>证据状态<select name="certainty">'
      +options(certaintyLabels,record?.certainty ?? 'visible')+'</select></label><label>证据帧<input name="frames" value="'
      +escape((record?.sourceFrames ?? [frame]).join('、'))+'" placeholder="可填写多个原片帧号"></label></div>'
      +'<div class="fields evidence-fields" data-other-limb><label>对方角色<select name="otherRole">'
      +options(otherRoles,record?.otherRole)+'</select></label><label>对方腿<select name="otherSide">'
      +options({ L:'自身左腿', R:'自身右腿' },record?.otherSide)+'</select></label></div>'
      +'<label>原片线索<input name="note" value="'+escape(record?.note)+'" maxlength="600" placeholder="如前襟、鞋底或遮挡顺序"></label>'
      +'<div class="action-row"><button type="button" data-evidence-action="pick" aria-pressed="false"'
      +(hasSource?'':' disabled')+'>在原片点选</button><button type="button" data-evidence-action="unpick">撤下末点</button>'
      +'<span class="evidence-point-count" aria-live="polite"></span></div>'
      +'<div class="action-row"><button type="submit" class="primary">保存证据</button><button type="button" data-evidence-action="cancel">取消</button>'
      +(editing?'<button type="button" data-evidence-action="delete">删除本条</button>':'')+'</div></form>';
    const form = draft();
    const typeInput = form.elements.namedItem('type');
    const expected = form.elements.namedItem('expected');
    const updateType = () => { form.querySelector('[data-other-limb]').hidden = typeInput.value !== 'leg-spacing'; };
    typeInput.onchange = () => {
      config.stopPicking();
      points = [];
      expected.innerHTML = options(EVIDENCE_VALUES[typeInput.value]);
      updateType();
      updatePoints(true);
    };
    updateType();
    form.onsubmit = event => {
      event.preventDefault();
      const data = new FormData(form);
      const sourceFrames = data.get('frames').trim().split(/[ ,，、]+/).filter(Boolean).map(Number);
      if (sourceFrames.some(value => !Number.isSafeInteger(value) || value<1) || !sourceFrames.length) {
        config.notify('证据帧需填写有效的原片帧号');
        return;
      }
      const type = data.get('type');
      const record = {
        frame,role,type,expected:data.get('expected'),certainty:data.get('certainty'),sourceFrames,
        note:data.get('note').trim(),points,
      };
      if (type === 'leg-spacing' && data.get('otherRole')) {
        record.otherRole = data.get('otherRole');
        record.otherSide = data.get('otherSide');
      }
      config.stopPicking();
      config.save(record,editing);
    };
    updatePoints(true);
    typeInput.focus();
  }

  function updatePoints(show = false) {
    const count = panel.querySelector('.evidence-point-count');
    if (count) {
      const type = draft()?.elements.namedItem('type').value;
      const next = isArmHeight(type) ? armLabels[points.length] : null;
      count.textContent = next ? '下一点 · '+ARM_POINT_LABELS[next] : points.length+' 个标点';
    }
    if (show) config.showPoints(points);
  }

  panel.onclick = event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.evidenceSource) {
      config.jumpToSource(+button.dataset.evidenceSource);
      return;
    }
    const record = records.find(item => item.type===button.dataset.evidenceType);
    switch (button.dataset.evidenceAction) {
      case 'add': config.stopPicking(); edit(); break;
      case 'edit': config.stopPicking(); edit(record); break;
      case 'inspect': config.stopPicking(); config.inspect(record); break;
      case 'shot': config.switchView('shot'); break;
      case 'top': config.toggleGround(); break;
      case 'report': config.exportReview(); break;
      case 'cancel': config.stopPicking(); panel.querySelector('.evidence-editor').replaceChildren(); config.showPoints([]); break;
      case 'delete': config.stopPicking(); config.remove(editing); break;
      case 'unpick': points.pop(); updatePoints(true); break;
      case 'pick': {
        const active = button.getAttribute('aria-pressed')==='true';
        if (active) config.stopPicking();
        else if (!config.startPicking(point => {
          const type = draft()?.elements.namedItem('type').value;
          const label = isArmHeight(type) ? armLabels[points.length] : String(points.length+1);
          if (!label || points.length>=12) return config.notify('所需标点已齐，可撤下末点修改');
          points.push({ ...point,label });
          updatePoints(true);
        })) break;
        button.setAttribute('aria-pressed',String(!active));
        updatePoints(true);
        break;
      }
    }
  };
}

export function renderEvidenceResults(panel, rows, { actor, rawCoverage }) {
  const target = panel?.querySelector('.evidence-results');
  if (!target) return;
  const markup = '<p class="evidence-coverage" data-coverage="'+(rawCoverage?'present':'missing')+'">'
    +escape(actor)+(rawCoverage?'有原片关节点':'原片关节点缺证')+'</p>'
    +(!rows.length?'<p class="status warn" data-evidence-status="missing">缺证 · 本帧这个角色还没有姿态证据。</p>':'')
    +rows.map(({ record, status, observed }) => {
      const sources = record.sourceFrames.map(source=>'<button type="button" data-evidence-source="'+source+'">'+code(source)+'</button>').join('');
      const expected = EVIDENCE_VALUES[record.type]?.[record.expected] ?? record.expected;
      return '<div class="evidence-result" data-evidence-status="'+escape(status)+'" data-evidence-kind="'+escape(record.type)+'">'
        +'<strong>'+escape(EVIDENCE_TYPES[record.type])+' <span>'+statusLabels[status]+'</span></strong>'
        +'<p>'+escape(expected)+(observed?' · '+escape(observed):'')+'</p>'
        +(record.note?'<p>'+escape(record.note)+'</p>':'')
        +'<div class="action-row"><span>'+escape(certaintyLabels[record.certainty])+'</span>'+sources
        +'<button type="button" data-evidence-action="inspect" data-evidence-type="'+escape(record.type)+'">定位</button>'
        +'<button type="button" data-evidence-action="edit" data-evidence-type="'+escape(record.type)+'">编辑</button></div></div>';
    }).join('');
  if (target._markup!==markup) {
    target.innerHTML = markup;
    target._markup = markup;
  }
}

export function createEvidenceThumbnails() {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  let clip, cache = new Map(), queue = Promise.resolve();
  const wait = (name, action) => new Promise(resolve => {
    function finish(ready) {
      clearTimeout(timer);
      video.removeEventListener(name, onEvent);
      video.removeEventListener('error', onError);
      resolve(ready);
    }
    const onEvent = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(onError, 3000);
    video.addEventListener(name, onEvent);
    video.addEventListener('error', onError);
    action();
  });
  return (strip, frames, source, fps) => {
    if (!source) return;
    queue = queue.catch(()=>{}).then(async () => {
      if (!strip.isConnected) return;
      if (clip!==source || video.readyState<2) {
        clip = source;
        cache = new Map();
        if (!await wait('loadeddata', () => { video.src=source; video.load(); })) return;
      }
      for (const frame of frames) {
        if (!strip.isConnected) break;
        const key = fps+'|'+frame;
        if (!cache.has(key)) {
          const time = Math.min(video.duration-.001,(frame-1+.08)/fps);
          if (Math.abs(time-video.currentTime)>.001 && !await wait('seeked', () => {video.currentTime=time;})) continue;
          const canvas = document.createElement('canvas');
          const scale = 136 / Math.max(video.videoWidth,video.videoHeight);
          canvas.width = Math.round(video.videoWidth*scale);
          canvas.height = Math.round(video.videoHeight*scale);
          canvas.getContext('2d').drawImage(video,0,0,canvas.width,canvas.height);
          cache.set(key,canvas.toDataURL('image/jpeg',.76));
          if (cache.size>60) cache.delete(cache.keys().next().value);
        }
        const button = strip.querySelector('[data-evidence-source="'+frame+'"]');
        if (!button) continue;
        const preview = new Image();
        preview.alt = '';
        preview.src = cache.get(key);
        button.prepend(preview);
      }
    });
  };
}
