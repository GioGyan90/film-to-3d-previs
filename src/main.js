import { PerspectiveCamera } from 'three';
import { JOINTS, clampJoint, probeScene } from './rig.js';
import { makeStage, VIEW_LABELS } from './stage.js';
import { inspectMeshes } from './mesh-check.js';
import {
  LIMB_ALIGNMENT_CHAINS, readAlignmentState, alignmentChanges, reverseBends, directionIssues,
  readJointDirection, readTorsoAlignment, collectExtensions, extendedKeyframes, readWristAlignment, readWristStates,
  wristWarnings, referenceBendDirections, referenceArmDirections,
} from './joint-alignment.js';
import { createReferenceOverlay } from './reference-overlay.js';
import { poseVectorSnapshot, reviewAxes } from './pose-review.js';
import { DEFAULT_REFERENCE_VECTOR_SIZE, drawReferenceVectors } from './pose-vectors.js';
import { readArmRecovery, armRecoveryIssues } from './arm-recovery.js';
import {
  createProject, createDemoProject, validateProject, samplePose, upsertPose, deletePose,
  sampleCamera, upsertCamera, upsertCameraKey, deleteCameraKey, upsertCameraCut, deleteCameraCut,
  resizeProject, upsertContact, deleteContact, activeContacts, upsertRecovery, deleteRecovery,
} from './timeline.js';

const $ = id => document.getElementById(id);
const roleNames = { blue: '蓝方', red: '红方' };
const roles = ['blue', 'red'];
const ui = $('inspector');
const reference = $('reference-video');
const referenceOverlay = createReferenceOverlay(reference);
const experiment = globalThis.STUDIO_EXPERIMENT;
const referenceVectorSize = experiment?.referenceVectorSize ?? DEFAULT_REFERENCE_VECTOR_SIZE;
const storageKey = ['animation-studio-v1', experiment?.id, experiment?.revision].filter(Boolean).join(':');
const clip = (value, min, max) => Math.min(max, Math.max(min, value));
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[char]);
const round = value => Number(Number(value).toFixed(3));
const timeCode = (frame, fps) => ((frame - 1) / fps).toFixed(2) + ' s';
const frameCode = frame => 'F' + String(frame).padStart(3, '0');
const newId = prefix => prefix + '-' + Math.random().toString(36).slice(2, 9);
const numberField = (title, id, value, step = '.01', min = '', max = '') => (
  '<label>'+esc(title)+'<input type="number" id="'+esc(id)+'" aria-label="'+esc(title)
  +'" step="'+step+'" value="'+esc(round(value))+'" min="'+min+'" max="'+max+'"></label>'
);
const jointTitle = id => JOINTS.find(joint => joint.id === id)?.label ?? id;
const contactsLabel = { touch: '接触', near: '近擦', avoid: '留空' };

function normalProject(raw) {
  const clean = validateProject(raw);
  clean.props ??= [];
  clean.reference ??= { name: '', fps: clean.fps, inFrame: 1 };
  return clean;
}

function readInitialProject() {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) return normalProject(saved);
  } catch {
    // The portable file also runs with storage disabled.
  }
  return normalProject(experiment?.project ?? createDemoProject());
}

let project = readInitialProject();
let frame = 1;
let view = 'orbit';
let tab = 'actor';
let role = 'blue';
let jointId = 'chest';
let cameraId = project.cameraCuts[0].cameraId;
let cameraOverride;
let propId;
let gridOn = true;
let jointGuides = false;
let surfaceGuide = false;
let vectorView = false;
let playing = false;
let playbackStartFrame = 1;
let playbackStartTime = 0;
let recording = null;
let scanning = false;
let scanGeneration = 0;
let scanResults = [];
let alignmentResults = null;
let precisionResults = null;
let lastIssues = [];
let mediaUrl = '';
let mediaReady = false;
let requestedReferenceFrame = 0;
let pendingPose;
let stage;
let assetsReady = false;
let toastTimer;
const undoStack = [];
const redoStack = [];

function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3000);
}

function persist() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(project));
  } catch {
    // A project export remains usable with local storage disabled or full.
  }
}

function commit(change, message) {
  if (recording) return;
  const previous = structuredClone(project);
  try {
    change(project);
  } catch (error) {
    project = previous;
    toast(error.message);
    refresh();
    return;
  }
  undoStack.push(previous);
  if (undoStack.length > 50) undoStack.shift();
  redoStack.length = 0;
  scanGeneration += 1;
  scanning = false;
  scanResults = [];
  alignmentResults = null;
  precisionResults = null;
  pendingPose = undefined;
  persist();
  refresh();
  if (message) toast(message);
}

function replaceProject(candidate) {
  commit(() => {
    project = candidate;
    frame = 1;
    cameraId = project.cameraCuts[0].cameraId;
    cameraOverride = undefined;
    propId = undefined;
  });
}

function undoRedo(from, to) {
  if (recording || from.length === 0) return;
  to.push(project);
  project = from.pop();
  pendingPose = undefined;
  cameraOverride = undefined;
  scanGeneration += 1;
  scanning = false;
  scanResults = [];
  alignmentResults = null;
  precisionResults = null;
  persist();
  refresh();
}

function download(blob, extension) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (project.title || '动画项目').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') + extension;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 45_000);
}

function sourceFrameAtPlayhead(at = frame) {
  return Math.floor((at - 1) * project.reference.fps / project.fps + 1e-6) + project.reference.inFrame;
}

function referenceVectorFrame(at = frame) {
  if (!experiment || !project.reference || reference.dataset.file !== experiment.referenceName ||
      project.reference.fps !== experiment.referenceVectorFps) return null;
  return experiment.referenceVectorFrames?.[sourceFrameAtPlayhead(at)] ?? null;
}

function seekReference(force = false) {
  if (!mediaReady || reference.seeking && !force) return;
  const sourceFrame = sourceFrameAtPlayhead();
  const expected = Math.min(Math.max(0, reference.duration - .001), (sourceFrame === 1 ? 0 : sourceFrame - 1 + .08) / project.reference.fps);
  if (Math.abs(reference.currentTime - expected) > .001) reference.currentTime = expected;
}

function showReferenceStatus() {
  $('reference-fps').value = project.reference.fps;
  $('reference-in').value = project.reference.inFrame;
  const name = mediaReady ? reference.dataset.file : project.reference.name;
  $('reference-name').textContent = mediaReady ? name : name ? '重新打开 · ' + name : '尚未打开原片';
  $('reference-name').title = name || '';
  $('match-source').disabled = !mediaReady;
  seekReference(true);
}

function openMedia(file) {
  if (!file) return;
  setPlaying(false);
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaReady = false;
  mediaUrl = URL.createObjectURL(file);
  reference.dataset.file = file.name;
  reference.src = mediaUrl;
  reference.load();
}

reference.addEventListener('loadedmetadata', () => {
  if (!Number.isFinite(reference.duration)) {
    toast('这个视频无法确定时长');
    return;
  }
  mediaReady = true;
  reference.hidden = false;
  $('reference-placeholder').hidden = true;
  commit(p => {
    if (p.reference.name !== reference.dataset.file) delete p.reference.motionKeys;
    p.reference.name = reference.dataset.file;
  }, '原片已打开。片源帧率可在左栏确认。');
  seekReference(true);
});
reference.addEventListener('seeked', () => {
  if (!playing) seekReference();
});
reference.addEventListener('error', () => {
  mediaReady = false;
  reference.hidden = true;
  $('reference-placeholder').hidden = false;
  showReferenceStatus();
  toast('这个视频无法读取。可以试用 H.264 MP4。');
});
$('import-video').onclick = $('reference-placeholder').onclick = () => $('video-file').click();
$('video-file').addEventListener('change', event => {
  openMedia(event.target.files[0]);
  event.target.value = '';
});
const dropZone = $('reference-stage');
dropZone.addEventListener('dragover', event => {
  event.preventDefault();
  dropZone.classList.add('dragging');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragging'));
dropZone.addEventListener('drop', event => {
  event.preventDefault();
  dropZone.classList.remove('dragging');
  openMedia(event.dataTransfer.files[0]);
});
$('reference-fps').onchange = event => {
  const fps = clip(Number(event.target.value) || project.fps, 1, 120);
  commit(p => { p.reference.fps = fps; });
};
$('reference-in').onchange = event => {
  const inFrame = Math.max(1, Math.round(Number(event.target.value) || 1));
  commit(p => { p.reference.inFrame = inFrame; });
};
$('match-source').onclick = () => {
  const seconds = Math.max(0, reference.duration - (project.reference.inFrame - 1) / project.reference.fps);
  const count = clip(Math.floor(seconds * project.fps + .001), 2, 2880);
  commit(p => resizeProject(p, count), '总帧数已按原片更新');
};

function atPercent(value) { return 100 * (value - 1) / Math.max(1, project.frameCount - 1); }

function renderTracks() {
  const count = project.frameCount;
  const divisions = Math.max(1, Math.min(7, count - 1));
  const ticks = count === 1 ? [1] : Array.from({ length: divisions + 1 }, (_, index) => 1 + Math.round(index / divisions * (count - 1)));
  $('ruler').innerHTML = ticks.map(f => '<span class="tick" style="left:'+atPercent(f)+'%">'+f+'</span>').join('');
  $('camera-track').innerHTML = project.cameraCuts.map((cut, index) => {
    const cameraName = project.cameras.find(camera => camera.id === cut.cameraId)?.name ?? cut.cameraId;
    const end = project.cameraCuts[index+1]?.frame ?? count;
    return '<button class="cut" type="button" data-cut="'+cut.frame+'" style="left:'+atPercent(cut.frame)
      +'%;width:'+Math.max(.7, atPercent(end) - atPercent(cut.frame))+'%" title="'+esc(frameCode(cut.frame)+' '+cameraName)+'">'+esc(cameraName)+'</button>';
  }).join('');
  for (const actor of roles) {
    $(''+actor+'-track').innerHTML = project.actors[actor].map(key => (
      '<button class="key" type="button" data-role="'+actor+'" data-key="'+key.frame
      +'" style="left:'+atPercent(key.frame)+'%;--key-color:var(--'+actor+')" aria-label="'+roleNames[actor]
      +' '+frameCode(key.frame)+' 姿势关键帧" title="'+roleNames[actor]+' '+frameCode(key.frame)+(key.mode === 'hold' ? ' · 保持' : '')+'">◆</button>'
    )).join('');
  }
  $('event-track').innerHTML = project.contacts.map(event => (
    '<button class="event" type="button" data-event="'+esc(event.id)+'" style="left:'+atPercent(event.start)
      +'%" title="'+esc(frameCode(event.start)+' '+(contactsLabel[event.kind] ?? event.kind))+'">●</button>'
  )).join('');
  $('duration-label').textContent = project.fps + ' fps · '+round(count/project.fps)+' s';
  $('length').value = count;
  $('frame').max = count;
  $('scrub').max = count;
  $('undo').disabled = undoStack.length === 0;
  $('redo').disabled = redoStack.length === 0;
  paintPlayhead();
}

function paintPlayhead() {
  $('frame').value = frame;
  $('scrub').value = frame;
  $('playhead').style.left = atPercent(frame)+'%';
  $('playhead').title = frameCode(frame)+' · '+timeCode(frame,project.fps);
  for (const key of $('tracks-body').querySelectorAll('[data-key]')) {
    key.classList.toggle('active', Number(key.dataset.key) === frame);
  }
  const exactCut = project.cameraCuts.findLast(cut => cut.frame <= frame)?.frame;
  for (const cut of $('camera-track').querySelectorAll('[data-cut]')) {
    cut.classList.toggle('active', Number(cut.dataset.cut) === exactCut);
  }
}

function setFrame(next, fromPlayback = false) {
  const nextFrame = clip(Math.round(Number(next)) || 1, 1, project.frameCount);
  if (nextFrame === frame && fromPlayback) return;
  if (frame !== nextFrame) precisionResults = null;
  frame = nextFrame;
  pendingPose = undefined;
  paintPlayhead();
  seekReference(!fromPlayback);
  if (!fromPlayback) {
    applyActors(frame);
    renderInspector();
  }
}

function setPlaying(value) {
  playing = value;
  playbackStartFrame = frame;
  playbackStartTime = performance.now();
  $('play').textContent = playing ? 'Ⅱ' : '▶';
  $('play').setAttribute('aria-label', playing ? '暂停' : '播放');
  if (playing) {
    if (mediaReady) seekReference(true);
  } else {
    seekReference(true);
    renderInspector();
  }
}

function switchView(mode) {
  view = mode;
  for (const option of $('view-buttons').querySelectorAll('[data-view]')) {
    option.classList.toggle('active', option.dataset.view === mode);
    option.setAttribute('aria-pressed', String(option.dataset.view === mode));
  }
  $('view-controls').textContent = view === 'orbit' ? '拖拽旋转 · 滚轮缩放' : view === 'shot' ? '按时间轴切换成片机位' : '共享场景坐标';
  $('reset-view').disabled = mode !== 'orbit';
}

function selectTab(name) {
  tab = name;
  for (const option of $('editor-tabs').querySelectorAll('[data-tab]')) {
    option.classList.toggle('active', option.dataset.tab === tab);
    option.setAttribute('aria-selected', String(option.dataset.tab === tab));
  }
  if (tab !== 'camera') cameraOverride = undefined;
  renderInspector();
}

function chooseRole(actor, joint) {
  role = actor;
  if (joint) jointId = joint;
  selectTab('actor');
}

function refresh() {
  frame = clip(frame, 1, project.frameCount);
  if (!project.cameras.some(camera => camera.id === cameraId)) cameraId = project.cameraCuts[0].cameraId;
  $('project-name').textContent = project.title;
  showReferenceStatus();
  stage?.applyProps(project.props);
  renderTracks();
  renderInspector();
}

function optionsForJoints(value) {
  return JOINTS.filter(joint => !assetsReady || stage.actorByRole[role]?.hasJoint(joint.id)).map(joint => (
    '<option value="'+esc(joint.id)+'" '+(joint.id === value ? 'selected' : '')+'>'+esc(joint.label)+'</option>'
  )).join('');
}

function renderActor() {
  const key = project.actors[role].find(entry => entry.frame === frame);
  const pose = samplePose(project, role, frame);
  if (assetsReady && !stage.actorByRole[role].hasJoint(jointId)) {
    jointId = JOINTS.find(joint => stage.actorByRole[role].hasJoint(joint.id))?.id ?? jointId;
  }
  const joint = JOINTS.find(item => item.id === jointId) ?? JOINTS[0];
  const angles = pose.joints[joint.id] ?? [0,0,0];
  const rig = assetsReady ? stage.actorByRole[role] : null;
  const bend = LIMB_ALIGNMENT_CHAINS.find(chain => chain.middle === joint.id);
  const targetPoint = rig && (bend || /^(hand|foot)[LR]$/.test(joint.id)) ? rig.apply(pose).point(joint.id) : null;
  const editingWrist = /^hand[LR]$/.test(joint.id);
  const wrist = editingWrist && rig ? readWristAlignment(rig, joint.id.at(-1)) : null;
  const rollSide = /^(?:hand|forearm)[LR]$/.test(joint.id) ? joint.id.at(-1) : null;
  const editingTorso = joint.id === 'chest' || joint.id === 'pelvis';
  if (editingTorso && rig) rig.apply(pose);
  const directionText = rig ? selectedDirectionText(rig, joint.id) : '';
  const pinControls = ['L','R'].map((side,i) => {
    const pinned = !!pose.pins?.['foot'+side];
    return '<button id="pin-'+side+'" class="'+(pinned?'active':'')+'" '+(rig?'':'disabled')+' aria-pressed="'+pinned+'">'+
      ['左脚','右脚'][i]+(pinned?'已锁定':'锁定')+'</button>';
  }).join('');
  const handControls = [['fists','手握拳'],['thumbs','拇指内收']];
  const hands = handControls.flatMap(([field,label]) => ['L','R'].map((side,i) => '<label>'+['左','右'][i]+label
    +'<input type="range" id="'+field+'-'+side+'" min="0" max="1" step=".01" value="'+(pose[field]?.[side]??0)+'"></label>')).join('');
  const rows = joint.limits.map(([min,max], index) => {
    const axis = 'XYZ'[index];
    return '<div class="joint-row"><label for="angle-'+index+'">'+axis+'°</label><input id="angle-'+index
      +'" type="range" min="'+min+'" max="'+max+'" step=".1" value="'+angles[index]
      +'" aria-label="关节 '+axis+' 角度" '+(min === max ? 'disabled' : '')+'><input id="number-angle-'+index
      +'" type="number" min="'+min+'" max="'+max+'" step=".1" value="'+round(angles[index])
      +'" aria-label="角度 '+axis+'" '+(min === max ? 'disabled' : '')+'></div>';
  }).join('');
  ui.innerHTML = '<section><div class="toggles">'
    +'<button id="edit-blue" class="'+(role === 'blue'?'active':'')+'"><i class="legend-dot blue"></i>蓝方</button>'
    +'<button id="edit-red" class="'+(role === 'red'?'active':'')+'"><i class="legend-dot red"></i>红方</button></div>'
    +'<h3>站位与朝向</h3><div class="fields four">'+pose.position.map((v,i)=>numberField('XYZ'[i], 'pos-'+i,v)).join('')
    +numberField('朝向°','yaw',pose.yaw,1,-360,360)+'</div></section>'
    +'<section><h3>关节局部角度</h3><select id="joint" class="inline-select" aria-label="编辑关节">'+optionsForJoints(jointId)+'</select>'
    +'<div class="stack">'+rows+'</div>'
    +(editingWrist ? '<p class="status" id="wrist-readout">'+(wrist ? wristMessage(wrist) : '')+'</p>' : '')
    +(rollSide ? '<label>前臂绕轴 °<input id="forearm-roll" type="range" min="-80" max="80" step="1" value="'+(pose.forearmRoll?.[rollSide]??0)+'"></label>' : '')
    +(bend || editingTorso ? '<p class="status" id="joint-direction-readout">'+esc(directionText)+'</p>' : '')
    +'<p>拖动先预览，松开写入当前帧。</p></section>'
    +'<section><h3>'+frameCode(frame)+(key?' · 已有姿势关键帧':' · 当前姿势')+'</h3>'
    +'<label class="check-label"><input type="checkbox" id="hold-pose" '+(key?.mode==='hold'?'checked':'')+'>保持到下一个关键帧</label>'
    +'<div class="action-row"><button id="set-key" class="primary">写入姿势</button><button id="delete-key" '+(!key||frame===1?'disabled':'')+'>删除关键帧</button></div></section>'
    +'<section><h3>支撑脚与手型</h3><div class="toggles">'+pinControls+'</div><div class="fields">'+hands+'</div></section>'
    +(targetPoint?'<section><h3>'+(bend?'关节对齐 · ':'末端目标 · ')+esc(jointTitle(joint.id))+'</h3><div class="fields">'
      +targetPoint.toArray().map((v,i)=>numberField('目标 '+ 'XYZ'[i],'reach-'+i,v)).join('')
      +'</div><div class="action-row"><button id="solve-target">'+(bend ? (bend.kind==='elbow' ? '对齐肘，保持手腕' : '对齐膝，保持脚踝') : '对齐目标')+'</button></div></section>':'');
  $('edit-blue').onclick = () => chooseRole('blue');
  $('edit-red').onclick = () => chooseRole('red');
  $('joint').onchange = event => { jointId = event.target.value; renderInspector(); };
  const writePose = updated => {
    const mode = $('hold-pose').checked ? 'hold' : 'linear';
    commit(p => upsertPose(p, role, frame, updated, mode));
  };
  const bindHandControl = (field,side,input,low,high) => {
    const edit = () => ({ ...pose, [field]:{ L:0, R:0, ...pose[field], [side]:clip(Number(input.value)||0,low,high) } });
    input.oninput = () => { pendingPose = { role, pose:edit() }; };
    input.onchange = () => writePose(edit());
  };
  if(rollSide) bindHandControl('forearmRoll',rollSide,$('forearm-roll'),-80,80);
  const positionEdited = () => {
    const next = structuredClone(pose);
    next.position = pose.position.map((value, i) => clip(Number($('pos-'+i).value) || 0, -30, 30));
    next.yaw = clip(Number($('yaw').value) || 0, -360, 360);
    writePose(next);
  };
  for (const id of ['pos-0','pos-1','pos-2','yaw']) $(id).onchange = positionEdited;
  for (let i=0;i<3;i++) {
    const slider = $('angle-'+i);
    const number = $('number-angle-'+i);
    const edited = value => {
      const current = structuredClone(pose);
      const next = [...angles];
      next[i] = Number(value) || 0;
      current.joints[joint.id] = clampJoint(joint.id, next);
      return current;
    };
    slider.oninput = () => {
      number.value = slider.value;
      pendingPose = { role, pose: edited(slider.value) };
    };
    slider.onchange = () => writePose(edited(slider.value));
    number.onchange = () => writePose(edited(number.value));
  }
  $('hold-pose').onchange = () => writePose(pose);
  $('set-key').onclick = () => { writePose(pose); toast(roleNames[role]+' '+frameCode(frame)+' 姿势已写入'); };
  $('delete-key').onclick = () => commit(p => deletePose(p, role, frame), '姿势关键帧已删除');
  for (const side of ['L','R']) {
    $('pin-'+side).onclick = () => {
      const updated = structuredClone(pose);
      updated.pins ??= {};
      const id = 'foot'+side;
      if (updated.pins[id]) delete updated.pins[id];
      else {
        const point = rig?.apply(pose).point(id);
        if (!point) return;
        updated.pins[id] = point.toArray();
      }
      writePose(updated);
    };
    for (const [field] of handControls) {
      bindHandControl(field,side,$(field+'-'+side),0,1);
    }
  }
  if (targetPoint) {
    $('solve-target').onclick = () => {
      const target = targetPoint.clone().fromArray([0,1,2].map(i=>clip(Number($('reach-'+i).value)||0,-30,30)));
      const updated = structuredClone(pose);
      rig.apply(pose);
      if (bend) {
        const pin = updated.pins?.[bend.end];
        const solution = rig.alignBend(bend.end, target, pin);
        if (!solution || solution.distance > (pin ? .003 : .02)) {
          toast('当前关节范围无法在保持末端的同时到达该方向');
          return;
        }
        Object.assign(updated.joints, solution.joints);
        writePose(updated);
        const error = solution.center.distanceTo(target);
        toast(error > .02 ? '已写入可达到的关节位置，距目标 '+round(error)+' m' : '关节对齐已写入当前帧');
        return;
      }
      const solution = rig.reach(joint.id,target);
      if (!solution) { toast('末端目标无法求解'); return; }
      Object.assign(updated.joints,solution.joints);
      if (updated.pins?.[joint.id]) updated.pins[joint.id] = target.toArray();
      writePose(updated);
      toast(solution.distance>.025 ? '末端剩余距离 '+round(solution.distance)+' m' : '末端目标已写入当前帧');
    };
  }
}

function renderCamera() {
  const camera = sampleCamera(project, frame, cameraId);
  const cameraName = project.cameras.find(item => item.id === cameraId);
  const currentKey = cameraName?.keys?.find(key => key.frame === frame);
  ui.innerHTML = '<section><h3>编辑成片机位</h3><select id="camera-select" aria-label="选择成片机位" class="inline-select">'
    +project.cameras.map(item=>'<option value="'+esc(item.id)+'" '+(item.id===camera.id?'selected':'')+'>'+esc(item.name)+'</option>').join('')
    +'</select><div class="action-row"><button id="new-camera">新建机位</button><button id="preview-camera" class="'+(cameraOverride?'active':'')+'">'+(cameraOverride?'恢复切镜':'预览此机位')+'</button></div></section>'
    +'<section><h3>位置与取景</h3><div class="fields">'+camera.position.map((v,i)=>numberField('位置 '+ 'XYZ'[i],'cam-pos-'+i,v)).join('')+'</div>'
    +'<div class="fields">'+camera.target.map((v,i)=>numberField('目标 '+ 'XYZ'[i],'cam-tgt-'+i,v)).join('')+'</div>'
    +'<div class="fields">'+numberField('视角°','cam-fov',camera.fov,.1,12,100)+'</div>'
    +'<label class="check-label"><input id="hold-camera" type="checkbox" '+(currentKey?.mode==='hold'?'checked':'')+'>保持到下个机位关键帧</label>'
    +'<div class="action-row"><button id="write-camera" class="primary">写入机位</button><button id="copy-orbit">取自由视角</button>'
    +'<button id="remove-camera-key" '+(!currentKey?'disabled':'')+'>删除机位键</button></div></section>'
    +'<section><h3>'+frameCode(frame)+' · 切镜</h3><div class="action-row"><button id="set-cut">在此切入</button>'
    +'<button id="remove-cut" '+(frame===1||!project.cameraCuts.some(c=>c.frame===frame)?'disabled':'')+'>移除切点</button></div></section>';
  $('camera-select').onchange = event => {
    cameraId = event.target.value;
    if (cameraOverride) cameraOverride = cameraId;
    renderInspector();
  };
  $('new-camera').onclick = () => {
    cameraId = newId('camera');
    const proposedName = '机位 '+(project.cameras.length+1);
    commit(p => upsertCamera(p, { ...camera, id: cameraId, name: proposedName }));
  };
  $('preview-camera').onclick = () => {
    cameraOverride = cameraOverride ? undefined : cameraId;
    switchView('shot');
    renderInspector();
  };
  const writeCamera = value => {
    const mode = $('hold-camera').checked ? 'hold' : 'linear';
    commit(p => upsertCameraKey(p, cameraId, frame, { ...camera, ...value }, mode), '机位关键帧已写入');
  };
  $('write-camera').onclick = () => writeCamera({
    position: camera.position.map((_,i)=>clip(Number($('cam-pos-'+i).value)||0,-70,70)),
    target: camera.target.map((_,i)=>clip(Number($('cam-tgt-'+i).value)||0,-70,70)),
    fov: clip(Number($('cam-fov').value)||camera.fov,12,100),
  });
  $('copy-orbit').onclick = () => {
    if (!stage) return;
    writeCamera(stage.orbitCamera());
  };
  $('remove-camera-key').onclick = () => commit(p => deleteCameraKey(p, cameraId, frame), '机位关键帧已删除');
  $('set-cut').onclick = () => {
    cameraOverride = undefined;
    switchView('shot');
    commit(p => upsertCameraCut(p, frame, cameraId), frameCode(frame)+' 切点已写入');
  };
  $('remove-cut').onclick = () => commit(p => deleteCameraCut(p, frame), '切点已移除');
}

function renderStageProps() {
  const prop = project.props.find(item => item.id === propId) ?? project.props[0];
  propId = prop?.id;
  ui.innerHTML = '<section><h3>场景</h3><p>灰墙与平地</p></section><section><h3>家具占位</h3>'
    +'<div class="action-row"><button id="add-box">添加方块</button><button id="add-cylinder">添加圆柱</button></div>'
    +(prop ? '<div class="stack" style="margin-top:8px"><select id="prop-select" aria-label="选择占位几何">'
    +project.props.map((item,index)=>'<option value="'+esc(item.id)+'" '+(item.id===prop.id?'selected':'')+'>'
    +(item.attachment?'手持道具':item.type==='box'?'方块':'圆柱')+' '+(index+1)+'</option>').join('')
    +'</select><div class="fields">'+prop.position.map((v,i)=>numberField((prop.attachment?'相对位置 ':'位置 ')+ 'XYZ'[i], 'prop-pos-'+i,v)).join('')+'</div>'
    +'<div class="fields">'+prop.size.map((v,i)=>numberField('尺寸 '+ 'XYZ'[i], 'prop-size-'+i,v,.005,.001,15)).join('')+'</div>'
    +'<button id="remove-prop">移除选中的占位物</button></div>' : '')+'</section>';
  const add = type => {
    propId = newId(type);
    const index = project.props.length;
    commit(p => p.props.push({ id: propId, type, position: [-1.4+(index%4)*.7,.35,-1.25-Math.floor(index/4)*.7], size: [.62,.7,.62] }));
  };
  $('add-box').onclick = () => add('box');
  $('add-cylinder').onclick = () => add('cylinder');
  if (!prop) return;
  $('prop-select').onchange = event => { propId = event.target.value; renderInspector(); };
  const transform = () => {
    commit(p => {
      const current = p.props.find(item => item.id === propId);
      current.position = current.position.map((v,i)=>clip(Number($('prop-pos-'+i).value)||0,-30,30));
      current.size = current.size.map((v,i)=>clip(Number($('prop-size-'+i).value)||v,.001,15));
    });
  };
  for (let i=0;i<3;i++) {
    $('prop-pos-'+i).onchange = transform;
    $('prop-size-'+i).onchange = transform;
  }
  $('remove-prop').onclick = () => commit(p => { p.props = p.props.filter(item => item.id !== propId); });
}

function probeContacts(time) {
  return activeContacts(project,time).map(event => ({
    a: {actor:event.a.role,joint:event.a.joint}, b: {actor:event.b.role,joint:event.b.joint},
    mode: event.kind, tolerance: event.threshold, minimum: event.threshold,
  }));
}

function applyActors(time, applyPending = false) {
  if (!assetsReady) return;
  for (const actor of roles) {
    const pose = applyPending && pendingPose?.role === actor ? pendingPose.pose : samplePose(project, actor, time);
    stage.actorByRole[actor].apply(pose);
  }
}

function collectIssues(time) {
  return probeScene(roles.map(actor => stage.actorByRole[actor]), {contacts:probeContacts(time), floorY:0});
}

const contactJoints = ['handL','handR','forearmL','forearmR','upperArmL','upperArmR','shinL','shinR','footL','footR','head','chest','pelvis'];
const jointOptions = defaultId => contactJoints.map(id => (
  '<option value="'+id+'" '+(id===defaultId?'selected':'')+'>'+esc(jointTitle(id))+'</option>'
)).join('');

function alignmentList(entries, initialText, emptyText, limit = 25) {
  const content = entries == null ? '<p>'+initialText+'</p>' : entries.length ? entries.slice(0,limit).map(entry => {
    const range = entry.first && entry.last !== entry.first ? '–'+frameCode(entry.last) : '';
    return '<button data-alignment-frame="'+entry.frame+'" data-actor="'+entry.actor+'" data-joint="'+entry.joint
      +'" data-alignment-kind="'+(entry.kind ?? 'trajectory')+'">'+frameCode(entry.displayFrame ?? entry.first ?? entry.frame)+range
      +' · '+esc(entry.message)+'</button>';
  }).join('') : '<p>'+emptyText+'</p>';
  return '<div class="check-list">'+content+'</div>';
}

function bendMessage(actor, chain, flex) {
  return roleNames[actor]+chain.label+' · 反向屈曲 '+Math.abs(flex).toFixed(1)+'°';
}

function jointDirectionMessage(actor, issue) {
  const values = [];
  if (issue.plane != null) values.push('弯曲平面偏离 '+Math.round(issue.plane)+'°');
  if (issue.toe != null) {
    const basis = issue.toeBasis === 'face' ? '膝前侧与脚尖差 ' : '膝弯向与脚尖差 ';
    values.push(basis+Math.round(issue.toe)+'°');
  }
  return roleNames[actor]+issue.chain.label+' · '+values.join(' · ');
}

function selectedDirectionText(rig, joint) {
  if (joint === 'chest' || joint === 'pelvis') {
    const body = readTorsoAlignment(rig);
    if (!body) return '';
    const format = (angle, positive, negative) => (angle >= 0 ? positive : negative)+Math.round(Math.abs(angle))+'°';
    return [
      '躯干倾角 '+Math.round(body.tilt)+'°',
      format(body.forward, '前倾 ', '后倾 '),
      format(body.side, '左倾 ', '右倾 '),
      '胸廓相对骨盆'+format(body.twist, '左转 ', '右转 '),
    ].join(' · ');
  }
  const chain = LIMB_ALIGNMENT_CHAINS.find(item => item.middle === joint);
  const direction = chain && readJointDirection(rig,chain);
  if (!direction) return '';
  const text = ['伸展 '+Math.round(direction.extension*100)+'%', '屈曲 '+Math.round(direction.bend)+'°'];
  if (direction.planeAngle == null) text.push('接近伸直');
  else text.push('偏离弯曲平面 '+Math.round(direction.planeAngle)+'°');
  if (direction.toeAngle != null) {
    const basis = direction.toeBasis === 'face' ? '膝前侧与脚尖差 ' : '膝弯向与脚尖差 ';
    text.push(basis+Math.round(direction.toeAngle)+'°');
  }
  return text.join(' · ');
}

function sourceMotionEntries() {
  const source = project.reference;
  const entries = (source.motionKeys ?? []).flatMap(key => {
    const target = 1+Math.round((key.frame-source.inFrame)*project.fps/source.fps);
    if (target < 1 || target > project.frameCount) return [];
    const label = key.label ? ' · '+key.label : '';
    return [{
      frame:target, displayFrame:key.frame, actor:key.actor, joint:key.joint, kind:'reference',
      sourceFrame:key.frame, extension:key.extension, label:key.label,
      message:roleNames[key.actor]+jointTitle(key.joint)+' · '+Math.round(key.extension*100)+'%'+label,
    }];
  }).sort((a,b) => a.frame-b.frame);
  for (let i=1;i<entries.length;i++) {
    const delta = entries[i].sourceFrame-entries[i-1].sourceFrame;
    if (delta > 0 && delta <= 12) entries[i].message += ' · 相隔 '+delta+' 帧';
  }
  return entries;
}

const referenceCheckCamera = new PerspectiveCamera(35,referenceVectorSize.width/referenceVectorSize.height,.035,90);
// Measure both projected limbs in the checker’s existing 322-pixel-high space.
const referenceCheckScale = DEFAULT_REFERENCE_VECTOR_SIZE.height / referenceVectorSize.height;
const referenceCheckHalfWidth = referenceVectorSize.width * referenceCheckScale / 2;
const referenceCheckHalfHeight = DEFAULT_REFERENCE_VECTOR_SIZE.height / 2;

function referenceDirectionEntries(at, states, wrists) {
  const source = referenceVectorFrame(at);
  if (!source) return [];
  const view = sampleCamera(project, at);
  referenceCheckCamera.position.fromArray(view.position);
  referenceCheckCamera.lookAt(...view.target);
  referenceCheckCamera.fov = view.fov;
  referenceCheckCamera.updateProjectionMatrix();
  referenceCheckCamera.updateMatrixWorld(true);
  const projectPoint = point => {
    const p = point.clone().project(referenceCheckCamera);
    return p.z >= -1 && p.z <= 1 && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1
      ? [referenceCheckHalfWidth * (1 + p.x), referenceCheckHalfHeight * (1 - p.y)] : null;
  };
  return roles.flatMap(actor => {
    const raw = source[actor] ?? {};
    const nodes = referenceCheckScale === 1 ? raw : Object.fromEntries(Object.entries(raw).map(([id,[x,y]]) => [
      id,[x*referenceCheckScale,y*referenceCheckScale],
    ]));
    const arms = referenceArmDirections(states[actor], wrists[actor], nodes, projectPoint);
    const messages = {
      'elbow-turn': '成片投影与原片肘折向相反',
      'forearm-direction': '与原片前臂夹角',
      'hand-direction': '与原片手指朝向夹角',
    };
    const entries = arms.map(({ joint, type, difference, expectedUp, score }) => ({
      actor, joint, kind:'reference-direction', score,
      message:roleNames[actor] + jointTitle(joint) + ' · ' +
        (type === 'forearm-slope' ? '原片前臂斜向' + (expectedUp ? '上' : '下') + '，当前走向偏离' : messages[type]) +
        (difference == null ? '' : ' ' + Math.round(difference) + '°'),
    }));
    for (const { chain, expectedUp, current, score } of referenceBendDirections(states[actor], nodes, projectPoint)) {
      if (arms.some(issue => issue.joint === chain.middle)) continue;
      entries.push({
        actor, joint:chain.middle, kind:'reference-direction', score,
        message:roleNames[actor] + chain.label + ' · 原片末端向' + (expectedUp ? '上' : '下') +
          ' · 当前' + (Math.abs(current) <= 4 ? '接近平伸' : '向' + (current < 0 ? '上' : '下')),
      });
    }
    return entries;
  });
}

function wristMessage(wrist) {
  return '折角 '+Math.round(wrist.bend)+'° · 相对前臂转量 '+Math.round(Math.abs(wrist.twist))+'°';
}

const recoverySpansAt = time => project.recoveries.filter(span=>span.start<=time && time<=span.next);
const recoveryLabel = span => roleNames[span.role]+(span.side==='L'?'左臂':'右臂');

function recoveryEntries(time, history) {
  return recoverySpansAt(time).flatMap(span=>{
    const state = readArmRecovery(stage.actorByRole[span.role],span.side);
    if (!state) return [];
    const previous = history?.get(span.id);
    const movement = previous ? { ...previous, delta:time-previous.time } : null;
    history?.set(span.id,{ time,state,older:previous?.state });
    return armRecoveryIssues(state,time<=span.end,movement,project.fps).map(issue=>({
      id:span.id+'|'+issue.id, actor:span.role, joint:'forearm'+span.side, kind:'recovery',
      frame:time, score:issue.score, message:recoveryLabel(span)+' · '+issue.message,
    }));
  });
}

function renderChecks() {
  const sourceKeys = sourceMotionEntries();
  const currentEvents = activeContacts(project,frame);
  const eventList = currentEvents.map(event => (
    '<div class="action-row"><span>'+esc(roleNames[event.a.role]+' '+jointTitle(event.a.joint)+' · '
      +roleNames[event.b.role]+' '+jointTitle(event.b.joint)+' · '+contactsLabel[event.kind])+'</span><button data-remove-event="'
      +esc(event.id)+'">删除</button></div>'
  )).join('');
  ui.innerHTML = '<section><h3>动作检查</h3><div id="current-issues"></div>'
    +'<div id="scan-controls" class="action-row"><button id="scan" '+(!assetsReady||scanning?'disabled':'')+'>扫描全段</button><button id="precise" '+(!assetsReady||scanning?'disabled':'')+'>精检本帧</button></div><div id="precision-results"></div></section>'
    +'<section id="alignment-results">'
    +(sourceKeys.length ? '<h3>原片复核帧</h3>'+alignmentList(sourceKeys, '', '', Infinity) : '')
    +'<div class="action-row"><button id="export-motion-keys" '+(!assetsReady||scanning?'disabled':'')+'>导出节点与节拍</button></div>'
    +'<h3>舒展关键帧候选</h3>'
    +alignmentList(alignmentResults?.filter(entry => entry.kind === 'extension').sort((a,b) => a.frame-b.frame),
      '扫描全段可找到当前动画肢体接近伸展峰值的帧。', '未找到有明显运动的舒展峰值。', Infinity)
    +'<h3>肘膝反屈</h3><div id="current-bends"></div>'
    +alignmentList(alignmentResults?.filter(entry => entry.kind === 'reverse'), '扫描全段可定位反向屈曲。', '全段未标记反向屈曲。')
    +'<h3>原片方向对照</h3><div id="current-reference-directions"></div>'
    +alignmentList(alignmentResults?.filter(entry => entry.kind === 'reference-direction'), '扫描全段，在原片有标注的帧对比同侧肩、肘、腕与指尖。', '原片已标注的帧未报方向偏差。', Infinity)
    +'<h3>弯曲平面与膝脚方向</h3><div id="current-joint-directions"></div>'
    +alignmentList(alignmentResults?.filter(entry => entry.kind === 'direction'), '扫描全段可定位弯曲平面和膝脚方向偏差。', '全段未标记方向偏差。')
    +'<h3>腕部朝向</h3><div id="current-wrists"></div>'
    +alignmentList(alignmentResults?.filter(entry => entry.kind === 'wrist'), '扫描全段可定位腕部折角和相对旋转。', '全段未标记腕部角度异常。')
    +'<h3>收势与下一动作</h3><div id="current-recovery"></div>'
    +'<p>标记低拳归位的帧段及下一关键姿势。从当前帧开始检查，包含画外和子帧。</p>'
    +'<div class="fields"><label>收势手臂<select id="recovery-arm">'
    +roles.flatMap(actor=>['L','R'].map(side=>'<option value="'+actor+side+'" '+(actor===role&&side===jointId.at(-1)?'selected':'')+'>'+recoveryLabel({role:actor,side})+'</option>')).join('')
    +'</select></label>'+numberField('归位末帧','recovery-end',frame,1,frame,project.frameCount)
    +numberField('下个关键姿势','recovery-next',Math.min(frame+6,project.frameCount),1,frame,project.frameCount)+'</div>'
    +'<div class="action-row"><button id="add-recovery">从本帧标记低拳归位</button></div>'
    +project.recoveries.map(span=>'<div class="action-row"><button data-alignment-frame="'+span.start+'" data-actor="'+span.role
      +'" data-joint="forearm'+span.side+'" data-alignment-kind="recovery">'+recoveryLabel(span)+' · '+frameCode(span.start)+'–'+frameCode(span.end)
      +' → '+frameCode(span.next)+'</button><button data-remove-recovery="'+esc(span.id)+'" aria-label="删除收势段">删除</button></div>').join('')
    +(project.recoveries.length ? alignmentList(alignmentResults?.filter(entry => entry.kind === 'recovery'),
      '扫描全段可定位收势手臂或过渡的偏差。', '已标注的收势段未报偏差。') : '')
    +'<h3>肘膝轨迹</h3>'
    +alignmentList(alignmentResults?.filter(entry => !entry.kind), '扫描全段可定位偏移和弯曲平面突变。', '全段未标记肘膝轨迹异常。')
    +'</section>'
    +(scanResults.length ? '<section><h3>其他扫描结果</h3><div id="scan-results" class="check-list"></div></section>' : '')
    +'<section><h3>'+frameCode(frame)+' · 双人交接</h3><div class="fields">'
    +'<label>蓝方部位<select id="event-blue">'+jointOptions('forearmR')+'</select></label>'
    +'<label>红方部位<select id="event-red">'+jointOptions('forearmL')+'</select></label>'
    +'<label>结果<select id="event-kind"><option value="touch">接触</option><option value="avoid">留空</option></select></label></div>'
    +'<div class="fields">'+numberField('阈值 m','event-gap',.05,.01,0,1)
    +numberField('结束帧','event-end',frame,1,frame,project.frameCount)+'</div>'
    +'<div class="action-row"><button id="add-event">标记交接</button></div>'+eventList+'</section>';
  $('add-event').onclick = () => {
    const kind = $('event-kind').value;
    const event = {
      id:newId('event'), start:frame, end:clip(Math.round(Number($('event-end').value))||frame,frame,project.frameCount),
      kind, name:contactsLabel[kind],
      threshold:clip(Number($('event-gap').value)||0,0,1),
      a:{role:'blue',joint:$('event-blue').value},
      b:{role:'red',joint:$('event-red').value},
    };
    commit(p => upsertContact(p,event), frameCode(frame)+' 交接标记已写入');
  };
  for (const button of ui.querySelectorAll('[data-remove-event]')) {
    button.onclick = () => commit(p => deleteContact(p,button.dataset.removeEvent));
  }
  $('add-recovery').onclick = () => {
    const arm = $('recovery-arm').value;
    const end = clip(Math.round(Number($('recovery-end').value))||frame,frame,project.frameCount);
    const next = clip(Math.round(Number($('recovery-next').value))||end,end,project.frameCount);
    commit(p => upsertRecovery(p,{role:arm.slice(0,-1),side:arm.at(-1),start:frame,end,next}),frameCode(frame)+' 收势标记已写入');
  };
  for (const button of ui.querySelectorAll('[data-remove-recovery]')) {
    button.onclick = () => commit(p=>deleteRecovery(p,button.dataset.removeRecovery));
  }
  $('scan').onclick = scanAll;
  $('precise').onclick = preciseCheck;
  $('export-motion-keys').onclick = exportMotionReview;
  $('alignment-results').onclick = event => {
    const item = event.target.closest('[data-alignment-frame]');
    if (!item) return;
    setPlaying(false);
    setFrame(Number(item.dataset.alignmentFrame));
    const kind = item.dataset.alignmentKind;
    if (kind === 'recovery') {
      switchView('front');
      setVectorView(true);
      setJointGuides(true);
    } else if (kind === 'reference-direction') {
      switchView('shot');
      setVectorView(true);
    } else if (kind === 'reference' || kind === 'extension') {
      setVectorView(true);
    } else {
      if (kind !== 'wrist') setJointGuides(true);
      if (kind !== 'trajectory') setSurfaceGuide(true);
    }
    chooseRole(item.dataset.actor, item.dataset.joint);
  };
  refreshCheckDetails();
}

function exportMotionReview() {
  if (!assetsReady || scanning || recording) return;
  setPlaying(false);
  const detected = (alignmentResults ?? []).filter(entry => entry.kind === 'extension');
  const combined = [...sourceMotionEntries(), ...detected];
  if (!combined.some(entry => entry.frame === frame)) combined.push({ frame, kind:'selected' });
  const grouped = new Map();
  for (const entry of combined) {
    if (!grouped.has(entry.frame)) grouped.set(entry.frame,[]);
    const { frame:_, displayFrame, score, message, ...key } = entry;
    grouped.get(entry.frame).push(key);
  }
  const keys = [];
  let previous;
  try {
    for (const at of [...grouped.keys()].sort((a,b) => a-b)) {
      applyActors(at);
      const camera = sampleCamera(project,at);
      const delta = previous ? at-previous.frame : null;
      keys.push({
        frame:at,
        seconds:(at-1)/project.fps,
        framesFromPrevious:delta,
        secondsFromPrevious:delta == null ? null : delta/project.fps,
        cameraId:camera.id,
        cameraView:{ position:camera.position, target:camera.target, fov:camera.fov },
        cutsFromPrevious:previous ? project.cameraCuts.filter(cut => cut.frame > previous.frame && cut.frame <= at) : [],
        cameraChanged:previous ? previous.cameraId !== camera.id : false,
        reasons:grouped.get(at),
        actors:Object.fromEntries(roles.map(actor => [actor,poseVectorSnapshot(stage.actorByRole[actor])])),
      });
      previous = keys.at(-1);
    }
  } finally {
    applyActors(frame,true);
  }
  const motion = {
    version:1, title:project.title, fps:project.fps, reference:project.reference.name,
    axes:reviewAxes, cameraCuts:project.cameraCuts, keys,
  };
  download(new Blob([JSON.stringify(motion,null,2)],{type:'application/json'}), 'motion-keyframes.json');
  toast('已导出 '+keys.length+' 帧的节点与节拍');
}

function updateDirectionButtons(id, entries, emptyLabel) {
  const list = $(id);
  if (!list) return;
  const elements = entries.map(({ actor, joint, kind, message }) => {
    const selector = 'button[data-actor="'+actor+'"][data-joint="'+joint+'"][data-alignment-kind="'+kind+'"]';
    const button = list.querySelector(selector) ?? document.createElement('button');
    button.type = 'button';
    button.className = 'status warn';
    Object.assign(button.dataset, { alignmentFrame:frame, actor, joint, alignmentKind:kind });
    if (button.textContent !== message) button.textContent = message;
    return button;
  });
  if (!elements.length) {
    const empty = list.querySelector('p') ?? document.createElement('p');
    empty.className = 'status';
    if (empty.textContent !== emptyLabel) empty.textContent = emptyLabel;
    elements.push(empty);
  }
  if (list.children.length !== elements.length || elements.some((child,i) => child !== list.children[i])) {
    list.replaceChildren(...elements);
  }
}

function refreshCheckDetails() {
  const spot = $('current-issues');
  if (spot) {
    const issues = lastIssues.slice(0,5);
    spot.innerHTML = issues.length ? issues.map(issue=>'<p class="status warn">'+esc(issue.message)+'</p>').join('')
      : '<p class="status">'+(assetsReady?'本帧粗检无警告':'正在加载角色')+'</p>';
  }
  if ($('current-bends') && assetsReady) {
    const states = Object.fromEntries(roles.map(actor => [actor,readAlignmentState(stage.actorByRole[actor])]));
    const wristStates = Object.fromEntries(roles.map(actor => [actor,readWristStates(stage.actorByRole[actor])]));
    const bends = roles.flatMap(actor => reverseBends(states[actor]).map(({ chain, flex }) => ({
      actor, joint:chain.middle, kind:'reverse', message:bendMessage(actor, chain, flex),
    })));
    updateDirectionButtons('current-bends', bends, '本帧未标记反向屈曲');
    const directions = roles.flatMap(actor => directionIssues(states[actor]).map(issue => ({
      actor, joint:issue.chain.middle, kind:'direction', message:jointDirectionMessage(actor, issue),
    })));
    const compared = referenceDirectionEntries(frame, states, wristStates);
    updateDirectionButtons('current-reference-directions', compared, referenceVectorFrame() ? '本帧已标注部位未报方向偏差' : '本帧没有原片方向标注');
    updateDirectionButtons('current-joint-directions', directions, '本帧未标记方向偏差');
    const wrists = roles.flatMap(actor => wristWarnings(stage.actorByRole[actor], wristStates[actor]).map(wrist => ({
      actor, joint:wrist.joint, kind:'wrist', message:roleNames[actor]+jointTitle(wrist.joint)+' · '+wristMessage(wrist),
    })));
    updateDirectionButtons('current-wrists', wrists, '本帧未标记腕部角度异常');
    const recoveries = new Map();
    for (const item of recoveryEntries(frame)) {
      const key = item.actor+'|'+item.joint;
      const entry = recoveries.get(key);
      if (entry) entry.message += ' · '+item.message.split(' · ').slice(1).join(' · ');
      else recoveries.set(key,item);
    }
    updateDirectionButtons('current-recovery',[...recoveries.values()],recoverySpansAt(frame).length?'本帧收势检查未报偏差':'本帧没有收势标记');
  }
  const exact = $('precision-results');
  if (exact) {
    exact.innerHTML = precisionResults ? precisionResults.length
      ? precisionResults.slice(0,7).map(issue=>'<p class="status warn">'+esc(issue.message)+'</p>').join('')
      : '<p class="status">本帧及相邻子帧精检无警告</p>' : '';
  }
  const results = $('scan-results');
  if (results) {
    results.innerHTML = scanResults.slice(0,25).map(entry => (
      '<button data-issue-frame="'+entry.frame+'" title="'+esc(entry.message)+'">'+frameCode(entry.frame)+' · '+esc(entry.message)+'</button>'
    )).join('');
    for (const button of results.querySelectorAll('[data-issue-frame]')) {
      button.onclick = () => { setPlaying(false); setFrame(Number(button.dataset.issueFrame)); };
    }
  }
}

function preciseCheck() {
  if (!assetsReady || scanning || recording) return;
  setPlaying(false);
  pendingPose = undefined;
  const results = new Map();
  const window = [.0,-.25,.25,-.5,.5].map(offset=>frame+offset)
    .filter(time=>time>=1&&time<=project.frameCount);
  try {
    for (const time of window) {
      const events = activeContacts(project,time);
      applyActors(time);
      for (const issue of inspectMeshes(roles.map(actor=>stage.actorByRole[actor]),events)) {
        const prefix = time === frame ? '本帧' : 'F'+round(time);
        const key = issue.type+'|'+issue.actors+'|'+issue.parts+'|'+issue.eventId;
        if (!results.has(key)) results.set(key,{...issue,message:prefix+' · '+issue.message});
      }
      for (const issue of recoveryEntries(time)) {
        const key = 'recovery|'+issue.id;
        if (!results.has(key)) results.set(key,{...issue,message:frameCode(time)+' · '+issue.message});
      }
    }
    precisionResults = [...results.values()];
  } catch (error) {
    precisionResults = [{message:'网格检查未完成 · '+error.message}];
  }
  applyActors(frame);
  refreshCheckDetails();
}

function poseMotionState() {
  return roles.map(actor => {
    const rig = stage.actorByRole[actor];
    const nodes = JOINTS.map(joint => [joint, rig.nodes?.get(joint.id)]).filter(([,node]) => node);
    const alignment = readAlignmentState(rig);
    const wristStates = readWristStates(rig);
    return {
      actor,
      local: Object.fromEntries(nodes.map(([joint,node]) => [joint.id,node.quaternion.clone()])),
      endpoints: Object.fromEntries(['handL','handR','footL','footR'].map(id => [id,rig.point(id)])),
      alignment,
      extensions: collectExtensions(rig,alignment),
      wristStates,
      wrists: wristWarnings(rig,wristStates),
    };
  });
}

function motionIssues(current, previous) {
  if (!previous) return [];
  const output = [];
  for (const [index, actor] of current.entries()) {
    const last = previous[index];
    const heading = roleNames[actor.actor];
    for (const [id, rotation] of Object.entries(actor.local)) {
      if (last.local[id] && rotation.angleTo(last.local[id]) > 65 * Math.PI / 180) {
        output.push({message: heading+jointTitle(id)+'局部角度突变'});
      }
    }
    for (const [id, point] of Object.entries(actor.endpoints)) {
      if (point && last.endpoints[id] && point.distanceTo(last.endpoints[id]) > .23) {
        output.push({message: heading+jointTitle(id)+'单帧位移偏大'});
      }
    }
  }
  return output;
}

async function scanAll() {
  if (!assetsReady || scanning || recording) return;
  setPlaying(false);
  pendingPose = undefined;
  scanning = true;
  scanResults = [];
  alignmentResults = null;
  const count = project.frameCount;
  const scanKey = ++scanGeneration;
  const candidates = new Map();
  const subframeStarts = new Set();
  for (const contact of project.contacts) {
    for (let n=Math.max(1,contact.start-1);n<=Math.min(count-1,contact.end);n++) subframeStarts.add(n);
  }
  let previousMotion, earlierMotion;
  const alignment = [];
  const limbHistory = Object.fromEntries(roles.map(actor => [actor,[]]));
  const directionSpans = new Map();
  const recoveryHistory = new Map();
  const recoveryWarnings = new Map();
  const checkRecovery = time => {
    const spans = recoverySpansAt(time);
    if (!spans.length) return;
    const entries = recoveryEntries(time,recoveryHistory);
    for (const overlap of inspectMeshes(roles.map(actor=>stage.actorByRole[actor]))) {
      for (const span of spans) {
        const joint = 'forearm'+span.side;
        if (overlap.actors.includes(span.role) && overlap.parts.some(part=>part===joint || part==='hand'+span.side)) {
          entries.push({
            id:span.id+'|mesh|'+overlap.parts.join('|'), actor:span.role, joint, kind:'recovery',
            frame:time, score:3, message:overlap.message,
          });
        }
      }
    }
    for (const issue of entries) {
      const previous = recoveryWarnings.get(issue.id);
      const entry = previous?.last===time-.25 ? previous : { ...issue, first:time };
      entry.last = time;
      if (issue.score>entry.score) Object.assign(entry,issue);
      if (entry!==previous) {
        recoveryWarnings.set(issue.id,entry);
        alignment.push(entry);
      }
    }
  };
  const addDirection = (n, actor, joint, kind, score, message) => {
    const key = actor+'|'+joint+'|'+kind;
    const previous = directionSpans.get(key);
    const entry = previous?.last === n-1 ? previous : { first:n, last:n, frame:n, kind, score:0, actor, joint };
    entry.last = n;
    if (score > entry.score) Object.assign(entry, { score, frame:n, message });
    if (entry !== previous) {
      directionSpans.set(key, entry);
      alignment.push(entry);
    }
  };
  const add = (n, issue, subframe) => {
    const message = (subframe ? '帧间 · ' : '') + issue.message;
    candidates.set(n+'|'+message,{frame:n,message});
  };
  renderInspector();
  for (let n=1;n<=count;n++) {
    if (scanKey !== scanGeneration) return;
    applyActors(n);
    checkRecovery(n);
    const motion = poseMotionState();
    for (const snapshot of motion) {
      limbHistory[snapshot.actor].push(snapshot.extensions);
      for (const issue of directionIssues(snapshot.alignment)) {
        addDirection(n, snapshot.actor, issue.chain.middle, 'direction', issue.score, jointDirectionMessage(snapshot.actor, issue));
      }
      for (const { chain, flex } of reverseBends(snapshot.alignment)) {
        addDirection(n, snapshot.actor, chain.middle, 'reverse', -flex, bendMessage(snapshot.actor, chain, flex));
      }
      for (const wrist of snapshot.wrists) {
        const description = roleNames[snapshot.actor]+jointTitle(wrist.joint)+' · '+wristMessage(wrist);
        addDirection(n, snapshot.actor, wrist.joint, 'wrist', wrist.score, description);
      }
    }
    const states = Object.fromEntries(motion.map(snapshot => [snapshot.actor, snapshot.alignment]));
    const wrists = Object.fromEntries(motion.map(snapshot => [snapshot.actor, snapshot.wristStates]));
    for (const entry of referenceDirectionEntries(n, states, wrists)) {
      addDirection(n, entry.actor, entry.joint, entry.kind, entry.score, entry.message);
    }
    for (const issue of collectIssues(n)) add(n,issue,false);
    for (const issue of motionIssues(motion,previousMotion)) add(n,issue,false);
    if (earlierMotion && previousMotion) {
      for (const [i, snapshot] of motion.entries()) {
        for (const issue of alignmentChanges(earlierMotion[i].alignment, previousMotion[i].alignment, snapshot.alignment, project.fps)) {
          const deviation = issue.centimeters.toFixed(1)+' cm';
          const plane = issue.planeAngle === null ? '' : ' · 弯曲平面 '+Math.round(issue.planeAngle)+'°';
          alignment.push({ frame:n-1, actor:snapshot.actor, joint:issue.chain.middle, score:issue.score,
            message:roleNames[snapshot.actor]+issue.chain.label+' · 帧间偏移 '+deviation+plane });
        }
      }
    }
    earlierMotion = previousMotion;
    previousMotion = motion;
    const checkContacts = subframeStarts.has(n);
    const checkRecoveryPath = recoverySpansAt(n).some(span=>span.next>n);
    if (checkContacts || checkRecoveryPath) {
      for (const offset of [.25,.5,.75]) {
        applyActors(n+offset);
        if (checkRecoveryPath) checkRecovery(n+offset);
        if (checkContacts) {
          for (const issue of collectIssues(n+offset)) {
            if (issue.type !== 'contact-gap') add(n,issue,true);
          }
        }
      }
    }
    if (n%12 === 0) {
      if ($('scan')) $('scan').textContent = '检查 '+n+' / '+count;
      await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  const cuts = project.cameraCuts.map(cut => cut.frame);
  for (const actor of roles) {
    for (const peak of extendedKeyframes(limbHistory[actor], project.fps, cuts)) {
      alignment.push({
        frame:peak.frame, actor, joint:peak.chain.middle, kind:'extension', score:peak.score, extension:peak.extension,
        message:roleNames[actor]+peak.chain.label+' · 伸展 '+Math.round(peak.extension*100)+'%',
      });
    }
  }
  scanResults = [...candidates.values()];
  alignmentResults = alignment.sort((a,b) => b.score-a.score || a.frame-b.frame);
  scanning = false;
  applyActors(frame);
  renderInspector();
  toast(scanResults.length ? '粗检标记 '+scanResults.length+' 项，点击条目定位' : '粗检完成，未标记异常');
}

function renderInspector() {
  if (tab === 'actor') renderActor();
  else if (tab === 'camera') renderCamera();
  else if (tab === 'stage') renderStageProps();
  else renderChecks();
}

$('prev').onclick = () => { setPlaying(false); setFrame(frame-1); };
$('next').onclick = () => { setPlaying(false); setFrame(frame+1); };
$('play').onclick = () => {
  if (recording) return;
  if (!playing && frame === project.frameCount) setFrame(1);
  setPlaying(!playing);
};
$('frame').onchange = event => { setPlaying(false); setFrame(event.target.value); };
$('length').onchange = event => {
  const count = clip(Math.round(Number(event.target.value))||project.frameCount,2,2880);
  if (count === project.frameCount) return;
  commit(p => resizeProject(p,count));
};
$('scrub').oninput = event => { setPlaying(false); setFrame(event.target.value); };
$('undo').onclick = () => undoRedo(undoStack,redoStack);
$('redo').onclick = () => undoRedo(redoStack,undoStack);

$('tracks-body').addEventListener('click', event => {
  const target = event.target.closest('button');
  if (target?.dataset.key) {
    setPlaying(false);
    role = target.dataset.role;
    setFrame(target.dataset.key);
    selectTab('actor');
  } else if (target?.dataset.cut) {
    setPlaying(false);
    const cut = project.cameraCuts.find(item => item.frame === Number(target.dataset.cut));
    cameraId = cut.cameraId;
    cameraOverride = undefined;
    setFrame(cut.frame);
    selectTab('camera');
    switchView('shot');
  } else if (target?.dataset.event) {
    setPlaying(false);
    const record = project.contacts.find(item=>item.id===target.dataset.event);
    if (!record) return;
    setFrame(record.start);
    selectTab('checks');
  }
});
function pointerTime(event) {
  const rect = $('tracks-body').getBoundingClientRect();
  const fraction = clip((event.clientX - rect.left) / rect.width,0,1);
  setFrame(1+fraction*(project.frameCount-1));
}
let timelinePointer = null;
$('tracks-body').addEventListener('pointerdown', event => {
  if (event.button !== 0 || event.target.closest('button')) return;
  setPlaying(false);
  timelinePointer = event.pointerId;
  $('tracks-body').setPointerCapture(event.pointerId);
  pointerTime(event);
});
$('tracks-body').addEventListener('pointermove', event => {
  if (timelinePointer === event.pointerId) pointerTime(event);
});
for (const type of ['pointerup','pointercancel']) {
  $('tracks-body').addEventListener(type, () => { timelinePointer = null; });
}
$('editor-tabs').onclick = event => {
  const target = event.target.closest('[data-tab]');
  if (target) selectTab(target.dataset.tab);
};
$('view-buttons').onclick = event => {
  const target = event.target.closest('[data-view]');
  if (target) {
    cameraOverride = undefined;
    switchView(target.dataset.view);
    if (tab==='camera') renderInspector();
  }
};
$('grid').onclick = () => {
  gridOn = !gridOn;
  $('grid').classList.toggle('active',gridOn);
  $('grid').setAttribute('aria-pressed',String(gridOn));
};
function setJointGuides(enabled) {
  jointGuides = enabled;
  $('toggle-joint-guides').classList.toggle('active', enabled);
  $('toggle-joint-guides').setAttribute('aria-pressed', String(enabled));
}
$('toggle-joint-guides').onclick = () => setJointGuides(!jointGuides);
function setSurfaceGuide(enabled) {
  surfaceGuide = enabled;
  const toggle = $('toggle-surface-guide');
  toggle.classList.toggle('active', enabled);
  toggle.setAttribute('aria-pressed', String(enabled));
  $('surface-legend').hidden = !enabled || Boolean(recording);
}
$('toggle-surface-guide').onclick = () => setSurfaceGuide(!surfaceGuide);
function setVectorView(enabled) {
  vectorView = enabled;
  const button = $('toggle-pose-vectors');
  button.classList.toggle('active', enabled);
  button.setAttribute('aria-pressed', String(enabled));
}
$('toggle-pose-vectors').onclick = () => setVectorView(!vectorView);
$('reset-view').onclick = () => stage?.resetOrbit();

function closeMedia() {
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = '';
  mediaReady = false;
  reference.hidden = true;
  reference.removeAttribute('src');
  reference.load();
  $('reference-placeholder').hidden = false;
}

$('new-project').onclick = () => {
  $('new-name').value = '未命名项目';
  $('new-length').value = 72;
  $('new-dialog').showModal();
};
$('new-dialog').addEventListener('close', () => {
  if ($('new-dialog').returnValue !== 'create') return;
  const title = $('new-name').value.trim() || '未命名项目';
  const frameCount = clip(Math.round(Number($('new-length').value))||72,2,2880);
  setPlaying(false);
  closeMedia();
  replaceProject(normalProject(createProject({title,frameCount})));
});
$('save-project').onclick = () => {
  download(new Blob([JSON.stringify(project,null,2)],{type:'application/json'}),'.studio.json');
  toast('项目已导出');
};
$('load-project').onclick = () => $('project-file').click();
$('project-file').onchange = async event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  if (file.size > 20*1024*1024) { toast('项目文件过大'); return; }
  try {
    const next = normalProject(await file.text());
    setPlaying(false);
    if (mediaReady && next.reference.name !== reference.dataset.file) closeMedia();
    replaceProject(next);
    toast('项目已打开');
  } catch (error) {
    toast('项目打开失败 · '+error.message);
  }
};
document.addEventListener('keydown', event => {
  if (event.altKey || event.target.closest('input,textarea,select,dialog') || recording) return;
  if ((event.ctrlKey||event.metaKey) && event.code === 'KeyZ') {
    event.preventDefault();
    if (event.shiftKey) $('redo').click();
    else $('undo').click();
  }
  if (event.code === 'Space' && !event.target.closest('button')) { event.preventDefault(); $('play').click(); }
  if (event.code === 'ArrowLeft') { event.preventDefault(); $('prev').click(); }
  if (event.code === 'ArrowRight') { event.preventDefault(); $('next').click(); }
});

function renderFrame(clean = false) {
  if (!stage || !assetsReady) return;
  applyActors(frame,!clean);
  const mode = clean ? 'shot' : view;
  const camera = sampleCamera(project,frame,clean ? undefined : cameraOverride);
  stage.draw({
    mode,camera,frame,selected:role,joint:jointId,gridOn,jointGuides,surfaceGuide,vectorView,clean,
    aspect:mediaReady && reference.videoHeight ? reference.videoWidth / reference.videoHeight : 16/9,
  });
  referenceOverlay.update({ mode, ready: mediaReady, clean });
  const sourceFrame = sourceFrameAtPlayhead();
  const shownFrame = Math.floor(reference.currentTime*project.reference.fps+1e-6)+1;
  const sourceVectors = vectorView && !clean && mediaReady && !reference.seeking && sourceFrame === shownFrame
    ? referenceVectorFrame() : null;
  drawReferenceVectors($('reference-vectors'), $('reference-vector-label'), sourceVectors, sourceFrame, role, referenceVectorSize);
  $('surface-legend').hidden = !surfaceGuide || clean;
  const readout = $('wrist-readout');
  if (readout && !clean) {
    const wrist = readWristAlignment(stage.actorByRole[role], jointId.at(-1));
    const point = wrist && stage.actorByRole[role].point(wrist.joint);
    const facing = point ? stage.facingCamera(point, wrist.palm) : 0;
    const palmLabel = facing > .22 ? '掌面' : facing < -.22 ? '手背' : '手缘';
    const text = wrist ? wristMessage(wrist)+' · 朝机位 '+palmLabel : '';
    if (readout.textContent !== text) readout.textContent = text;
  }
  const directionReadout = $('joint-direction-readout');
  if (directionReadout && !clean) {
    const text = selectedDirectionText(stage.actorByRole[role], jointId);
    if (directionReadout.textContent !== text) directionReadout.textContent = text;
  }
  const label = mode === 'shot' ? camera.name : VIEW_LABELS[mode];
  if ($('view-label').textContent !== label) $('view-label').textContent = label;
}

function setRecordingControls(active) {
  for (const element of [$('new-project'),$('load-project'),$('save-project'),$('prev'),$('play'),$('next'),$('frame'),$('length')]) element.disabled=active;
  $('record').textContent = active ? '停止导出' : '导出预演';
  if (!active) renderTracks();
}

function startRecording() {
  if (!assetsReady) return;
  if (recording) {
    recording.recorder.stop();
    return;
  }
  if (typeof MediaRecorder === 'undefined' || !stage.canvas.captureStream) {
    toast('这个浏览器不支持录制预演');
    return;
  }
  setPlaying(false);
  const before = frame;
  let stream;
  try {
    const options = ['video/webm;codecs=vp9','video/webm;codecs=vp8','video/mp4'];
    const type = options.find(mime=>MediaRecorder.isTypeSupported(mime));
    stream = stage.canvas.captureStream(project.fps);
    const recorder = new MediaRecorder(stream,type ? {mimeType:type,videoBitsPerSecond:4_000_000} : {videoBitsPerSecond:4_000_000});
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onstop = () => {
      stream.getTracks().forEach(track=>track.stop());
      recording = null;
      setRecordingControls(false);
      setFrame(before);
      const mime = recorder.mimeType || 'video/webm';
      if (chunks.length) {
        download(new Blob(chunks,{type:mime}),mime.startsWith('video/mp4') ? '.mp4' : '.webm');
        toast('预演视频已导出');
      } else {
        toast('没有录到画面，请重试');
      }
    };
    recorder.onerror = () => toast('录制发生错误');
    frame = 1;
    renderFrame(true);
    recorder.start();
    recording = {recorder, started:performance.now()};
    setRecordingControls(true);
    toast('正在录制成片机位');
  } catch (error) {
    stream?.getTracks().forEach(track=>track.stop());
    setFrame(before);
    toast('无法录制预演 · '+error.message);
  }
}
$('record').onclick = startRecording;
$('record').disabled = true;

let latestProbe = -Infinity;
let lastDraw = -Infinity;
function tick(now) {
  if (recording) {
    const nextFrame = 1+Math.floor((now-recording.started)*project.fps/1000);
    if (nextFrame > project.frameCount) {
      if (recording.recorder.state === 'recording') recording.recorder.stop();
    } else {
      frame = nextFrame;
      paintPlayhead();
      renderFrame(true);
    }
  } else {
    if (playing) {
      const elapsed = Math.floor((now-playbackStartTime)*project.fps/1000);
      setFrame(1+(playbackStartFrame-1+elapsed)%project.frameCount,true);
    }
    if (now-lastDraw >= 22) {
      renderFrame();
      lastDraw = now;
    }
    if (assetsReady && tab==='checks' && !scanning && now-latestProbe>220) {
      lastIssues = collectIssues(frame);
      refreshCheckDetails();
      latestProbe = now;
    }
  }
  requestAnimationFrame(tick);
}

refresh();
switchView(experiment ? 'shot' : 'orbit');
if (experiment && project.reference.name === experiment.referenceName) {
  const videoBytes = Uint8Array.from(atob(experiment.reference), character => character.charCodeAt(0));
  openMedia(new File([videoBytes], experiment.referenceName, { type: 'video/mp4' }));
}
try {
  stage = makeStage($('viewport'),chooseRole);
  stage.applyProps(project.props);
  stage.canvas.addEventListener('webglcontextlost',event=>{
    event.preventDefault();
    $('view-loading').textContent='三维显示已暂停，重新打开页面可恢复。';
    $('view-loading').classList.add('error');
    $('view-loading').hidden=false;
  });
  stage.loadAssets().then(() => {
    assetsReady = true;
    $('view-loading').hidden = true;
    $('view-label').hidden = false;
    $('view-info').hidden = false;
    $('toggle-surface-guide').disabled = false;
    $('toggle-pose-vectors').disabled = false;
    $('record').disabled = false;
    renderInspector();
  }).catch(showStageError);
} catch (error) {
  showStageError(error);
}

function showStageError(error) {
  $('view-loading').textContent = '三维场景打开失败 · '+error.message;
  $('view-loading').classList.add('error');
  $('view-loading').hidden = false;
  console.error(error);
}
requestAnimationFrame(tick);
