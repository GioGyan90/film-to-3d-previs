import { ALIGN_GROUPS, ALIGN_POINTS } from './pose-alignment-core.js';
import { actorContains, normalizeActorMask } from './pose-alignment-model.js';
import { cleanActionDefinition, DEFINITION_OPTIONS, definitionLockProblems, deriveActionMetrics, INTERACTION_FACING } from './pose-action-definition.js';
import {
  ALIGNMENT_ISOLATION_MAX_BYTES, alignmentImageDigest, alignmentSourceMetadata as imageMetadata,
  cleanAlignmentGuide, cleanAlignmentIsolationImage, cleanAlignmentPoints as cleanPoints,
  isInImage as inImage, MARK_STATES as STATES, REVIEW_REASONS, REVIEW_STATES as SUGGESTED_STATES,
  sameAlignmentSource as sameSource, sameLockedActor, SUPPORT_CHOICES,
} from './pose-alignment-guide.js';

const GROUPS = ALIGN_GROUPS.filter(({ id }) => ['all', 'torso', 'armL', 'armR', 'legs', 'legL', 'legR'].includes(id));
const POINTS = new Map(ALIGN_POINTS.map(point => [point.id, point]));
const FULL = { x: 0, y: 0, width: 1, height: 1 };
const MAX_MASK_VERTICES = 40;
const LEG_GROUPS = new Set(['all', 'legs', 'legL', 'legR']);
const REVIEW_ONLY = new Set(['confirmed', 'occluded', 'unknown']);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const DEFINITION_FIELDS = {
  support:'support', primary:'primary', shape:'shape', torso:'torso', facing:'facing', evidence:'evidence', note:'note',
  'support-evidence':'supportEvidence', 'primary-evidence':'primaryEvidence',
  'torso-evidence':'torsoEvidence', 'facing-evidence':'facingEvidence',
};
const INTERACTION_FIELDS = { 'interaction-facing':'facing', 'interaction-evidence':'evidence' };

function definitionSelect(name, label, options, commonEvidence = false) {
  const entries = Object.entries(options).map(([value,name]) => `<option value="${value}">${name}</option>`).join('');
  return `<label>${label}<select data-pa="definition-${name}">${commonEvidence ? '<option value="">沿用默认</option>' : ''}${entries}</select></label>`;
}

function pointsFor(group) {
  if (group === 'all') return ALIGN_POINTS;
  if (group === 'legs') return ALIGN_POINTS.filter(({ group }) => ['legs', 'legL', 'legR'].includes(group));
  return ALIGN_POINTS.filter(point => point.group === group);
}

function makeButton(label, values = {}) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  Object.assign(button.dataset, values);
  return button;
}

function sameSize(a, b) {
  return a?.width === b?.width && a?.height === b?.height;
}

async function readIsolationImage(file, source, signal) {
  if (file.size > ALIGNMENT_ISOLATION_MAX_BYTES) throw new Error('隔离图超过 1 MB，请优化 PNG 后重试');
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取隔离图'));
    reader.readAsDataURL(new Blob([file], { type: 'image/png' }));
  });
  signal.throwIfAborted();
  const image = cleanAlignmentIsolationImage({ name: file.name, width: source.width, height: source.height, url }, source);
  const picture = new Image();
  picture.src = image.url;
  try {
    await picture.decode();
  } catch {
    throw new Error('无法打开这张隔离 PNG');
  }
  if (picture.naturalWidth !== source.width || picture.naturalHeight !== source.height) {
    throw new Error('隔离图必须保留原图的宽高和画幅');
  }
  return image;
}

function chooseRegion(points) {
  const visible = points.filter(inImage);
  if (!visible.length) return FULL;
  const xs = visible.map(point => point.x);
  const ys = visible.map(point => point.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = Math.min(1, Math.max(.22, maxX - minX + .16));
  const height = Math.min(1, Math.max(.22, maxY - minY + .16));
  return { x: clamp((minX + maxX - width) / 2, 0, 1 - width),
    y: clamp((minY + maxY - height) / 2, 0, 1 - height), width, height };
}

function downloadJson(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function createPoseAlignmentPanel({ captureReference, suggest, discover, task, review, preview, apply, onClose, saveGuides } = {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'pose-alignment';
  dialog.setAttribute('aria-labelledby', 'pa-title');
  dialog.innerHTML = `
    <header class="pa-header"><div><h2 id="pa-title">原图姿态对齐</h2><p data-pa="context"></p></div>
      <button type="button" data-action="close" aria-label="关闭对齐面板">关闭</button></header>
    <div class="pa-tools">
      <button type="button" data-action="upload">打开图片</button><input data-pa="photo-file" type="file" accept="image/*" hidden>
      <button type="button" data-action="capture">截取当前视频帧</button>
      <span class="pa-spacer"></span>
      <button type="button" data-action="import">导入标注</button><input data-pa="guide-file" type="file" accept=".json,application/json" hidden>
      <button type="button" data-action="export">导出标注</button>
    </div>
    <div class="pa-tools pa-identity">
      <label>工程演员 <select data-pa="actor"></select></label>
      <label>原图身份线索 <input data-pa="identity" type="text" maxlength="100" placeholder="画面位置、服装或颜色"></label>
      <button type="button" data-action="lock-actor" aria-pressed="false">锁定当前演员</button>
      <button type="button" data-action="discover" hidden>全图识别人选</button>
      <button type="button" data-action="discover-actor" hidden>复查当前演员</button>
      <span data-pa="actor-progress" class="pa-hint" aria-live="polite"></span>
    </div>
    <div class="pa-tools pa-isolation-tools" role="group" aria-label="当前演员的白底隔离图">
      <button type="button" data-action="isolation-upload">导入白底隔离图</button>
      <input data-pa="isolation-file" type="file" accept=".png,image/png" hidden>
      <button type="button" data-action="isolation-view" aria-controls="pa-isolation-preview" aria-expanded="false">查看隔离图</button>
      <button type="button" data-action="isolation-clear">清除隔离图</button>
      <span data-pa="isolation-status" class="pa-hint" aria-live="polite"></span>
    </div>
    <figure id="pa-isolation-preview" class="pa-isolation-preview" data-pa="isolation-preview" hidden>
      <figcaption>当前演员的识别输入</figcaption><img alt="白底隔离图">
    </figure>
    <details class="pa-discovery" data-pa="discovery-review" hidden>
      <summary>模型动作线索 · 待人工复核</summary>
      <ul data-pa="discovery-results"></ul>
    </details>
    <section class="pa-definition" aria-label="动作定义">
      <div class="pa-tools">
        <label><input type="checkbox" data-pa="definition-enabled"> 启用本帧动作定义</label>
        <span class="pa-hint" data-pa="definition-progress" aria-live="polite"></span>
      </div>
      <div data-pa="definition-body" hidden>
        <div class="pa-definition-fields">
          ${definitionSelect('support','支撑状态',DEFINITION_OPTIONS.support)}
          ${definitionSelect('support-evidence','支撑证据',DEFINITION_OPTIONS.evidence,true)}
          ${definitionSelect('primary','主要肢体（演员自身）',DEFINITION_OPTIONS.primary)}
          ${definitionSelect('shape','肢体形态',DEFINITION_OPTIONS.shape)}
          ${definitionSelect('primary-evidence','肢体证据',DEFINITION_OPTIONS.evidence,true)}
          ${definitionSelect('torso','躯干倾向（画面）',DEFINITION_OPTIONS.torso)}
          ${definitionSelect('torso-evidence','躯干证据',DEFINITION_OPTIONS.evidence,true)}
          ${definitionSelect('facing','躯干朝面（可选）',DEFINITION_OPTIONS.facing)}
          ${definitionSelect('facing-evidence','朝面证据',DEFINITION_OPTIONS.evidence,true)}
          ${definitionSelect('evidence','默认证据状态',DEFINITION_OPTIONS.evidence)}
        </div>
        <div class="pa-definition-fields pa-interaction-fields">
          <label>互动对象 <select data-pa="definition-interaction-role"></select></label>
          ${definitionSelect('interaction-facing','相对演员的朝向',INTERACTION_FACING)}
          ${definitionSelect('interaction-evidence','互动朝向证据',DEFINITION_OPTIONS.evidence)}
        </div>
        <div class="pa-tools pa-definition-note">
          <label>可见线索和推定前提 <input type="text" data-pa="definition-note" maxlength="700" placeholder="按支撑、肢体和躯干记录线索及推定前提"></label>
          <button type="button" data-action="lock-definition" aria-pressed="false">确认当前演员动作</button>
        </div>
        <p data-pa="definition-metrics" class="pa-hint"></p>
        <p data-pa="definition-check" class="pa-hint" aria-live="polite"></p>
        <ul data-pa="definition-results" aria-label="当前演员姿态复核"></ul>
      </div>
    </section>
    <div class="pa-tools pa-navigation">
      <div class="pa-groups" data-pa="groups" role="group" aria-label="身体部位"></div>
      <button type="button" data-action="region" aria-pressed="false">框选原图区域</button>
      <button type="button" data-action="zoom" aria-pressed="false">放大本组</button>
      <button type="button" data-action="mask" aria-pressed="false">圈选演员</button>
      <button type="button" data-action="mask-finish" hidden>完成圈选</button>
      <button type="button" data-action="mask-undo" hidden>撤回一点</button>
      <button type="button" data-action="mask-cancel" hidden>取消圈选</button>
      <button type="button" data-action="mask-clear" hidden>清除演员圈选</button>
    </div>
    <div class="pa-views">
      <figure><figcaption>原图</figcaption><div class="pa-image-slot" data-pa="source-slot">
        <p>打开图片或截取当前视频帧</p><div class="pa-plane" hidden><img alt="原图" draggable="false">
          <svg class="pa-actor-mask" data-pa="actor-mask" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true" hidden>
            <path class="pa-mask-shade" fill-rule="evenodd"></path><polyline class="pa-mask-outline"></polyline><g></g></svg>
          <div class="pa-markers"></div><div class="pa-region-box" hidden></div></div></div></figure>
      <figure><figcaption class="pa-model-caption"><span data-pa="model-title">工程当前姿态</span><span class="pa-model-state" data-pa="model-state" aria-live="polite"></span>
        <label><input type="checkbox" data-pa="isolate-model">只显示当前演员</label></figcaption><div class="pa-image-slot" data-pa="model-slot">
        <p>等待白模画面</p><div class="pa-plane" hidden><img alt="成片机位白模" draggable="false"><div class="pa-markers"></div></div></div></figure>
    </div>
    <div class="pa-review">
      <div class="pa-editor">
        <div class="pa-fields"><label>当前点位<select data-pa="point"></select></label>
          <label>X 像素<input data-pa="x" type="number" min="0" step="1" inputmode="numeric"></label>
          <label>Y 像素<input data-pa="y" type="number" min="0" step="1" inputmode="numeric"></label>
          <button type="button" data-action="coordinates">使用坐标</button></div>
        <div class="pa-tools">
          <button type="button" data-action="confirm">确认本点</button>
          <button type="button" data-action="confirm-group">确认本组建议</button>
          <label>遮挡来源 <select data-pa="occluder"></select></label>
          <button type="button" data-action="occlude">标为遮挡</button>
          <button type="button" data-action="unknown">标为待复核</button>
          <button type="button" data-action="clear">清除此点</button>
        </div>
        <p class="pa-hint">左、右始终按演员自身。虚线为模型建议，实线为已确认。</p>
      </div>
      <div class="pa-table-wrap">
        <table class="pa-table" aria-label="本组投影残差"><thead><tr><th>点位</th><th>原图状态</th><th>原图像素</th><th>白模投影</th><th>偏差 px</th></tr></thead>
        <tbody data-pa="residuals"></tbody></table>
      </div>
    </div>
    <footer class="pa-footer">
      <div><p data-pa="coverage" class="pa-hint"></p><p data-pa="status" role="status" aria-live="polite"></p><ul data-pa="issues" aria-label="方向与几何检查" hidden></ul></div>
      <div class="pa-tools pa-actions">
        <label>模型名<input type="text" autocomplete="off" data-pa="model-name" placeholder="连接默认模型"></label>
        <label class="pa-request-scope">识别范围<select data-pa="request-scope"><option value="point">当前点</option><option value="group">本组</option></select></label>
        <label class="pa-support" data-pa="support" hidden>支撑脚<select data-pa="support-feet"><option value="original">原工程支撑</option><option value="left">左脚</option><option value="right">右脚</option><option value="both">双脚</option><option value="none">无支撑约束</option></select></label>
        <button type="button" data-action="task">导出识别任务</button>
        <button type="button" data-action="suggest">模型建议</button>
        <button type="button" data-action="preview">拟合预览</button>
        <button type="button" data-action="apply" class="primary">应用到当前帧</button>
      </div>
    </footer>`;
  document.body.append(dialog);

  const field = name => dialog.querySelector(`[data-pa="${name}"]`);
  const action = name => dialog.querySelector(`[data-action="${name}"]`);
  const sourceSlot = field('source-slot');
  const modelSlot = field('model-slot');
  const pointSelect = field('point');
  const xInput = field('x');
  const yInput = field('y');
  const groups = GROUPS.map(({ id, label }) => makeButton(label, { group: id }));
  field('groups').append(...groups);

  let source = null;
  let guideSource = null;
  let base = {};
  let points = {};
  let suggestions = {};
  let reviewReasons = {};
  let frame;
  let role;
  let group = 'torso';
  let selected = 'head';
  let crop = FULL;
  let fitted = null;
  let pending = null;
  let reviewRequest = null;
  let ownedUrl = '';
  let issues = [];
  let regionPicking = false;
  let regionStart = null;
  let actorMask = null;
  let isolationImage = null;
  let isolationViewing = false;
  let isolationFileScope = null;
  let identity;
  let definition;
  let definitionEnabled = false;
  let maskDraft = null;
  let coordinateKey = '';
  let appliedGroups = new Set();
  let actors = [];
  let roleStates = new Map();
  let fullDiscovery = null;
  const actorDiscovery = new Map();
  const labelForGroup = id => GROUPS.find(option => option.id === id)?.label ?? id;

  const getGuide = () => ({ version: 1, frame, role, source: imageMetadata(source) ?? guideSource,
    points: structuredClone(points), reviews: { ...suggestions }, support: field('support-feet').value,
    ...(Object.keys(reviewReasons).length && { reviewReasons: { ...reviewReasons } }),
    ...(actorMask && { actorMask: structuredClone(actorMask) }), ...(identity?.label && { identity: { ...identity } }),
    ...(isolationImage && { isolationImage: { ...isolationImage } }),
    ...(definition && { definition: cleanActionDefinition({ ...definition,enabled:definitionEnabled }) }) });
  const getGuides = () => [getGuide(), ...[...roleStates.entries()].filter(([actor]) => actor !== role).map(([, state]) => state.guide)]
    .filter(guide => guide.source && (guide.identity || guide.actorMask || guide.support !== 'original' ||
      guide.definition || guide.isolationImage || Object.keys(guide.points).length || Object.keys(guide.reviews).length));
  const persist = () => saveGuides?.({ frame, guides: getGuides() });
  const currentModel = () => ({ model: fitted?.model ?? base.model, modelPoints: fitted?.modelPoints ?? base.modelPoints ?? {} });
  const selectedPoints = () => pointsFor(group);
  const competingGuides = () => getGuides().filter(item => item.role !== role && item.identity?.locked && item.actorMask);
  const suggestionConflict = (point, mask, others) => mask && !actorContains(mask,point) ? 'outside-actor' :
    others.some(guide => actorContains(guide.actorMask,point)) ? 'competing-actor' : null;
  const request = signal => {
    const guide = getGuide();
    const support = LEG_GROUPS.has(group) ? SUPPORT_CHOICES[field('support-feet').value] : undefined;
    const competingMasks = competingGuides()
      .map(item => ({ actorMask: item.actorMask, identityLabel: item.identity.label }));
    return { guide, marks: structuredClone(points), source, ...currentModel(), frame, role, group, competingMasks,
      region: crop === FULL ? null : { ...crop }, actorMask: guide.actorMask, isolateModel: field('isolate-model').checked,
      isolationImage: source ? guide.isolationImage : undefined,
      identityLabel: identity?.locked ? identity.label : undefined, supportFeet: support?.slice(),
      modelName: field('model-name').value.trim(), signal };
  };
  const requestedPoint = () => field('request-scope').value === 'point' ? selected : undefined;
  const modelRequest = signal => ({ ...request(signal), pointId: requestedPoint() });
  const isolationScope = () => ({ frame, role, source });
  const matchesIsolationScope = scope => scope.frame === frame && scope.role === role && scope.source === source;
  const occluderName = id => ({ self: '自身', scene: '场景' })[id] ?? actors.find(actor => actor.id === id)?.label;

  function uniqueIdentity(label, mask) {
    const locked = { identity: { label, locked: true }, actorMask: mask };
    return !competingGuides().some(guide => sameLockedActor(guide, locked));
  }

  function status(message, error = false) {
    const node = field('status');
    node.textContent = message;
    node.classList.toggle('pa-error', error);
  }

  function renderDiscovery() {
    const records = [
      ['全图',fullDiscovery,actors.length],
      [isolationImage ? '当前隔离图' : '当前圈选',actorDiscovery.get(role),1],
    ].filter(([,record]) => record);
    field('discovery-review').hidden = !records.length;
    field('discovery-results').replaceChildren(...records.flatMap(([label,record,expected]) => {
      const heading = document.createElement('li');
      heading.dataset.state = record.peopleCount === expected ? 'review' : 'conflict';
      heading.textContent = `${label} · 模型报 ${record.peopleCount} 人` +
        (record.peopleCount === expected ? '' : ` · 与待核人数 ${expected} 有出入`);
      return [heading, ...record.actors.map(actor => {
        const row = document.createElement('li');
        row.textContent = [
          actor.identity, actor.side, `支撑 ${actor.footSupport}`, `抬腿 ${actor.raisedLeg}`,
          `躯干轴 ${actor.torsoAxis}`, `倾斜 ${actor.torsoTilt}`, `朝面 ${actor.torsoFacing}`,
          `遮挡 ${actor.occlusion}`, `线索 ${actor.evidence}`,
        ].filter(Boolean).join(' · ');
        return row;
      })];
    }));
    return records.map(([label,record]) => `${label}模型报 ${record.peopleCount} 人`);
  }

  function renderIsolation(editBlocked) {
    const expanded = Boolean(isolationImage && isolationViewing);
    action('isolation-upload').disabled = editBlocked || !source;
    action('isolation-view').disabled = !isolationImage;
    action('isolation-view').textContent = expanded ? '收起隔离图' : '查看隔离图';
    action('isolation-view').setAttribute('aria-expanded', String(expanded));
    action('isolation-clear').disabled = editBlocked || !isolationImage;
    const indicator = field('isolation-status');
    indicator.textContent = isolationImage ? `${source ? '识别输入' : '已保存，待重新打开原图'} · ${isolationImage.name} · ${isolationImage.width} × ${isolationImage.height}` :
      source ? '按人识别使用原图圈选' : '打开原图后可导入同尺寸 PNG';
    indicator.title = isolationImage?.name ?? '';
    const preview = field('isolation-preview');
    const picture = preview.querySelector('img');
    preview.hidden = !expanded;
    if (expanded && picture.getAttribute('src') !== isolationImage.url) picture.src = isolationImage.url;
    else if (!expanded) picture.removeAttribute('src');
  }

  function updateIsolationImage(image) {
    if (isolationImage?.url !== image?.url) {
      actorDiscovery.delete(role);
      for (const [id, point] of Object.entries(points)) {
        if (point.state === 'suggested') delete points[id];
      }
      suggestions = {};
      reviewReasons = {};
    }
    isolationImage = image;
    if (!isolationImage) isolationViewing = false;
    persist();
  }

  function renderMetricTargets() {
    const image = source ?? guideSource;
    const observed = deriveActionMetrics(points,image?.height ? image.width/image.height : 16/9,definition);
    const calibrated = definition?.metrics;
    const automatic = [];
    if (Number.isFinite(observed.torsoTiltDeg)) automatic.push(`画面躯干倾角 ${observed.torsoTiltDeg.toFixed(1)}°`);
    const amplitude = [
      ['legSpread2DDeg','画面双腿开度'], ['supportTorso2DDeg','画面躯干与支撑腿夹角'],
      ['primaryBend2DDeg','画面主要肢体折角'],
    ];
    for (const [key,label] of amplitude) {
      if (Number.isFinite(observed[key])) automatic.push(`${label} ${observed[key].toFixed(1)}°`);
    }
    const targets = [];
    for (const [side,label] of [['L','左'],['R','右']]) {
      const ratio = observed.legRiseRatio?.[side];
      const height = calibrated?.footHeightCm?.[side];
      if (Number.isFinite(ratio)) automatic.push(`${label}踝相对同侧髋 ${ratio.toFixed(2)} 个画面躯干长`);
      if (Number.isFinite(height)) targets.push(`${label}足底 ${height.toFixed(1)} cm`);
    }
    if (Number.isFinite(calibrated?.torsoTiltDeg)) targets.push(`画面倾角 ${calibrated.torsoTiltDeg.toFixed(1)}°`);
    if (Number.isFinite(calibrated?.torsoLeanDeg)) targets.push(`空间倾角 ${calibrated.torsoLeanDeg.toFixed(1)}°`);
    if (Number.isFinite(calibrated?.chestYawDeg)) targets.push(`相机相对朝向 ${calibrated.chestYawDeg.toFixed(1)}°`);
    for (const [key,label] of [['legSpreadDeg','空间双腿开度'],['supportTorsoDeg','空间躯干与支撑腿夹角']]) {
      if (Number.isFinite(calibrated?.[key])) targets.push(`${label} ${calibrated[key].toFixed(1)}°`);
    }
    if (Number.isFinite(definition?.interaction?.angleDeg)) {
      targets.push(`人物间朝向夹角 ${definition.interaction.angleDeg.toFixed(1)}°`);
    }
    const missing = [];
    if (![...amplitude.map(([key])=>key),'legSpreadDeg','supportTorsoDeg']
      .some(key=>Number.isFinite(observed[key]) || Number.isFinite(calibrated?.[key]))) {
      missing.push('动作幅度');
    }
    if (!calibrated?.footHeightCm) missing.push('绝对足底高度');
    if (!Number.isFinite(calibrated?.chestYawDeg)) missing.push('有符号朝向');
    field('definition-metrics').textContent = [
      automatic.length ? `原图自动测量 · ${automatic.join('、')}` : '原图量化待复核 · 需要同一演员的已确认可见点',
      targets.length && `标定目标 · ${targets.join('、')}`,
      missing.length && `待补证据 · ${missing.join('、')}`,
    ].filter(Boolean).join(' ｜ ');
  }

  function renderInteraction(editBlocked) {
    const peers = actors.filter(actor=>actor.id !== role);
    const selection = field('definition-interaction-role');
    const relationship = definition?.interaction;
    const target = relationship?.role ?? '';
    const options = [['','单人姿态'],...peers.map(actor=>[actor.id,actor.label])];
    if (target && !peers.some(actor=>actor.id === target)) options.push([target,`${target}（当前帧不可见）`]);
    if (selection.options.length !== options.length ||
      options.some(([value,label],i)=>selection.options[i]?.value !== value || selection.options[i]?.text !== label)) {
      selection.replaceChildren(...options.map(([value,label])=>new Option(label,value)));
    }
    selection.value = target;
    selection.disabled = editBlocked || (!peers.length && !target);
    for (const [name,key] of Object.entries(INTERACTION_FIELDS)) {
      const input = field('definition-'+name);
      input.disabled = editBlocked || !target;
      input.value = relationship?.[key] ?? 'unknown';
    }
  }

  function renderDefinition(editBlocked) {
    const enabled = field('definition-enabled');
    enabled.checked = definitionEnabled;
    enabled.disabled = editBlocked || !source;
    field('definition-body').hidden = !definitionEnabled;
    const progress = field('definition-progress');
    if (!definitionEnabled) {
      progress.textContent = '';
      return true;
    }

    const locks = actors.filter(actor => (actor.id === role ? definition : roleStates.get(actor.id)?.guide.definition)?.locked).length;
    const passing = actors.filter(actor => base.frameActions?.[actor.id]?.status === 'pass').length;
    progress.dataset.state = locks === actors.length && passing === actors.length ? 'pass' : 'pending';
    progress.textContent = `动作已确认 ${locks}/${actors.length} · 工程当前姿态通过 ${passing}/${actors.length}`;
    for (const [name,key] of Object.entries(DEFINITION_FIELDS)) {
      const input = field('definition-'+name);
      input.disabled = editBlocked;
      if (document.activeElement !== input) input.value = definition?.[key] ?? (name.endsWith('-evidence') || name === 'note' ? '' : 'unknown');
    }
    const lock = action('lock-definition');
    lock.disabled = editBlocked || !source || !identity?.locked;
    lock.textContent = definition?.locked ? '解除动作确认' : '确认当前演员动作';
    lock.setAttribute('aria-pressed',String(Boolean(definition?.locked)));
    renderInteraction(editBlocked);
    renderMetricTargets();
    const result = fitted?.actionCheck ?? base.frameActions?.[role];
    const check = field('definition-check');
    check.dataset.state = result?.status ?? (definition?.locked ? 'locked' : 'pending');
    const names = { pass:'通过', conflict:'冲突', review:'待复核' };
    check.textContent = result ? `${fitted ? '拟合预览' : '工程当前姿态'} · ${names[result.status]}`
      : definition?.locked ? '动作已确认，等待姿态复核'
      : identity?.locked ? '填写动作与证据后确认当前演员' : '先锁定原图演员';
    const quantity = new Map((result?.quantitative ?? []).map(item => [item.id,item]));
    field('definition-results').replaceChildren(...(result?.checks ?? []).map(item => {
      const line = document.createElement('li');
      line.dataset.check = item.id;
      line.dataset.state = item.status;
      const metric = quantity.get(item.id);
      for (const key of ['target','actual','delta','tolerance']) {
        if (Number.isFinite(metric?.[key])) line.dataset[key] = metric[key];
      }
      const peer = item.id === 'interactionFacing' && actors.find(actor=>actor.id === item.detail);
      line.textContent = [item.name, names[item.status], `定义 ${item.expected}`, `实测 ${item.actual}`,
        peer?.label ?? item.detail].filter(Boolean).join(' · ');
      return line;
    }));
    return locks === actors.length;
  }

  function drawPlane(slot, image, records, kind) {
    const plane = slot.querySelector('.pa-plane');
    plane.hidden = !image;
    slot.querySelector('p').hidden = Boolean(image);
    if (!image) return;
    const picture = plane.querySelector('img');
    if (picture.getAttribute('src') !== image.url) picture.src = image.url;
    const markers = plane.querySelector('.pa-markers');
    markers.replaceChildren(...selectedPoints().flatMap(({ id, label }) => {
      const point = records[id];
      if (!inImage(point) || point.visible === false || point.x < crop.x || point.x > crop.x + crop.width ||
          point.y < crop.y || point.y > crop.y + crop.height) return [];
      const state = kind === 'source' ? point.state : 'model';
      const marker = makeButton(state === 'occluded' ? '×' : '', { point: id, state });
      marker.className = 'pa-marker';
      marker.style.left = `${100 * (point.x - crop.x) / crop.width}%`;
      marker.style.top = `${100 * (point.y - crop.y) / crop.height}%`;
      marker.setAttribute('aria-pressed', String(id === selected));
      marker.setAttribute('aria-label', `${label} · ${STATES[state] ?? '白模'}`);
      marker.title = label;
      return [marker];
    }));
  }

  function drawMask() {
    const overlay = field('actor-mask');
    const vertices = maskDraft ?? actorMask?.vertices ?? [];
    overlay.toggleAttribute('hidden', !source || !vertices.length);
    if (!source || !vertices.length) return;
    const scaled = vertices.map(({ x, y }) => [1000 * (x - crop.x) / crop.width, 1000 * (y - crop.y) / crop.height]);
    const closed = !maskDraft;
    const outline = closed ? [...scaled, scaled[0]] : scaled;
    overlay.querySelector('polyline').setAttribute('points', outline.map(pair => pair.join(',')).join(' '));
    overlay.querySelector('path').setAttribute('d', closed ? `M0,0 H1000 V1000 H0 Z M${scaled.map(pair => pair.join(',')).join(' L')} Z` : '');
    const verticesLayer = overlay.querySelector('g');
    verticesLayer.replaceChildren(...(maskDraft ? scaled.map(([x, y]) => {
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', x);
      circle.setAttribute('cy', y);
      circle.setAttribute('r', 6);
      return circle;
    }) : []));
  }

  function layoutImages() {
    for (const [slot, image] of [[sourceSlot, source], [modelSlot, currentModel().model]]) {
      if (!image || !slot.clientWidth || !slot.clientHeight) continue;
      const picture = slot.querySelector('img');
      const plane = slot.querySelector('.pa-plane');
      const fit = Math.min(slot.clientWidth / (crop.width * image.width), slot.clientHeight / (crop.height * image.height));
      plane.style.width = `${crop.width * image.width * fit}px`;
      plane.style.height = `${crop.height * image.height * fit}px`;
      picture.style.width = `${image.width * fit}px`;
      picture.style.height = `${image.height * fit}px`;
      picture.style.left = `${-crop.x * image.width * fit}px`;
      picture.style.top = `${-crop.y * image.height * fit}px`;
    }
  }

  function sourcePixels(point) {
    return source && inImage(point) ? [Math.round(point.x * (source.width - 1)), Math.round(point.y * (source.height - 1))] : null;
  }

  function render() {
    const { model, modelPoints } = currentModel();
    const activePoint = document.activeElement?.dataset.point;
    const activeView = activePoint && document.activeElement.closest('.pa-image-slot')?.dataset.pa;
    dialog.setAttribute('aria-busy', String(Boolean(pending)));
    field('context').textContent = frame == null ? '' : `F${String(frame).padStart(3, '0')}`;
    for (const button of groups) button.setAttribute('aria-pressed', String(button.dataset.group === group));
    if (pointSelect.dataset.group !== group) {
      pointSelect.dataset.group = group;
      pointSelect.replaceChildren(...selectedPoints().map(({ id, label }) => new Option(label, id)));
    }
    pointSelect.value = selected;
    const pixel = sourcePixels(points[selected]);
    xInput.max = source ? source.width - 1 : 0;
    yInput.max = source ? source.height - 1 : 0;
    const pixelKey = `${role}|${selected}|${source?.width}|${source?.height}|${pixel?.join(',')}`;
    if (coordinateKey !== pixelKey) {
      coordinateKey = pixelKey;
      xInput.value = pixel?.[0] ?? '';
      yInput.value = pixel?.[1] ?? '';
    }
    xInput.disabled = yInput.disabled = !source || Boolean(pending);
    pointSelect.disabled = Boolean(pending || maskDraft);

    drawPlane(sourceSlot, source, points, 'source');
    drawPlane(modelSlot, model, modelPoints, 'model');
    drawMask();
    layoutImages();

    const title = fitted ? '本组拟合预览' : '工程当前姿态';
    const frameLabel = 'F' + String(frame ?? 1).padStart(3,'0');
    const applied = [...appliedGroups].map(labelForGroup).join('、');
    const poseReviewed = definitionEnabled && base.frameActions?.[role]?.status === 'pass';
    const previewReady = !fitted?.actionCheck || fitted.actionCheck.status === 'pass';
    const phaseLabel = fitted ? `${labelForGroup(group)} · ${previewReady ? '等待应用' : '待复核'}`
      : applied ? `已写入 ${frameLabel} · ${applied}`
      : poseReviewed ? '动作定义已复核' : source ? '原图标点阶段 · 待拟合' : '等待参考图';
    if (field('model-title').textContent !== title) field('model-title').textContent = title;
    const indicator = field('model-state');
    if (indicator.textContent !== phaseLabel) indicator.textContent = phaseLabel;
    indicator.dataset.state = fitted ? 'preview' : applied ? 'applied' : 'base';

    const ratiosMatch = source && model && Math.abs(source.width / source.height - model.width / model.height) < .02;
    const residualRows = selectedPoints().map(({ id, label }) => {
      const row = document.createElement('tr');
      row.dataset.pointId = id;
      const labelCell = row.insertCell();
      const select = makeButton(label, { point: id });
      select.setAttribute('aria-pressed', String(id === selected));
      labelCell.append(select);
      const point = points[id];
      const modelPoint = modelPoints[id];
      row.dataset.state = point?.state ?? suggestions[id] ?? 'unmarked';
      const stateLabel = STATES[point?.state] ?? SUGGESTED_STATES[suggestions[id]] ?? '待取点';
      const stateDetail = occluderName(point?.occludedBy) ?? REVIEW_REASONS[reviewReasons[id]];
      row.insertCell().textContent = stateDetail ? `${stateLabel} · ${stateDetail}` : stateLabel;
      row.insertCell().textContent = sourcePixels(point)?.join(', ') ?? '—';
      row.insertCell().textContent = ratiosMatch && modelPoint?.visible !== false ? sourcePixels(modelPoint)?.join(', ') ?? '—' : '—';
      const distance = ratiosMatch && point?.state === 'confirmed' && inImage(point) && inImage(modelPoint) && modelPoint.visible !== false
        ? Math.hypot((modelPoint.x - point.x) * (source.width - 1), (modelPoint.y - point.y) * (source.height - 1)) : null;
      row.insertCell().textContent = distance == null ? '—' : String(Math.round(distance));
      return row;
    });
    field('residuals').replaceChildren(...residualRows);
    if (POINTS.has(activePoint)) {
      const location = activeView ? field(activeView) : field('residuals');
      const button = location.querySelector(`button[data-point="${activePoint}"]`);
      (button ?? pointSelect).focus({ preventScroll: true });
    }

    action('zoom').setAttribute('aria-pressed', String(crop !== FULL));
    action('zoom').textContent = crop === FULL ? '放大本组' : '还原取景';
    const blocked = Boolean(pending);
    const drawingMask = Boolean(maskDraft);
    const editBlocked = blocked || drawingMask;
    renderIsolation(editBlocked);
    const definitionReady = renderDefinition(editBlocked);
    field('actor').disabled = editBlocked || actors.length < 2;
    field('identity').disabled = editBlocked;
    if (document.activeElement !== field('identity')) field('identity').value = identity?.label ?? '';
    action('lock-actor').disabled = editBlocked || !source || !actorMask || !identity?.label;
    action('lock-actor').setAttribute('aria-pressed', String(Boolean(identity?.locked)));
    action('lock-actor').textContent = identity?.locked ? '解除身份锁定' : '锁定当前演员';
    action('discover').hidden = !discover;
    action('discover').disabled = editBlocked || !source;
    action('discover-actor').hidden = !discover;
    action('discover-actor').disabled = editBlocked || !source || !identity?.locked;
    const lockCount = actors.filter(actor => (actor.id === role ? identity : roleStates.get(actor.id)?.guide.identity)?.locked).length;
    field('actor-progress').textContent = [`本帧角色已锁定 ${lockCount}/${actors.length}`,...renderDiscovery()].join(' · ');
    action('region').disabled = editBlocked || !source;
    action('region').setAttribute('aria-pressed', String(regionPicking));
    sourceSlot.classList.toggle('pa-region-active', regionPicking);
    sourceSlot.classList.toggle('pa-mask-active', drawingMask);
    action('mask').disabled = editBlocked || !source;
    action('mask').setAttribute('aria-pressed', String(drawingMask));
    action('mask').textContent = actorMask ? '重画演员圈选' : '圈选演员';
    action('mask-clear').hidden = !actorMask || drawingMask;
    action('mask-clear').disabled = editBlocked;
    for (const name of ['mask-finish', 'mask-undo', 'mask-cancel']) action(name).hidden = !drawingMask;
    action('mask-finish').disabled = blocked || (maskDraft?.length ?? 0) < 3;
    action('mask-undo').disabled = blocked || !maskDraft?.length;
    field('isolate-model').disabled = editBlocked;
    field('support').hidden = definitionEnabled || !LEG_GROUPS.has(group);
    field('support-feet').disabled = editBlocked || definitionEnabled;
    for (const name of ['upload', 'import']) action(name).disabled = blocked;
    action('capture').disabled = blocked || !captureReference;
    action('export').disabled = editBlocked || (!definition && !actorMask && !isolationImage && !Object.keys(points).length);
    action('zoom').disabled = !source && !model;
    action('coordinates').disabled = blocked || !source || !selected;
    action('coordinates').textContent = drawingMask ? '添加顶点' : '使用坐标';
    action('occlude').disabled = editBlocked || !source || !selected;
    field('occluder').disabled = editBlocked || !source || !selected;
    action('unknown').disabled = editBlocked || !source || !selected || points[selected]?.state === 'unknown';
    action('clear').disabled = editBlocked || !(points[selected] || suggestions[selected]);
    action('confirm').disabled = editBlocked || points[selected]?.state !== 'suggested';
    action('confirm-group').disabled = editBlocked || !selectedPoints().some(({ id }) => points[id]?.state === 'suggested');
    const single = requestedPoint();
    const state = points[single]?.state;
    const identityMissing = actors.length > 1 && !identity?.locked;
    const outside = identity?.locked && selectedPoints().filter(({ id }) =>
      points[id]?.state === 'confirmed' && !actorContains(actorMask, points[id]));
    const modelBlocked = group === 'all' ? '选择具体部位后请求模型建议' : identityMissing ? '请先圈选并锁定当前演员' :
      REVIEW_ONLY.has(state) ? `${POINTS.get(single).label}${STATES[state]}` : '';
    action('suggest').disabled = editBlocked || !source || !suggest || Boolean(modelBlocked);
    action('task').disabled = editBlocked || !source || !task || Boolean(modelBlocked);
    action('suggest').title = action('task').title = modelBlocked;
    field('model-name').disabled = blocked;
    field('request-scope').disabled = blocked;
    const coverageReport = fitted?.coverage ?? fitted?.after?.coverage ?? base.coverage;
    const coverage = coverageReport?.[group];
    action('preview').disabled = editBlocked || !source || !preview || identityMissing || !definitionReady || Boolean(outside?.length) ||
      (coverage ? !coverage.ready : !selectedPoints().some(({ id }) => points[id]?.state === 'confirmed'));
    action('apply').disabled = editBlocked || !apply || !fitted?.ok ||
      (definitionEnabled && (!definitionReady || fitted.actionCheck?.status !== 'pass'));
    const missing = coverage?.missing?.map(id => POINTS.get(id)?.label ?? id) ?? [];
    const imageMismatch = source && model && !ratiosMatch;
    const coverageText = !definitionReady ? '拟合前请确认本帧所有演员的动作定义' :
      imageMismatch ? '原图与白模画幅不同，投影残差待复核' : identityMissing && source ? '请圈选并锁定当前演员后拟合' :
      outside?.length ? `圈选外确认点待复核 ${outside.map(point => point.label).join('、')}` :
      coverage?.ready && missing.length ? `仅拟合证据齐全的部位 · 待复核 ${missing.join('、')}` :
      missing.length ? `拟合待确认 ${missing.join('、')}` : coverage?.ready ? `${coverage.confirmed} 个确认点可用于拟合` : '';
    const waist = coverageReport?.torso?.abdomen;
    const waistHint = group === 'torso' && source && modelPoints.abdomen?.visible
      ? waist?.ready ? '胸廓、腰腹与骨盆可用于分段拟合' : waist?.reason ?? '沿胸廓、腰腹和髋部中线估计三个投影点，遮挡处留待复核'
      : '';
    field('coverage').textContent = [coverageText,waistHint].filter(Boolean).join(' · ');
    const problems = field('issues');
    const shownIssues = issues.filter(issue => typeof issue === 'string' || (issue.type !== 'coverage' &&
      (!issue.group || group === 'all' || issue.group === group || (group === 'legs' && /^leg[LR]$/.test(issue.group)))));
    problems.hidden = !shownIssues.length;
    problems.replaceChildren(...shownIssues.slice(0, 5).map(issue => {
      const item = document.createElement('li');
      item.textContent = typeof issue === 'string' ? issue : `${issue.message ?? issue.type}${Number.isFinite(issue.angle) ? `（${Math.round(issue.angle)}°）` : ''}`;
      return item;
    }));
  }

  function invalidate() {
    fitted = null;
    issues = [];
    base.coverage = null;
  }

  function invalidateDefinition() {
    invalidate();
    base.frameActions = null;
    for (const [actor,state] of roleStates) {
      if (actor === role) continue;
      state.fitted = null;
      if (state.base) state.base.frameActions = null;
    }
  }

  function updateDefinition(message) {
    invalidateDefinition();
    persist();
    status(message);
    render();
    rescheduleReview('definition');
  }

  function rescheduleReview(reason) {
    if (!review || !dialog.open) return;
    reviewRequest?.abort();
    const controller = new AbortController();
    reviewRequest = controller;
    queueMicrotask(async () => {
      if (controller.signal.aborted) return;
      try {
        const result = await review({ ...request(controller.signal), reason });
        if (controller.signal.aborted || reviewRequest !== controller || !dialog.open || !result) return;
        base = { ...base, ...result, model: result.model ?? base.model, modelPoints: result.modelPoints ?? base.modelPoints };
        if (!fitted) issues = result.issues ?? [];
        render();
      } catch (error) {
        if (!controller.signal.aborted) status(error.message || '方向复核未完成', true);
      }
    });
  }

  function selectPoint(id) {
    if (pending || maskDraft || !selectedPoints().some(point => point.id === id)) return;
    selected = id;
    field('occluder').value = points[selected]?.occludedBy ?? '';
    render();
  }

  function editMark(point) {
    if (!selected || pending) return;
    if (identity?.locked && point?.state === 'confirmed' && !actorContains(actorMask, point)) {
      status('确认点在当前演员圈选外，请核对人物归属或标为待复核', true);
      return;
    }
    if (point) points[selected] = point;
    else delete points[selected];
    delete suggestions[selected];
    delete reviewReasons[selected];
    invalidate();
    persist();
    status(point ? `${POINTS.get(selected).label} · ${STATES[point.state]}` : '已清除本点');
    render();
    rescheduleReview('marks');
  }

  function resetSource(image, url = '') {
    if (!image?.url || !(image.width > 1 && image.height > 1)) throw new Error('无法读取原图尺寸');
    const retain = source?.url === image.url || sameSource(source ?? guideSource, image);
    if (ownedUrl && ownedUrl !== image.url) URL.revokeObjectURL(ownedUrl);
    ownedUrl = url;
    source = image;
    guideSource = imageMetadata(source);
    if (!retain) {
      points = {};
      suggestions = {};
      reviewReasons = {};
      appliedGroups.clear();
      roleStates.clear();
      actorMask = null;
      isolationImage = null;
      isolationViewing = false;
      identity = undefined;
      definition = undefined;
      definitionEnabled = false;
      fullDiscovery = null;
      actorDiscovery.clear();
      field('support-feet').value = 'original';
    }
    maskDraft = null;
    crop = FULL;
    invalidate();
    persist();
    status(retain ? '原图已就绪' : '原图已更新，可以开始标注');
    render();
  }

  async function run(label, operation, done) {
    if (pending) return;
    const controller = new AbortController();
    pending = controller;
    status(label);
    render();
    try {
      const value = await operation(controller.signal);
      if (pending === controller && dialog.open) await done(value);
    } catch (error) {
      if (!controller.signal.aborted) status(error.message || '操作未完成', true);
    } finally {
      if (pending === controller) {
        pending = null;
        render();
      }
    }
  }

  function mergeSuggestions(result) {
    const incoming = result?.suggestions ?? result?.points ?? result ?? {};
    const entries = Array.isArray(incoming) ? incoming.map(point => [point.id, point]) : Object.entries(incoming);
    const single = requestedPoint();
    const allowed = new Set(single ? [single] : selectedPoints().map(point => point.id));
    let count = 0;
    for (const [id, point] of entries) {
      if (!allowed.has(id) || REVIEW_ONLY.has(points[id]?.state)) continue;
      if (inImage(point) && (point.status === 'visible' || point.state === 'suggested')) {
        points[id] = { x: point.x, y: point.y, state: 'suggested' };
        delete suggestions[id];
        delete reviewReasons[id];
        count++;
      } else if (Object.hasOwn(SUGGESTED_STATES, point.status)) {
        if (points[id]?.state === 'suggested') delete points[id];
        suggestions[id] = point.status;
        if (Object.hasOwn(REVIEW_REASONS, point.reason)) reviewReasons[id] = point.reason;
        else delete reviewReasons[id];
      }
    }
    for (const id of result?.missing ?? []) {
      if (!allowed.has(id) || REVIEW_ONLY.has(points[id]?.state)) continue;
      delete points[id];
      suggestions[id] = 'unknown';
      reviewReasons[id] = 'omitted';
    }
    invalidate();
    persist();
    const message = typeof result?.message === 'string' ? result.message.trim() : '';
    status(message || (count ? `收到 ${count} 个点位建议，请核对后确认` : '没有新增可见点建议'));
    rescheduleReview('marks');
  }

  function confirmSuggestions(ids) {
    const competing = competingGuides();
    let confirmed = 0;
    let deferred = 0;
    for (const id of ids) {
      const mark = points[id];
      if (mark?.state !== 'suggested') continue;
      const reason = suggestionConflict(mark,actorMask,competing);
      if (reason) {
        delete points[id];
        suggestions[id] = 'unknown';
        reviewReasons[id] = reason;
        deferred++;
      } else {
        points[id] = { ...mark, state:'confirmed' };
        confirmed++;
      }
    }
    invalidate();
    persist();
    status([confirmed && `已确认 ${confirmed} 个点`, deferred && `${deferred} 个点的演员归属待复核`].filter(Boolean).join(' · '));
    render();
    rescheduleReview('marks');
  }

  function showActor(actor) {
    role = actor;
    const state = roleStates.get(role);
    const guide = state?.guide;
    field('actor').value = role;
    points = guide?.points ? cleanPoints(guide.points) : {};
    suggestions = { ...guide?.reviews };
    reviewReasons = { ...guide?.reviewReasons };
    actorMask = guide?.actorMask ?? null;
    isolationImage = guide?.isolationImage ?? null;
    isolationViewing = state?.isolationViewing ?? false;
    identity = guide?.identity ? { ...guide.identity } : undefined;
    definition = guide?.definition ? { ...guide.definition } : undefined;
    field('identity').value = identity?.label ?? '';
    field('isolate-model').checked = state?.isolateModel ?? Boolean(actorMask);
    field('support-feet').value = guide?.support ?? 'original';
    group = state?.group ?? 'torso';
    selected = state?.selected ?? selectedPoints()[0]?.id;
    field('occluder').replaceChildren(new Option('来源待核', ''), new Option('自身', 'self'), new Option('场景', 'scene'),
      ...actors.filter(item => item.id !== role).map(item => new Option(item.label, item.id)));
    field('occluder').value = points[selected]?.occludedBy ?? '';
    crop = state?.crop ?? FULL;
    appliedGroups = state?.appliedGroups ?? new Set();
    base = state?.base ?? {};
    fitted = state?.fitted ?? null;
    issues = state?.issues ?? [];
    regionPicking = false;
    regionStart = null;
    coordinateKey = '';
  }

  function switchActor(next) {
    if (next === role || pending || maskDraft || !actors.some(actor => actor.id === next)) return;
    reviewRequest?.abort();
    roleStates.set(role, { guide: getGuide(), group, selected, crop, appliedGroups, base, fitted, issues,
      isolateModel: field('isolate-model').checked, isolationViewing });
    showActor(next);
    status('');
    render();
    rescheduleReview('actor');
  }

  function pointOnPlane(event) {
    const bounds = sourceSlot.querySelector('.pa-plane').getBoundingClientRect();
    return {
      x: crop.x + clamp((event.clientX - bounds.left) / bounds.width, 0, 1) * crop.width,
      y: crop.y + clamp((event.clientY - bounds.top) / bounds.height, 0, 1) * crop.height,
    };
  }

  function selectedRegion(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
  }

  const regionBox = sourceSlot.querySelector('.pa-region-box');
  const sourcePlane = sourceSlot.querySelector('.pa-plane');
  let skipClick = false;
  sourcePlane.addEventListener('pointerdown', event => {
    if (!regionPicking || pending || event.button !== 0) return;
    regionStart = pointOnPlane(event);
    sourcePlane.setPointerCapture(event.pointerId);
  });
  sourcePlane.addEventListener('pointermove', event => {
    if (!regionStart || !sourcePlane.hasPointerCapture(event.pointerId)) return;
    const region = selectedRegion(regionStart, pointOnPlane(event));
    Object.assign(regionBox.style, { left: `${100 * (region.x - crop.x) / crop.width}%`, top: `${100 * (region.y - crop.y) / crop.height}%`,
      width: `${100 * region.width / crop.width}%`, height: `${100 * region.height / crop.height}%` });
    regionBox.hidden = false;
  });
  sourcePlane.addEventListener('pointerup', event => {
    if (!regionStart || !sourcePlane.hasPointerCapture(event.pointerId)) return;
    const region = selectedRegion(regionStart, pointOnPlane(event));
    regionBox.hidden = true;
    regionStart = null;
    if (region.width < .03 || region.height < .03) return;
    crop = region;
    regionPicking = false;
    skipClick = true;
    setTimeout(() => { skipClick = false; }, 0);
    status('已框选区域，点位保留原图坐标');
    render();
  });
  sourcePlane.addEventListener('pointercancel', () => { regionStart = null; regionBox.hidden = true; });

  function addMaskVertex(vertex) {
    if (!maskDraft || !inImage(vertex)) return;
    if (maskDraft.length >= MAX_MASK_VERTICES) {
      status(`已达到 ${MAX_MASK_VERTICES} 个顶点，可以完成圈选或撤回一点`, true);
      return;
    }
    maskDraft.push(vertex);
    status(`已放置 ${maskDraft.length} 个顶点`);
    render();
  }

  function cancelMask() {
    maskDraft = null;
    status('已取消本次圈选');
    render();
    action('mask').focus();
  }

  dialog.addEventListener('click', event => {
    const pick = event.target.closest('button[data-point]');
    if (pick) return selectPoint(pick.dataset.point);
    const section = event.target.closest('button[data-group]');
    if (section) {
      if (pending || group === section.dataset.group) return;
      group = section.dataset.group;
      selected = selectedPoints()[0]?.id;
      field('occluder').value = points[selected]?.occludedBy ?? '';
      crop = FULL;
      regionPicking = false;
      invalidate();
      status('');
      render();
      rescheduleReview('group');
      return;
    }
    const button = event.target.closest('button[data-action]');
    if (!button) {
      const plane = event.target.closest('.pa-plane');
      if (!plane || !sourceSlot.contains(plane) || !source || pending || regionPicking || skipClick) return;
      const point = pointOnPlane(event);
      if (maskDraft) addMaskVertex(point);
      else editMark({ ...point, state: 'confirmed' });
      return;
    }

    switch (button.dataset.action) {
      case 'close': dialog.close(); break;
      case 'upload': field('photo-file').click(); break;
      case 'isolation-upload':
        isolationFileScope = isolationScope();
        field('isolation-file').click();
        break;
      case 'isolation-view':
        isolationViewing = !isolationViewing;
        render();
        break;
      case 'isolation-clear':
        updateIsolationImage(null);
        status('已清除当前演员的隔离图');
        render();
        action('isolation-upload').focus();
        break;
      case 'import': field('guide-file').click(); break;
      case 'export': downloadJson(getGuide(), `姿态对齐-${role}-F${frame ?? 1}.json`); break;
      case 'capture': run('正在截取当前视频帧…', signal => captureReference(request(signal)), image => {
        resetSource(image);
        rescheduleReview('source');
      }); break;
      case 'discover':
      case 'discover-actor': {
        const cropped = button.dataset.action === 'discover-actor';
        const label = isolationImage ? '当前隔离图' : '当前圈选';
        run(cropped ? `正在复查${label}…` : '正在识别全图人物…',
          signal => discover({ ...request(signal), cropped, isolationImage: cropped ? isolationImage : undefined }), result => {
            if (cropped) actorDiscovery.set(role, result);
            else fullDiscovery = result;
            field('discovery-review').open = true;
            status('请对照全图和人物圈选，人工记录有证据的动作。');
          });
        break;
      }
      case 'coordinates': {
        if (!xInput.value || !yInput.value || !xInput.checkValidity() || !yInput.checkValidity()) {
          status('请输入画面内两个有效的像素坐标', true);
          break;
        }
        const point = { x: xInput.valueAsNumber / (source.width - 1), y: yInput.valueAsNumber / (source.height - 1) };
        if (maskDraft) addMaskVertex(point);
        else editMark({ ...point, state: 'confirmed' });
        break;
      }
      case 'zoom': {
        const modelPoints = currentModel().modelPoints;
        crop = crop === FULL ? chooseRegion(selectedPoints().flatMap(({ id }) => [points[id], modelPoints[id]])) : FULL;
        if (crop === FULL) status('本组暂无可用点位，显示完整画面');
        render();
        break;
      }
      case 'region':
        regionPicking = !regionPicking;
        status(regionPicking ? '在原图上拖动，框出需要对齐的区域' : '');
        render();
        break;
      case 'mask':
        regionPicking = false;
        maskDraft = [];
        status('沿当前演员的外轮廓依次点选，放置至少三个顶点后完成');
        render();
        action('mask-cancel').focus();
        break;
      case 'mask-undo':
        maskDraft.pop();
        status(`剩余 ${maskDraft.length} 个顶点`);
        render();
        break;
      case 'mask-cancel': cancelMask(); break;
      case 'mask-finish':
        try {
          actorMask = normalizeActorMask({ vertices: maskDraft });
          actorDiscovery.delete(role);
          if (identity?.locked) identity.locked = false;
          if (definition) definition.locked = false;
          maskDraft = null;
          invalidateDefinition();
          persist();
          status('圈选已保存，可以核对并锁定当前演员');
          render();
          rescheduleReview('identity');
          action('mask').focus();
        } catch (error) {
          status(error.message, true);
        }
        break;
      case 'mask-clear':
        actorMask = null;
        actorDiscovery.delete(role);
        if (identity?.locked) identity.locked = false;
        if (definition) definition.locked = false;
        invalidateDefinition();
        persist();
        status('已清除演员圈选');
        render();
        rescheduleReview('identity');
        action('mask').focus();
        break;
      case 'lock-actor': {
        if (!actorMask || !identity?.label) break;
        if (!identity.locked && !uniqueIdentity(identity.label, actorMask)) {
          status('另一演员已锁定相同的身份线索或圈选，请核对人物归属', true);
          break;
        }
        identity.locked = !identity.locked;
        if (definition && !identity.locked) definition.locked = false;
        invalidateDefinition();
        persist();
        status(identity.locked ? '本帧当前演员已锁定' : '已解除身份锁定');
        render();
        rescheduleReview('identity');
        break;
      }
      case 'lock-definition': {
        if (!definitionEnabled || !identity?.locked || !definition) break;
        const missing = definition.locked ? [] : definitionLockProblems(cleanActionDefinition(definition));
        if (missing.length) {
          status(missing.join(' · '),true);
          break;
        }
        definition.locked = !definition.locked;
        updateDefinition(definition.locked ? '已确认当前演员动作定义' : '已解除当前演员动作确认');
        break;
      }
      case 'clear': editMark(null); break;
      case 'occlude': editMark({ x: null, y: null, state: 'occluded',
        ...(field('occluder').value && { occludedBy: field('occluder').value }) }); break;
      case 'unknown': editMark({ x: null, y: null, state: 'unknown' }); break;
      case 'confirm': confirmSuggestions([selected]); break;
      case 'confirm-group': confirmSuggestions(selectedPoints().map(({ id }) => id)); break;
      case 'suggest': run(requestedPoint() ? '正在识别当前点…' : '正在生成本组建议…', signal => suggest(modelRequest(signal)), mergeSuggestions); break;
      case 'task': run('正在准备识别任务…', signal => task(modelRequest(signal)), result => {
        const guide = getGuide();
        delete guide.isolationImage;
        const pointId = requestedPoint();
        downloadJson({
          ...result, version: 1, source: imageMetadata(source), frame, role, group, pointId, actorMask: guide.actorMask, guide,
          importFormat: {
            instructions: '输出 template 的结构。将可见点填入 points，键为 expectedIds 内的点位标识。每个值包含相对原始整图的 x、y（0–1）和 state: "suggested"。坐标不要以裁切区域为基准。无法确定的点位可省略。',
            template: { version: guide.version, frame, role, source: guide.source, group, pointId,
              mode: 'merge-suggestions', points: {} },
          },
        }, `姿态识别-${group}-F${frame ?? 1}.json`);
        status('识别任务已导出');
      }); break;
      case 'preview': run('正在拟合本组已确认点…', signal => preview(request(signal)), result => {
        fitted = result?.ok || result?.diagnostic ? result : null;
        issues = result?.issues ?? [];
        status(result?.message ?? (result?.ok ? '预览已生成，核对后可应用' : result?.reason ?? '当前点位无法生成预览'),
          !result?.ok || (fitted?.actionCheck && fitted.actionCheck.status !== 'pass'));
      }); break;
      case 'apply': run('正在应用预览…', signal => apply({ ...request(signal), preview: fitted }), result => {
        if (result === false || result?.ok === false) throw new Error(result?.reason ?? '应用未完成');
        if (group === 'all') appliedGroups.clear();
        if (!appliedGroups.has('all')) appliedGroups.add(group);
        base = { ...currentModel(), ...result };
        for (const [actor, state] of roleStates.entries()) {
          if (actor === role) continue;
          state.base = {};
          state.fitted = null;
          state.issues = [];
        }
        invalidate();
        status(result?.message ?? '已应用到当前帧');
        rescheduleReview('apply');
      }); break;
    }
  });

  field('actor').addEventListener('change', event => switchActor(event.target.value));
  field('definition-enabled').addEventListener('change', event => {
    definitionEnabled = event.target.checked;
    definition ??= cleanActionDefinition({});
    const visible = new Set(actors.map(actor => actor.id));
    for (const [actor,state] of roleStates) {
      if (visible.has(actor) && actor !== role && state.guide.definition) {
        state.guide.definition = cleanActionDefinition({ ...state.guide.definition,enabled:definitionEnabled });
      }
    }
    updateDefinition(definitionEnabled ? '逐演员记录动作和证据' : '本帧动作定义已暂停');
  });
  for (const [name,key] of Object.entries(DEFINITION_FIELDS)) {
    field('definition-'+name).addEventListener('change', event => {
      if (!definitionEnabled) return;
      definition = { ...(definition ?? cleanActionDefinition({})), [key]:event.target.value, locked:false };
      if (key === 'primary' && definition.primary === 'none') definition.shape = 'none';
      if (definition.metrics && (key === 'support' || key === 'primary')) {
        definition.metrics = { ...definition.metrics };
        const replaced = key === 'support' ? ['supportTorso2DDeg','supportTorsoDeg'] : ['primaryBend2DDeg'];
        for (const metric of replaced) delete definition.metrics[metric];
      }
      updateDefinition('已保存动作草稿，请核对后确认');
    });
  }
  field('definition-interaction-role').addEventListener('change', event => {
    if (!definitionEnabled) return;
    definition = { ...(definition ?? cleanActionDefinition({})),locked:false };
    const target = event.target.value;
    if (target) definition.interaction = { role:target,facing:'unknown',evidence:'unknown' };
    else delete definition.interaction;
    updateDefinition('已更新互动对象，请核对相对朝向后确认');
  });
  for (const [name,key] of Object.entries(INTERACTION_FIELDS)) {
    field('definition-'+name).addEventListener('change', event => {
      if (!definitionEnabled || !definition?.interaction) return;
      const interaction = { ...definition.interaction,[key]:event.target.value };
      if (key === 'facing') delete interaction.angleDeg;
      definition = { ...definition,interaction,locked:false };
      updateDefinition('已更新互动朝向草稿，请核对后确认');
    });
  }
  field('identity').addEventListener('input', event => {
    const label = event.target.value.trim();
    if (identity?.label === label) return;
    identity = { label, locked: false };
    actorDiscovery.delete(role);
    if (definition) definition.locked = false;
    invalidateDefinition();
    persist();
    render();
    rescheduleReview('identity');
  });
  pointSelect.addEventListener('change', () => selectPoint(pointSelect.value));
  field('request-scope').addEventListener('change', render);
  field('isolate-model').addEventListener('change', () => {
    invalidate();
    status(field('isolate-model').checked ? '只显示当前演员' : '已恢复全部演员显示');
    render();
    rescheduleReview('isolation');
  });
  field('support-feet').addEventListener('change', () => {
    invalidate();
    persist();
    status('支撑脚已更新，可重新拟合预览');
    render();
    rescheduleReview('support');
  });
  field('photo-file').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    let url = '';
    run('正在读取图片…', async signal => {
      url = URL.createObjectURL(file);
      const picture = new Image();
      picture.src = url;
      try {
        await picture.decode();
      } catch {
        URL.revokeObjectURL(url);
        throw new Error('无法打开这张图片');
      }
      const digest = await alignmentImageDigest(await file.arrayBuffer());
      if (signal.aborted) { URL.revokeObjectURL(url); return null; }
      return { url, width: picture.naturalWidth, height: picture.naturalHeight, name: file.name, digest };
    }, image => {
      resetSource(image, url);
      rescheduleReview('source');
    });
  });

  field('isolation-file').addEventListener('cancel', () => { isolationFileScope = null; });
  field('isolation-file').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    const scope = isolationFileScope ?? isolationScope();
    isolationFileScope = null;
    if (!file) return;
    if (!scope.source || !matchesIsolationScope(scope)) {
      status('请对当前原图和当前演员重新选择隔离图', true);
      return;
    }
    run('正在读取白底隔离图…', signal => readIsolationImage(file, scope.source, signal), image => {
      if (!matchesIsolationScope(scope)) throw new Error('原图或演员已变化，请重新选择隔离图');
      updateIsolationImage(image);
      status('白底隔离图已保存到当前帧和当前演员');
    });
  });

  field('guide-file').addEventListener('change', event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    run('正在读取标注…', async () => {
      const data = JSON.parse(await file.text());
      const guide = cleanAlignmentGuide(data);
      if (source && data.source && !sameSize(source, data.source)) throw new Error('标注中的图片尺寸与当前原图不一致');
      if ((source ?? guideSource) && guide.source?.name && !sameSource(source ?? guideSource, guide.source)) {
        throw new Error('标注对应另一张原图');
      }
      if (frame != null && data.frame != null && data.frame !== frame) throw new Error(`标注帧为 F${data.frame}，当前帧为 F${frame}`);
      if (role != null && data.role != null && data.role !== role) throw new Error('标注角色与当前角色不一致');
      const peer = guide.definition?.interaction?.role;
      if (peer && (peer === role || !actors.some(actor=>actor.id === peer))) {
        throw new Error('互动对象需是当前帧的另一位演员');
      }
      const mask = guide.actorMask;
      if (mask && (data.frame !== frame || data.role !== role || !data.source || (source && !sameSource(source, data.source)))) {
        throw new Error('演员圈选需对应当前帧、角色和原图');
      }
      if (guide.isolationImage && (data.frame !== frame || data.role !== role || !guide.source ||
        (source && !sameSource(source, guide.source)))) {
        throw new Error('隔离图需对应当前帧、角色和原图');
      }
      if (actors.length > 1 && (data.frame !== frame || data.role !== role || !guide.source?.name)) {
        throw new Error('同帧多人标注需要原图、帧号和角色归属');
      }
      if (Object.values(guide.points).some(point => point.occludedBy &&
        (point.occludedBy === role || !occluderName(point.occludedBy)))) throw new Error('标注中的遮挡者不属于当前场景');
      if (guide.identity?.locked && !uniqueIdentity(guide.identity.label, guide.actorMask)) {
        throw new Error('另一演员已锁定相同的身份线索或圈选');
      }
      const merge = data.mode === 'merge-suggestions';
      if (merge && (data.group === 'all' || !GROUPS.some(item => item.id === data.group))) throw new Error('识别结果中的部位无效');
      if (merge && data.pointId && !pointsFor(data.group).some(({ id }) => id === data.pointId)) throw new Error('识别结果中的点位无效');
      return { ...guide, merge, group: data.group, pointId: data.pointId };
    }, data => {
      if (data.merge) {
        const competing = competingGuides();
        for (const { id } of pointsFor(data.group)) {
          if (data.pointId && id !== data.pointId) continue;
          if (data.points[id]?.state !== 'suggested' || REVIEW_ONLY.has(points[id]?.state)) continue;
          const mark = data.points[id];
          const mask = actorMask ?? data.actorMask;
          const reason = suggestionConflict(mark,mask,competing);
          if (reason) {
            delete points[id];
            suggestions[id] = 'unknown';
            reviewReasons[id] = reason;
            continue;
          }
          points[id] = data.points[id];
          delete suggestions[id];
          delete reviewReasons[id];
        }
        actorMask ??= data.actorMask ?? null;
      } else {
        actorDiscovery.delete(role);
        const sameActor = identity?.locked && data.identity?.locked && identity.label === data.identity.label
          && JSON.stringify(actorMask) === JSON.stringify(data.actorMask);
        points = data.points;
        suggestions = data.reviews;
        reviewReasons = { ...data.reviewReasons };
        actorMask = data.actorMask ?? null;
        identity = data.identity;
        if (data.isolationImage) isolationImage = data.isolationImage;
        if (data.definition) {
          definition = { ...data.definition,locked:false };
          if (data.definition.enabled !== false) definitionEnabled = true;
        } else if (definition && !sameActor) definition.locked = false;
        field('support-feet').value = data.support;
      }
      field('occluder').value = points[selected]?.occludedBy ?? '';
      maskDraft = null;
      guideSource = imageMetadata(source) ?? data.source;
      invalidate();
      persist();
      status(data.merge ? '识别建议已合入' : '标注已导入');
      rescheduleReview('marks');
    });
  });

  dialog.addEventListener('cancel', event => {
    if (!maskDraft) return;
    event.preventDefault();
    cancelMask();
  });
  dialog.addEventListener('close', () => {
    pending?.abort();
    pending = null;
    reviewRequest?.abort();
    maskDraft = null;
    isolationFileScope = null;
    onClose?.(request());
  });
  const resize = new ResizeObserver(layoutImages);
  resize.observe(sourceSlot);
  resize.observe(modelSlot);

  return {
    open({ source: nextSource = null, model, modelPoints, guide, guides = guide ? [guide] : [],
      actors: nextActors = [], modelName, isolateModel, frame: nextFrame, role: nextRole } = {}) {
      if (ownedUrl && ownedUrl !== nextSource?.url) {
        URL.revokeObjectURL(ownedUrl);
        ownedUrl = '';
      }
      source = nextSource;
      frame = nextFrame ?? guide?.frame;
      role = nextRole ?? guide?.role;
      actors = nextActors.length ? nextActors : [{ id: role, label: role }];
      field('actor').replaceChildren(...actors.map(actor => new Option(actor.label, actor.id)));
      roleStates = new Map(guides.filter(item => item.frame === frame &&
        (!source || !item.source || sameSource(source, item.source))).map(item => [item.role, { guide: cleanAlignmentGuide(item) }]));
      definitionEnabled = actors.some(({id}) => {
        const stored = roleStates.get(id)?.guide.definition;
        return stored && stored.enabled !== false;
      });
      guideSource = imageMetadata(source) ?? roleStates.values().next().value?.guide.source ?? null;
      showActor(role);
      base = { model, modelPoints };
      maskDraft = null;
      fullDiscovery = null;
      actorDiscovery.clear();
      field('discovery-review').open = false;
      field('model-name').value = modelName ?? '';
      field('request-scope').value = 'point';
      field('isolate-model').checked = isolateModel ?? field('isolate-model').checked;
      invalidate();
      status('');
      if (!dialog.open) dialog.showModal();
      render();
      rescheduleReview('open');
    },
    close() { dialog.close(); },
    updateModel({ model, modelPoints }) {
      base = { model, modelPoints };
      invalidate();
      render();
    },
    getGuide,
  };
}
