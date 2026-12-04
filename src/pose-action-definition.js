import { MathUtils, Quaternion, Vector2, Vector3 } from 'three';

export const DEFINITION_OPTIONS = {
  support: { unknown:'待复核', left:'仅左脚着地', right:'仅右脚着地', both:'双脚着地', airborne:'双脚离地' },
  primary: { unknown:'待复核', armL:'左臂', armR:'右臂', legL:'左腿', legR:'右腿', arm:'手臂 · 自身侧别待核',
    leg:'腿 · 自身侧别待核', none:'无突出动作肢体' },
  shape: { unknown:'待复核', raised:'抬起', lateral:'横向抬起', extended:'离开自然下垂的伸展', bent:'屈曲', none:'无' },
  torso: { unknown:'待复核', left:'朝画面左倾', right:'朝画面右倾', upright:'近直立' },
  facing: { unknown:'待复核', front:'正面', back:'背面', side:'侧面', oblique:'斜侧' },
  evidence: { unknown:'待复核', observed:'画面确认', inferred:'有条件推定' },
};

const EVIDENCE_RELATIONS = ['support', 'primary', 'torso', 'facing'];
const ANATOMY_FORWARD = new Vector3(0, 0, 1);
const UP = new Vector3(0, 1, 0);
const DOWN = new Vector3(0, -1, 0);
const SIDES = ['L', 'R'];
const SUPPORT_SIDE = { left:'L', right:'R' };
export const INTERACTION_FACING = { unknown:'待复核', toward:'朝向对方', oblique:'斜向对方', away:'背向对方' };
export const ACTION_INTERACTION_TOLERANCE = 8;
export const ACTION_INTERACTION_REGIONS = { toward:[0,45], oblique:[45,135], away:[135,180] };

export const ACTION_METRIC_TOLERANCES = {
  footHeightCm: 3, torsoTiltDeg: 3, torsoLeanDeg: 4, chestYawDeg: 8, legRiseRatio: .12,
  legSpread2DDeg: 8, supportTorso2DDeg: 8, primaryBend2DDeg: 8, legSpreadDeg: 8, supportTorsoDeg: 8,
  interactionAngleDeg: ACTION_INTERACTION_TOLERANCE,
};

const angleMetric = label => ({ label,unit:'°',range:[0,180],digits:1 });
const METRICS = {
  footHeightCm: { label:'足底离地高度', unit:' cm', sides:true, digits:1 },
  torsoTiltDeg: { label:'画面躯干倾角', unit:'°', range:[-180,180], digits:1 },
  torsoLeanDeg: { label:'空间躯干倾角', unit:'°', range:[0,180], digits:1 },
  chestYawDeg: { label:'胸廓相对镜头偏航', unit:'°', range:[-180,180], digits:1 },
  legRiseRatio: { label:'画面踝相对髋高度比', unit:'', sides:true, digits:2 },
  legSpread2DDeg: angleMetric('画面两腿夹角'),
  supportTorso2DDeg: angleMetric('画面躯干与支撑腿夹角'),
  primaryBend2DDeg: angleMetric('画面主要肢体屈曲角'),
  legSpreadDeg: angleMetric('空间两腿夹角'),
  supportTorsoDeg: angleMetric('空间躯干与支撑腿夹角'),
};
const INTERACTION_ANGLE = angleMetric('胸廓与对方骨盆方向夹角');

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function metricNumber(value, { range }) {
  return Number.isFinite(value) && (!range || (value >= range[0] && value <= range[1]));
}

export function cleanActionMetrics(raw) {
  if (raw == null) return undefined;
  if (!isRecord(raw) || Object.keys(raw).some(key => !Object.hasOwn(METRICS,key))) throw new Error('动作量化目标格式无效');
  const metrics = {};
  for (const [key,spec] of Object.entries(METRICS)) {
    if (!Object.hasOwn(raw,key)) continue;
    const value = raw[key];
    if (spec.sides) {
      if (!isRecord(value) || Object.entries(value).some(([side,reading]) =>
        !SIDES.includes(side) || !metricNumber(reading,spec))) throw new Error(spec.label+'须按演员自身左右填写有效数字');
      if (Object.keys(value).length) metrics[key] = { ...value };
    } else {
      if (!metricNumber(value,spec)) throw new Error(spec.label+'超出有效范围');
      metrics[key] = value;
    }
  }
  return Object.keys(metrics).length ? metrics : undefined;
}

export function cleanActionInteraction(raw) {
  if (raw == null) return undefined;
  if (!isRecord(raw)) throw new Error('演员间朝向的格式无效');
  const { role = '', facing = 'unknown', evidence = 'unknown', angleDeg } = raw;
  if (typeof role !== 'string' || !Object.hasOwn(INTERACTION_FACING,facing)
    || !Object.hasOwn(DEFINITION_OPTIONS.evidence,evidence)) throw new Error('演员间朝向缺少有效的对象、方向或证据状态');
  if (angleDeg != null && !metricNumber(angleDeg,INTERACTION_ANGLE)) throw new Error('演员间朝向夹角须在 0–180° 内');
  return { role:role.trim(),facing,evidence,...(angleDeg != null && {angleDeg}) };
}

export function definitionLockProblems(definition) {
  if (!definition) return ['请先填写动作定义'];
  const problems = [];
  for (const [field, label] of [['support','支撑状态'], ['primary','主要肢体'], ['torso','躯干倾向']]) {
    if (definition[field] === 'unknown') problems.push(label + '待复核');
    else if (!['observed', 'inferred'].includes(definition[field+'Evidence'] ?? definition.evidence)) {
      problems.push(label + '缺少证据状态');
    }
  }
  if (definition.primary !== 'unknown' &&
    (definition.primary === 'none' ? definition.shape !== 'none' : ['none', 'unknown'].includes(definition.shape))) {
    problems.push('主要肢体和形态需对应');
  }
  if (definition.facing !== 'unknown' &&
    !['observed','inferred'].includes(definition.facingEvidence ?? definition.evidence)) problems.push('躯干朝面缺少证据状态');
  const interaction = definition.interaction;
  if (interaction && (interaction.facing !== 'unknown' || interaction.angleDeg != null) &&
    (!interaction.role || interaction.evidence === 'unknown')) problems.push('演员间朝向缺少对象或证据状态');
  const checkedRelations = ['support', 'primary', 'torso', ...(definition.facing !== 'unknown' ? ['facing'] : [])];
  if (!definition.note) {
    problems.push(interaction?.evidence === 'inferred' || checkedRelations.some(key => (definition[key+'Evidence'] ?? definition.evidence) === 'inferred')
      ? '请记录推定前提和可见线索' : '请记录各项的可见线索');
  }
  return problems;
}

export function cleanActionDefinition(raw) {
  if (raw == null) return undefined;
  if (!isRecord(raw)) throw new Error('动作定义格式无效');
  const definition = {};
  for (const [field, choices] of Object.entries(DEFINITION_OPTIONS)) {
    const value = raw[field] ?? 'unknown';
    if (!Object.hasOwn(choices, value)) throw new Error('动作定义中的选项无效');
    definition[field] = value;
  }
  for (const field of EVIDENCE_RELATIONS) {
    const value = raw[field+'Evidence'];
    if (value == null || value === '') continue;
    if (!Object.hasOwn(DEFINITION_OPTIONS.evidence,value)) throw new Error('动作定义中的证据状态无效');
    definition[field+'Evidence'] = value;
  }
  const note = raw.note ?? '';
  if (typeof note !== 'string' || note.length > 700) throw new Error('动作定义的证据说明须少于 700 字');
  if (raw.enabled != null && typeof raw.enabled !== 'boolean') throw new Error('动作定义的启用状态无效');
  if (raw.locked != null && typeof raw.locked !== 'boolean') throw new Error('动作定义的确认状态无效');
  definition.note = note.trim();
  definition.locked = raw.locked === true;
  const metrics = cleanActionMetrics(raw.metrics);
  if (metrics) definition.metrics = metrics;
  const interaction = cleanActionInteraction(raw.interaction);
  if (interaction) definition.interaction = interaction;
  if (raw.enabled === false) definition.enabled = false;
  if (definition.locked && definitionLockProblems(definition).length) throw new Error('已确认的动作定义缺少必要证据');
  return definition;
}

function classifyFeet({ L, R }) {
  const foot = height => {
    if (!Number.isFinite(height)) return 'unknown';
    return height >= -.010 && height <= .026 ? 'ground' : height > .035 ? 'raised' : 'unknown';
  };
  const pair = [foot(L), foot(R)].join('/');
  return { 'ground/ground':'both', 'ground/raised':'left', 'raised/ground':'right', 'raised/raised':'airborne' }[pair] ?? 'unknown';
}

function projectedAxis(points, from, to, aspect, limit = .01) {
  const a = points[from], b = points[to];
  if (!a || !b) return null;
  const axis = new Vector2((b.x-a.x)*aspect,a.y-b.y);
  return axis.lengthSq() >= limit*limit ? axis : null;
}

function vectorAngle(first, second) {
  return first && second ? MathUtils.radToDeg(first.angleTo(second)) : null;
}

function primaryLandmarks(primary) {
  if (!['armL','armR','legL','legR'].includes(primary)) return null;
  const side = primary.at(-1);
  const joints = primary.startsWith('arm') ? ['shoulder','elbow','wrist'] : ['hip','knee','ankle'];
  return joints.map(id => id+side);
}

function projectedReadings(points, aspect, { support, primary }) {
  if (!Number.isFinite(aspect) || aspect <= 0) return {};
  const torso = projectedAxis(points,'pelvis','chest',aspect,.02);
  const legs = Object.fromEntries(SIDES.map(side => [side,projectedAxis(points,'hip'+side,'ankle'+side,aspect)]));
  const supportSide = SUPPORT_SIDE[support];
  const mainChain = primaryLandmarks(primary);
  const legSpread2DDeg = vectorAngle(legs.L,legs.R);
  const supportTorso2DDeg = vectorAngle(torso,legs[supportSide]);
  const primaryBend2DDeg = mainChain ? vectorAngle(
    projectedAxis(points,mainChain[0],mainChain[1],aspect),
    projectedAxis(points,mainChain[1],mainChain[2],aspect),
  ) : null;
  const measurements = {
    ...(legSpread2DDeg !== null && {legSpread2DDeg}),
    ...(supportTorso2DDeg !== null && {supportTorso2DDeg}),
    ...(primaryBend2DDeg !== null && {primaryBend2DDeg}),
  };
  if (torso) {
    const torsoLength = torso.length();
    const legRiseRatio = Object.fromEntries(SIDES.flatMap(side => {
      const hip = points['hip'+side];
      const ankle = points['ankle'+side];
      return hip && ankle ? [[side,(hip.y-ankle.y)/torsoLength]] : [];
    }));
    measurements.torsoTiltDeg = MathUtils.radToDeg(Math.atan2(torso.x,torso.y));
    if (Object.keys(legRiseRatio).length) measurements.legRiseRatio = legRiseRatio;
  }
  return measurements;
}

function imagePoint(point) {
  return point && [point.x,point.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1);
}

export function deriveActionMetrics(marks = {}, aspect, options = {}) {
  const confirmed = Object.fromEntries(Object.entries(marks ?? {}).filter(([,point]) =>
    point?.state === 'confirmed' && imagePoint(point)));
  return projectedReadings(confirmed,aspect,options);
}

function chestForward(rig) {
  if (!rig) return null;
  const bind = rig.bind.get('chest');
  const node = rig.nodes.get('chest');
  if (!node || !bind) return null;
  return ANATOMY_FORWARD.clone().applyQuaternion(bind.toNative).applyQuaternion(node.getWorldQuaternion(new Quaternion()));
}

function horizontalAngle(forward, direction) {
  if (!forward || !direction) return null;
  const front = forward.clone().setY(0);
  const towards = direction.clone().setY(0);
  if (Math.min(front.lengthSq(), towards.lengthSq()) < 1e-8) return null;
  const right = new Vector3().crossVectors(UP,towards);
  return MathUtils.radToDeg(Math.atan2(front.dot(right),front.dot(towards)));
}

function chestYaw(rig, camera) {
  const node = rig?.nodes.get('chest');
  if (!node || !camera) return null;
  const towards = camera.isOrthographicCamera ? camera.getWorldDirection(new Vector3()).negate()
    : camera.getWorldPosition(new Vector3()).sub(node.getWorldPosition(new Vector3()));
  return horizontalAngle(chestForward(rig),towards);
}

function bodyCenter(rig,id) {
  const shape = rig?.configuredShape(id);
  return shape ? new Vector3().lerpVectors(shape.a,shape.b,.5) : rig?.point(id);
}

function worldAxis(from,to) {
  if (!from || !to) return null;
  const axis = new Vector3().subVectors(to,from);
  return axis.lengthSq() > 1e-8 ? axis : null;
}

export function measureActionInteraction({rig,otherRig,otherPelvis}) {
  const from = bodyCenter(rig,'pelvis');
  const peer = otherPelvis ?? bodyCenter(otherRig,'pelvis');
  const signedAngleDeg = horizontalAngle(chestForward(rig),worldAxis(from,peer));
  if (signedAngleDeg === null) return {facing:'unknown',angleDeg:null,signedAngleDeg:null};
  const angleDeg = Math.abs(signedAngleDeg);
  const facing = angleDeg <= ACTION_INTERACTION_REGIONS.toward[1] ? 'toward'
    : angleDeg >= ACTION_INTERACTION_REGIONS.away[0] ? 'away' : 'oblique';
  return {facing,angleDeg,signedAngleDeg};
}

export function measureActionMetrics({ rig, camera, aspect, points = {}, footFloorHeights = {}, support, primary }) {
  const inFrame = Object.fromEntries(Object.entries(points ?? {}).filter(([,point]) => point?.visible && imagePoint(point)));
  const footHeightCm = Object.fromEntries(SIDES.flatMap(side => {
    const height = footFloorHeights?.[side];
    return Number.isFinite(height) && Number.isFinite(height*100) ? [[side,height*100]] : [];
  }));
  const chestYawDeg = chestYaw(rig,camera);
  const torsoAxis = worldAxis(bodyCenter(rig,'pelvis'),bodyCenter(rig,'chest'));
  const legs = Object.fromEntries(SIDES.map(side => [side,worldAxis(rig?.point('thigh'+side),rig?.point('foot'+side))]));
  const torsoLeanDeg = vectorAngle(torsoAxis,UP);
  const legSpreadDeg = vectorAngle(legs.L,legs.R);
  const supportTorsoDeg = vectorAngle(torsoAxis,legs[SUPPORT_SIDE[support]]);
  return {
    ...projectedReadings(inFrame,aspect,{support,primary}),
    ...(Object.keys(footHeightCm).length && { footHeightCm }),
    ...(Number.isFinite(torsoLeanDeg) && { torsoLeanDeg }),
    ...(Number.isFinite(chestYawDeg) && { chestYawDeg }),
    ...(Number.isFinite(legSpreadDeg) && { legSpreadDeg }),
    ...(Number.isFinite(supportTorsoDeg) && { supportTorsoDeg }),
  };
}

const wrapDegrees = value => MathUtils.euclideanModulo(value+180,360)-180;

function compareMetric(key,spec,side,target,reading) {
  const actual = metricNumber(reading,spec) ? reading : null;
  const difference = actual !== null && metricNumber(target,spec) ? actual-target : null;
  const delta = difference !== null && key === 'chestYawDeg' ? wrapDegrees(difference) : difference;
  const tolerance = ACTION_METRIC_TOLERANCES[key];
  const normalized = delta === null ? null : delta/tolerance;
  return {
    id:side ? key+'.'+side : key, key, side, target, actual, delta, tolerance, normalized,
    status:normalized === null ? 'review' : Math.abs(normalized) <= 1+1e-10 ? 'pass' : 'conflict',
  };
}

export function metricComparisons(target = {}, actual = {}) {
  const comparisons = [];
  for (const [key,spec] of Object.entries(METRICS)) {
    const wanted = target?.[key];
    if (wanted === undefined) continue;
    const axes = spec.sides ? SIDES.filter(side => Object.hasOwn(wanted ?? {},side)) : [null];
    for (const side of axes) {
      const desired = side ? wanted[side] : wanted;
      const reading = side ? actual?.[key]?.[side] : actual?.[key];
      comparisons.push(compareMetric(key,spec,side,desired,reading));
    }
  }
  return comparisons;
}

function limbShape(rig, camera, limb, side) {
  const joints = limb === 'arm' ? ['upperArm','forearm','hand'] : ['thigh','shin','foot'];
  const [start, middle, end] = joints.map(id => rig.point(id+side));
  if (!start || !middle || !end) return null;
  const first = middle.clone().sub(start);
  const second = end.clone().sub(middle);
  const length = first.length()+second.length();
  if (length < 1e-6) return null;
  const axis = end.sub(start);
  const bend = MathUtils.radToDeg(first.angleTo(second));
  const rise = axis.y/length;
  const acrossShot = Math.abs(axis.dot(new Vector3().setFromMatrixColumn(camera.matrixWorld,0)))/length;
  const raised = rise >= (limb === 'arm' ? -.15 : -.72);
  return { raised, lateral:raised && acrossShot >= .30,
    extended:bend <= 30 && MathUtils.radToDeg(axis.angleTo(DOWN)) >= 22,
    bent:bend >= 30, rise, acrossShot, bend };
}

const formatCm = value => Number.isFinite(value) ? (value*100).toFixed(1)+' cm' : '待复核';

export function evaluateActionDefinition(definition, { rig, camera, aspect, points, footFloorHeights, otherRig, otherPelvis }) {
  const checks = [];
  const push = (id, name, expected, actual, status, detail = '') => checks.push({ id,name,expected,actual,status,detail });
  const support = classifyFeet(footFloorHeights);
  push('support','支撑状态',DEFINITION_OPTIONS.support[definition.support],DEFINITION_OPTIONS.support[support],
    support === 'unknown' ? 'review' : support === definition.support ? 'pass' : 'conflict',
    `左足底 ${formatCm(footFloorHeights.L)} · 右足底 ${formatCm(footFloorHeights.R)}`);

  const metrics = measureActionMetrics({
    rig,camera,aspect,points,footFloorHeights,support:definition.support,primary:definition.primary,
  });
  const tilt = metrics.torsoTiltDeg ?? null;
  const torso = tilt === null || Math.abs(tilt) > 90 ? 'unknown' : tilt < -8 ? 'left' : tilt > 8 ? 'right' : 'upright';
  push('torso','躯干倾向',DEFINITION_OPTIONS.torso[definition.torso],DEFINITION_OPTIONS.torso[torso],
    torso === 'unknown' ? 'review' : torso === definition.torso ? 'pass' : 'conflict',
    tilt === null ? '' : `骨盆到胸廓 ${tilt.toFixed(1)}°`);

  const primary = definition.primary;
  if (primary === 'none') {
    const limbs = ['arm','leg'].flatMap(limb => ['L','R'].map(side => limbShape(rig,camera,limb,side)));
    const actual = limbs.some(limb => limb?.raised || limb?.bent) ? '有抬起或明显屈曲的肢体' : '无突出动作肢体';
    push('primary','主要肢体','无突出动作肢体',actual,
      limbs.some(limb => !limb) ? 'review' : actual === '无突出动作肢体' ? 'pass' : 'conflict');
  } else {
    const limb = primary.startsWith('arm') ? 'arm' : 'leg';
    const last = primary.at(-1);
    const sides = ['L','R'].includes(last) ? [last] : ['L','R'];
    const measured = Object.fromEntries(['L','R'].map(side => [side,limbShape(rig,camera,limb,side)]));
    const match = Object.keys(measured).filter(side => measured[side]?.[definition.shape]);
    const expected = `${DEFINITION_OPTIONS.primary[primary]} · ${DEFINITION_OPTIONS.shape[definition.shape]}`;
    const actual = match.length ? match.map(side => DEFINITION_OPTIONS.primary[limb+side]).join('、') : '未达到目标形态';
    push('primary','主要肢体',expected,actual,sides.some(side => match.includes(side)) ? 'pass'
      : sides.every(side => !measured[side]) ? 'review' : 'conflict');
  }

  if (definition.facing !== 'unknown') {
    const angle = Math.abs(metrics.chestYawDeg ?? NaN);
    const facing = !Number.isFinite(angle) ? 'unknown' : angle <= 30 ? 'front' : angle >= 150 ? 'back'
      : Math.abs(angle - 90) <= 20 ? 'side' : 'oblique';
    push('facing','躯干朝面',DEFINITION_OPTIONS.facing[definition.facing],DEFINITION_OPTIONS.facing[facing],
      facing === 'unknown' ? 'review' : facing === definition.facing ? 'pass' : 'conflict');
  }

  const quantitative = metricComparisons(definition.metrics,metrics);
  const interaction = definition.interaction;
  let measuredInteraction;
  if (interaction) {
    const hasEvidence = Boolean(interaction.role) && ['observed','inferred'].includes(interaction.evidence);
    measuredInteraction = measureActionInteraction({
      rig,otherRig:hasEvidence ? otherRig : undefined,otherPelvis:hasEvidence ? otherPelvis : undefined,
    });
    if (interaction.facing !== 'unknown' || interaction.angleDeg == null) {
      const state = measuredInteraction.facing === 'unknown' || interaction.facing === 'unknown' ? 'review'
        : measuredInteraction.facing === interaction.facing ? 'pass' : 'conflict';
      push('interactionFacing','胸廓相对另一演员',INTERACTION_FACING[interaction.facing],INTERACTION_FACING[measuredInteraction.facing],
        state, interaction.role);
    }
    if (interaction.angleDeg != null) {
      quantitative.push(compareMetric('interactionAngleDeg',INTERACTION_ANGLE,null,interaction.angleDeg,measuredInteraction.angleDeg));
    }
  }
  for (const entry of quantitative) {
    const { id,key,side,target,actual,delta,tolerance,status } = entry;
    const { label,unit,digits } = key === 'interactionAngleDeg' ? INTERACTION_ANGLE : METRICS[key];
    const name = side ? (side === 'L' ? '左' : '右')+label : label;
    const display = value => Number.isFinite(value) ? value.toFixed(digits)+unit : '缺少证据';
    const detail = delta === null ? '需补充对应量化证据' : `偏差 ${display(delta)} · 容差 ±${display(tolerance)}`;
    push(id,name,display(target),display(actual),status,detail);
  }

  const status = checks.some(check => check.status === 'conflict') ? 'conflict'
    : checks.some(check => check.status === 'review') ? 'review' : 'pass';
  return { status, checks, measurements:{ support,footFloorHeights,torso,tilt,metrics,
    ...(measuredInteraction && {interaction:measuredInteraction}) }, quantitative };
}
